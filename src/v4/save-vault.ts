/**
 * M29 存档保险箱（主线程这一侧）：**所有本地存档都走加密**。
 *
 * 用户的要求（原话）：
 *   「强制云端存档或者本地存档，不做可直接导出存档」+「生成 128 位加密密钥放在 worker 里面，
 *     每次上传存档或者本地存储都经过这个加密」
 *
 * 所以这里做三件事：
 *  ① 存档落到 localStorage 之前**一定**经过 worker 的 AES-GCM-256（密文前缀 `ZSV1:`）；
 *  ② 老版本留下的明文存档在**首次启动时自动迁移**成密文，并把明文键删掉（不让读者的旧进度丢）；
 *  ③ 「导出/导入存档」这对按钮**从菜单里去掉了** —— 玩家不再需要（也不该）直接搬运明文。
 *     本机另留一份**加密备份**（`SAVE_KEY.bak` 也是密文），供"主档写坏"时回滚。
 *
 * 读取路径为什么是**同步**的：legacy 的 boot() 是同步流程（读档 → 迁移 → 渲染）。
 * 所以启动时先把密文解出来缓存在内存里，`read()` 同步返回；写入是异步的（加密 + 落盘），
 * 但内存缓存立刻更新 —— 玩家感受不到延迟，autosave 也不会卡住主线程。
 *
 * Worker 不可用时（file:// 或老浏览器）自动降级成**主线程里的 CryptoKey**：
 * 安全性略低一档（密钥对象在主线程），但仍然是 AES-GCM、仍然是 `extractable:false`
 * （拿不到原始字节），而且**存档一样不是明文**。
 */

import { BACKUP_KEY, PrimarySlot } from './primary-slot';
import { VaultWorker, type VaultRequest, type VaultResponse } from './vault-worker-src';
import { accountKey, decryptSave, encryptSave, forgetCachedKey, wipeKeys } from './vault-keys';
import { parseBackupList, rotateBackups, shouldSnapshot, snapshotMeta, backupKey, type BackupEntry } from './backup-core';   // M39：多份备份历史

const MAGIC = 'ZSV1:';
const primary = new PrimarySlot();
let committedPlain: string | null = null;
let latestWrite = 0;

export interface VaultState {
  mode: 'worker' | 'main-thread' | 'none';
  ready: boolean;
  cached: string | null;      // 已解密的内存副本（给同步读取用）
  lastError?: string;
  writeBlocked?: string;
  /* ── M36.1：把"解不开"分成两种，别把密钥丢了冤枉成玩家改档 ── */
  keyOk?: boolean;            // 密钥自检位对得上（说明本机密钥还是原来那把）
  decryptFailed?: boolean;    // 主档是密文，但这次没解开
  tamperSuspect?: boolean;    // 没解开 **且** 密钥自检通过 ⇒ 密文被改过或写坏了（GCM 带认证，可判定）
}

const st: VaultState = { mode: 'none', ready: false, cached: null };
/** M65：写入队列（串行化 + 可 flush）。所有落盘都排在这一条链上，保证"后写的状态一定在后面落盘"。 */
let chain: Promise<boolean> = Promise.resolve(true);
let chainPending = 0;

/* 密钥自检位：一小段用同一把密钥加密的固定明文。
   为什么要它：AES-GCM 解不开可能是"密文被动过"，也可能是"密钥换了/丢了"，光看报错分不出来。
   有了它就能分开：自检位解得开 = 密钥没变 ⇒ 存档解不开就是密文的问题（可判定篡改/损坏）；
   自检位都解不开 = 密钥不对 ⇒ 只是读不出来，不冤人。 */
const KEYCHECK_KEY = 'zombie_survival_keycheck_v1';
const KEYCHECK_PLAIN = 'zsv-keycheck-v1';
/* M39：多份备份历史的存储键（密文数组；单份体量/份数由 backup-core 兜底） */
const BAK_LIST_KEY = 'zombie_survival_backups_v1';

/* ── 降级路径：主线程 CryptoKey，密钥存 IndexedDB ── */
// The fallback reads the same account key as the Worker. It must never replace
// the primary key or use it as a substitute for an existing account key.
export async function mainGetKeyRaw(params?: VaultRequest['params']): Promise<string | null> {
  try { return await accountKey(params?.tag); } catch { return null; }
}

/* ── worker 通道 ── */
let worker: Worker | null = null;
let seq = 0;
type Result = Omit<VaultResponse, 'id'>;
const waiting = new Map<number, (r: Result) => void>();

/** worker 挂了（脚本语法错误 / 被 CSP 拦 / 崩了）时，**必须把在等的请求全部结掉** ——
    否则 `await callWorker(...)` 永远不 resolve，整个 boot 卡死（实测过：worker 源码有问题时
    游戏界面出不来，因为 main() 停在 SaveVault.init() 上）。 */
function failAllPending(err: string): void {
  for (const [id, cb] of Array.from(waiting.entries())) { waiting.delete(id); cb({ ok: false, error: err }); }
}
function killWorker(why: string): void {
  st.lastError = why;
  try { worker?.terminate(); } catch { /* 忽略 */ }
  worker = null;
  failAllPending(why);
}

function callWorker(op: VaultRequest['op'], data?: string, params?: VaultRequest['params']): Promise<Result> {
  if (!worker) return Promise.resolve({ ok: false, error: 'worker 不可用' });
  const id = ++seq;
  return new Promise((res) => {
    const timer = setTimeout(() => {
      if (waiting.delete(id)) res({ ok: false, error: 'worker 超时' });
    }, 8000);
    waiting.set(id, result => { clearTimeout(timer); res(result); });
    try {
      worker!.postMessage({ id, op, data, params });
    } catch (e) {
      waiting.delete(id);
      clearTimeout(timer);
      res({ ok: false, error: 'postMessage 失败：' + (e instanceof Error ? e.message : String(e)) });
      return;
    }
  });
}

function bootWorker(): boolean {
  try {
    if (typeof Worker === 'undefined' || typeof Blob === 'undefined') return false;
    worker = new VaultWorker();
    worker.onmessage = (e: MessageEvent<VaultResponse>) => {
      const cb = waiting.get(e.data.id);
      if (cb) { waiting.delete(e.data.id); cb(e.data); }
    };
    /* 脚本本身编译失败时走这里（blob worker 的语法错误不会抛到主线程，只能靠事件）。
       **必须把在等的请求结掉**：否则 await callWorker 永不 resolve，boot 卡死在 init() 上 ——
       实测就是这么卡住的（worker 源码有问题时整局游戏起不来）。 */
    worker.onerror = (ev: ErrorEvent) => killWorker('worker 脚本错误：' + (ev.message || 'unknown'));
    worker.onmessageerror = () => killWorker('worker 消息无法反序列化');
    return true;
  } catch { worker = null; return false; }
}

async function encryptText(plain: string): Promise<string> {
  if (worker) {
    const r = await callWorker('enc', plain);
    if (r.ok && r.data) return r.data;
  }
  st.mode = 'main-thread';
  return encryptSave(plain);
}
async function decryptText(text: string): Promise<string> {
  if (worker && text.startsWith(MAGIC)) {
    const r = await callWorker('dec', text);
    if (r.ok && typeof r.data === 'string') return r.data;
    // The fallback will retry the same persisted key if the worker was interrupted.
  }
  return decryptSave(text);
}

/** 密钥自检：本机那把密钥还解得开自检位吗（解不开 = 密钥换了/丢了，不是存档被动过） */
async function keyCheckOk(): Promise<boolean> {
  let token: string | null = null;
  try { token = localStorage.getItem(KEYCHECK_KEY); } catch { token = null; }
  if (!token || !token.startsWith(MAGIC)) return false;
  try { return (await decryptText(token)) === KEYCHECK_PLAIN; } catch { return false; }
}

export const SaveVault = {
  /** 启动时调用一次：起 worker、要密钥、把磁盘上的密文解进内存（**同步读**就靠它）。
      外面再套一层总超时：**init 绝不允许把 boot 卡住**（起不来就降级成主线程密钥）。 */
  async init(): Promise<VaultState> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>(resolve => {
      timer = setTimeout(() => {
        // A late read cannot authorize writes from the temporary game shown at boot.
        primary.requireReload();
        st.lastError = '读档超时，已暂停保存。请刷新页面。';
        resolve();
      }, 4000);
    });
    try { await Promise.race([this.initInner(), timeout]); }
    finally { clearTimeout(timer); }
    st.ready = true;
    return this.status();
  },
  async initInner(): Promise<void> {
    const canWorker = bootWorker();
    if (canWorker) {
      const r = await callWorker('key');
      st.mode = r.ok ? 'worker' : 'main-thread';
      if (!r.ok) st.lastError = r.error || 'worker 未就绪';
    } else {
      st.mode = 'main-thread';
    }
    try {
      const raw = await primary.readInitial();
      if (raw !== null) {
        const encrypted = raw.startsWith(MAGIC);
        const plain = encrypted ? await decryptText(raw) : raw;
        const parsed = JSON.parse(plain);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('主档格式异常');
        if (!encrypted) {
          await primary.commit(await encryptText(plain), false);
          try { localStorage.removeItem('zombie_survival_save_v2.plain'); } catch { /* optional legacy copy */ }
        }
        st.cached = committedPlain = plain;
      }
      // Refresh the check only after a successful read (or a genuinely empty slot).
      st.keyOk = true;
      try { localStorage.setItem(KEYCHECK_KEY, await encryptText(KEYCHECK_PLAIN)); } catch { /* optional */ }
    } catch (e) {
      primary.protect();
      st.lastError = e instanceof Error ? e.message : String(e);
      st.decryptFailed = true;
      st.keyOk = await keyCheckOk();
      st.tamperSuspect = st.keyOk === true;
      return;
    }
    // A failed backup migration must not make a readable primary look corrupted.
    try {
      const bak = localStorage.getItem(BACKUP_KEY);
      if (bak && !bak.startsWith(MAGIC)) {
        const enc = await encryptText(bak);
        if (localStorage.getItem(BACKUP_KEY) === bak) localStorage.setItem(BACKUP_KEY, enc);
      }
    } catch { /* keep the old backup */ }
  },

  /** 同步读（boot 用）：内存缓存里那份解密后的 JSON */
  read(): string | null { return st.cached; },
  readBackup(): string | null { return null; },       // 备份是密文，异步读（见 loadBackup）

  /** 异步读备份（"主档坏了回滚"用）：解出来给调用方 */
  async loadBackup(): Promise<string | null> {
    const raw = localStorage.getItem(BACKUP_KEY);
    if (!raw) return null;
    try { return raw.startsWith(MAGIC) ? await decryptText(raw) : raw; } catch { return null; }
  },

  /** 写（autosave / 手动保存）：内存缓存立刻更新，落盘是加密后的密文。
   *  M65：**串行 + 可等待** —— 以前是 `void run()`：① 两次快速保存可能乱序落盘（旧状态盖新状态）；
   *  ② 调用方拿不到"到底写完了没"，玩家点完保存立刻关页面就可能丢最后一次写（实测窗口 200~400ms）。
   *  现在返回 Promise（写入排队、前一个写完再写下一个），`saveGame()` 会等它落地才说"已保存"，
   *  另外页面隐藏/卸载时也会 flush 一次（见 flush() 的调用点）。 */
  write(plain: string, opts: { backup?: boolean; replaceUnreadable?: boolean } = {}): Promise<boolean> {
    const sequence = ++latestWrite;
    if (!primary.blocked || opts.replaceUnreadable) st.cached = plain;
    const run = async (): Promise<boolean> => {
      try {
        if (primary.blocked && !opts.replaceUnreadable) throw Error(primary.blocked);
        const enc = await encryptText(plain);
        await primary.commit(enc, !!opts.backup, opts.replaceUnreadable);
        committedPlain = plain;
        if (opts.replaceUnreadable) {
          st.decryptFailed = false;
          st.tamperSuspect = false;
        }
        st.lastError = undefined;
        return true;
      } catch (e) {
        if (sequence === latestWrite) st.cached = committedPlain;
        st.lastError = e instanceof Error ? e.message : String(e);
        return false;
      }
    };
    chainPending++;
    const p = chain.then(run, run);
    chain = p.then(ok => { chainPending--; return ok; }, () => { chainPending--; return false; });
    return p;
  },
  /** M65：等所有排队中的写入落盘（页面隐藏/关闭前调用；手动保存也会 await 它） */
  flush(): Promise<boolean> { return chain.catch(() => false); },
  /** 还有没有没落盘的写（探针/调试用） */
  pending(): boolean { return chainPending > 0; },

  /** 加密一段文本（云存档上传前用） */
  async encrypt(plain: string): Promise<string> { return encryptText(plain); },
  /** 解密一段文本（云存档下载后用） */
  async decrypt(text: string): Promise<string> { return decryptText(text); },

  /** The account library uses the same independent key across reloads. */
  async getKeyRaw(params?: VaultRequest['params']): Promise<string | null> {
    if (worker) {
      const response = await callWorker('raw', undefined, params);
      if (response.ok && response.data) return response.data;
    }
    return mainGetKeyRaw(params);
  },

  /** 抹掉本机密钥与存档（"清档"用；清了就再也解不开旧密文，属于用户明确要求的操作） */
  async wipe(): Promise<void> {
    st.cached = committedPlain = null;
    st.keyOk = undefined; st.decryptFailed = undefined; st.tamperSuspect = undefined;
    const cleared = worker && await callWorker('wipe');
    if (!cleared?.ok) await wipeKeys();
    forgetCachedKey();
    try { localStorage.removeItem(KEYCHECK_KEY); } catch { /* storage unavailable */ }
  },

  status(): VaultState { return { ...st, writeBlocked: primary.blocked }; },
  protectUnreadable(): void { primary.protect(); },
  /** 探针/调试：当前是不是"存档已加密"状态 */
  isEncryptedSave(text: string): boolean { return text.startsWith(MAGIC); },

  /* ───────── M39：多份备份历史（轮转快照，密文落盘） ─────────
     `.bak` 只保留"上一步"；历史快照按天数/时间稀释后留 6 份，玩家能挑一份回滚。
     该不该存由 backup-core.shouldSnapshot 决定（同一天最多 2 份、间隔 ≥5 分钟、天数变了必存）。 */
  listBackups(): BackupEntry[] {
    try { return parseBackupList(localStorage.getItem(BAK_LIST_KEY)); } catch { return []; }
  },
  /** 存档时顺手考虑存一份快照（节流规则在 backup-core；force=true 表示玩家手动点"立即快照"） */
  async maybeSnapshot(plain: string, force = false): Promise<{ saved: boolean; why: string }> {
    try {
      if (primary.blocked) return { saved: false, why: primary.blocked };
      const meta = snapshotMeta(plain, Date.now());
      const list = this.listBackups();
      const verdict = force ? { ok: true, why: '手动快照。' } : shouldSnapshot(list, meta);
      if (!verdict.ok) return { saved: false, why: verdict.why };
      const key = backupKey(meta.at, list.map(e => e.key));
      const text = await encryptText(plain);
      const { list: next, dropped } = rotateBackups(list, { ...meta, key, text });
      localStorage.setItem(BAK_LIST_KEY, JSON.stringify(next));
      /* 只在写成功之后才报"被挤掉"——写失败时列表没变，说"挤掉了"是假话 */
      if (dropped.length) st.lastError = undefined;
      return { saved: true, why: dropped.length ? verdict.why + '（最老的一份被挤掉了）' : verdict.why };
    } catch (e) {
      return { saved: false, why: '快照失败：' + (e instanceof Error ? e.message : String(e)) };
    }
  },
  /** 取某一份快照的明文（回滚/导出用）；解不开返回 null */
  async readBackupAt(key: string): Promise<string | null> {
    const e = this.listBackups().find(x => x.key === key);
    if (!e || !e.text) return null;
    try { return e.text.startsWith(MAGIC) ? await decryptText(e.text) : e.text; } catch { return null; }
  },
  async deleteBackupAt(key: string): Promise<boolean> {
    try {
      const list = this.listBackups();
      const next = list.filter(e => e.key !== key);
      if (next.length === list.length) return false;
      localStorage.setItem(BAK_LIST_KEY, JSON.stringify(next));
      return true;
    } catch { return false; }
  },
  /* M39：口令加密的导出/导入 —— 明文只在内存里过一手，落盘/复制的都是口令密文 */
  /** 当前存档的明文（内存缓存；没有就回退 localStorage 里的明文老档） */
  currentPlain(): string | null { return st.cached; },
  /** 玩家点了"重新载入本机存档"这类操作后，把内存缓存换成新的明文 */
  hydrate(plain: string | null): void { st.cached = plain; },
};

export const VAULT_MAGIC = MAGIC;
