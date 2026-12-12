/**
 * 游戏主档 ZSV1 和账号槽 ZSV2 使用独立密钥。账号库保留同步读写接口，
 * 这里只缓存与磁盘密文完全一致的明文。读取失败时保留原件并暂停覆盖。
 */
import type { DshAccount, AccountResult } from '../account/account.d.ts';
import { L } from '../main';
import { SaveVault } from './save-vault';
import {
  ENVELOPE_MAGIC, b64to, isEnvelope, makeCipher, newPrefix, parseEnvelope, sealText, unsealSave,
  type SyncCipher,
} from './account-vault-core';

interface Rec { sealed: string; plain: unknown }

type Acct = DshAccount & Record<string, any>;

let cipher: SyncCipher | null = null;
let opening: Promise<SyncCipher | null> | null = null;
let api: Acct | null = null;
let readStored: DshAccount['saveGet'];
let writeStored: DshAccount['savePut'];
let warmTimer: ReturnType<typeof setInterval> | null = null;
// 每个账号、游戏和槽位只记住最后一次失败的密文，另一标签页换档后仍可重试。
const badSlots = new Map<string, string>();
export function unreadableHint(): string {
  const i18n = (globalThis as any).I18N;
  return i18n?.t('games.saves.unreadable') ?? '此设备无法解密账号存档，已保留原件并暂停覆盖。请在原设备和浏览器中读取。';
}
const deps = { subtle: crypto.subtle, randomBytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)) };

/** 内存镜像：同一份存档的「密文 + 明文」 */
const mirror = new Map<string, Rec>();
const mkey = (uid: string, game: string, slot: string): string => uid + '|' + game + '|' + slot;
const mirrorGet = (game: string, slot: string): Rec | undefined => {
  const id = api?.currentUid?.();
  return id ? mirror.get(mkey(id, game, slot)) : undefined;
};

async function open(): Promise<SyncCipher | null> {
  if (cipher) return cipher;
  if (!opening) {
    opening = (async () => {
      const raw = await SaveVault.getKeyRaw({ tag: 'account-save-v1' });
      if (!raw) return null;
      const key = await crypto.subtle.importKey(
        'raw', b64to(raw) as unknown as BufferSource, { name: 'AES-CTR' }, false, ['encrypt', 'decrypt']);
      cipher = makeCipher(key, deps);
      return cipher;
    })().catch(() => null).finally(() => { opening = null; });
  }
  return opening;
}

// 只接受游戏状态对象。失败时不写入任何替代值。
async function sealAsync(obj: unknown): Promise<string | null> {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const c = await open();
  if (!c) return null;
  try {
    const plain = JSON.stringify(obj);
    const prefix = newPrefix(deps);
    await c.prepare(prefix, new TextEncoder().encode(plain).length);
    return sealText(c, plain, prefix);
  } catch { return null; }
}

// 读取本地或下载的账号档时执行相同的结构和校验和检查。
async function decodeRecord(raw: string): Promise<unknown> {
  const env = parseEnvelope(raw);
  if (!env || !env.bytes) return null;
  const c = await open();
  if (!c) return null;
  try {
    await c.prepare(env.prefix, env.bytes);
    const obj = unsealSave(c, raw);
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
  } catch { return null; }
}

export async function hydrate(game: string, slot: string): Promise<unknown> {
  const a = api, uid = a?.currentUid();
  if (!a || !uid) return null;
  const key = mkey(uid, game, slot);
  const raw = readStored(game, slot);
  if (raw == null) return null;
  if (typeof raw === 'string') {
    const cached = mirror.get(key);
    if (cached?.sealed === raw) {
      badSlots.delete(key);
      return cached.plain;
    }
    if (badSlots.get(key) === raw) return null;
    const plain = await decodeRecord(raw);
    if (uid !== a.currentUid() || readStored(game, slot) !== raw) return null;
    if (plain === null) {
      if (badSlots.get(key) !== raw) L.log('⚠️ ' + unreadableHint(), 'danger');
      badSlots.set(key, raw);
      return null;
    }
    badSlots.delete(key);
    mirror.set(key, { sealed: raw, plain });
    return plain;
  }
  // 只迁移原槽自己的明文，保留时间戳和云端来源。
  const sealed = await sealAsync(raw);
  if (typeof sealed === 'string') {
    if (uid !== a.currentUid() || !replaceLocal(game, slot, raw, sealed)) return null;
    badSlots.delete(key);
    mirror.set(key, { sealed, plain: raw });
  }
  return raw;
}

// Re-encryption is a representation change, not a new save or a cloud upload.
function replaceLocal(game: string, slot: string, original: unknown, sealed: string): boolean {
  const info = api?.saveInfo(game, slot);
  if (!info || JSON.stringify(readStored(game, slot)) !== JSON.stringify(original)) return false;
  return writeStored(game, slot, sealed, { noServer: true, updatedAt: info.updatedAt, cloud: info.cloud }).ok;
}

export async function ensureSealed(game: string, slot: string): Promise<void> {
  await hydrate(game, slot);
  const stored = readStored(game, slot);
  if (!isEnvelope(stored) || mirrorGet(game, slot)?.sealed !== stored) {
    throw Error(unreadableHint());
  }
}

export async function sealAll(game: string): Promise<void> {
  const a = api; if (!a) return;
  const uid = a.currentUid();
  for (const s of a.slots(game)) {
    await ensureSealed(game, s.slot);
    if (uid !== a.currentUid()) throw Error('账号已变更，已停止上传。');
  }
}

async function readable(data: unknown): Promise<boolean> {
  if (typeof data === 'string') return !!await decodeRecord(data);
  return !!data && typeof data === 'object' && !Array.isArray(data);
}

export async function warmUp(game: string): Promise<void> {
  const a = api; if (!a) return;
  const uid = a.currentUid();
  for (const s of a.slots(game)) {
    if (uid !== a.currentUid()) return;
    await hydrate(game, s.slot);
  }
}

// 上传前一次性写密文。等待解密或加密期间，其他标签页可能切号、换档或更新同一槽。
export async function saveForUpload(game: string, slot: string, data: unknown): Promise<AccountResult> {
  const a = api, uid = a?.currentUid(), identity = a?.siteIdentity();
  if (!a || !uid) return { ok: false, err: '账号已变更，请重新同步。' };
  const original = readStored(game, slot);
  const stamp = a.saveInfo(game, slot)?.updatedAt;
  let snapshot: unknown;
  try { snapshot = JSON.parse(JSON.stringify(data)); }
  catch { return { ok: false, err: '无法保存当前进度。' }; }
  if (typeof original === 'string' && !await hydrate(game, slot)) return { ok: false, err: unreadableHint() };
  const sealed = await sealAsync(snapshot);
  if (typeof sealed !== 'string' || !isEnvelope(sealed)) return { ok: false, err: '无法加密当前进度，已停止上传。' };
  if (uid !== a.currentUid() || identity !== a.siteIdentity() || stamp !== a.saveInfo(game, slot)?.updatedAt ||
      JSON.stringify(original) !== JSON.stringify(readStored(game, slot))) {
    return { ok: false, err: '账号或本地存档已变更，请重新同步。' };
  }
  const result = a.savePut(game, slot, sealed, { noServer: true });
  if (result.ok) mirror.set(mkey(uid, game, slot), { sealed, plain: snapshot });
  return result;
}

/** 劫持账号库对象：记录读写走密文，拉取后自动解密 */
export function interceptAccount(a: Acct): void {
  if (api) return;
  api = a;
  readStored = a.saveGet.bind(a);
  writeStored = a.savePut.bind(a);
  const origPullAll = a.pullAll.bind(a);
  const origPushAll = a.pushAll.bind(a);
  const origSyncNow = a.syncNow.bind(a);
  a.saveGet = function (game: string, slot: string) {
    const raw = readStored(game, slot);
    /* 磁盘上还是明文（原生路径写的）→ 直接给明文，别让镜像里的旧值盖掉新档 */
    if (typeof raw !== 'string' || !isEnvelope(raw)) return raw;
    const rec = mirrorGet(game, slot);
    return rec?.sealed === raw ? rec.plain : raw;
  };
  a.savePut = function (game, slot, data, opts) {
    const uid = a.currentUid();
    const prior = readStored(game, slot);
    if (typeof prior === 'string' && mirrorGet(game, slot)?.sealed !== prior) {
      return { ok: false, err: unreadableHint() };
    }
    const r = writeStored(game, slot, data, opts);
    if (!uid || !r.ok) return r;
    const k = mkey(uid, game, slot);
    badSlots.delete(k);
    mirror.delete(k);
    // Read the stored snapshot, never a mutable game object after an await.
    if (!isEnvelope(data)) void hydrate(game, slot).catch(err => console.warn(err));
    return r;
  };

  // UI applies the main slot exactly once, after a confirmed download.
  const failed = (err: unknown) => ({ ok: false, err: String(err) });
  async function transfer(game: string, mode: 'pull' | 'push' | 'sync') {
    const uid = a.currentUid();
    const sameAccount = () => uid && uid === a.currentUid();
    try {
      if (mode === 'pull') await warmUp(game);
      else await sealAll(game);
      if (!sameAccount()) return failed('账号已变更。');
      const r = mode === 'push' ? await origPushAll(game)
        : mode === 'sync' ? await origSyncNow(game, readable) : await origPullAll(game, readable);
      if (!r.ok || !sameAccount()) return r.ok ? failed('账号已变更。') : r;
      if ((r.pulled as string[] | undefined)?.includes('main') && !await hydrate(game, 'main')) {
        return failed('账号存档未能解密。');
      }
      return sameAccount() ? r : failed('账号已变更。');
    } catch (err) { return failed(err); }
  }
  a.pullAll = game => transfer(game, 'pull');
  a.pushAll = game => transfer(game, 'push');
  a.syncNow = game => transfer(game, 'sync');
  void open().then(c => {
    if (!c) L.log('⚠️ 账号存档密钥不可用，已暂停加密和上传。', 'danger');
  });
  if (!warmTimer) warmTimer = setInterval(() => { void warmUp('zombie-survival'); }, 15000);
}

/** 账号库就绪后调用一次 */
export function initAccountVault(): void {
  const a = window.DSHAccount as Acct | undefined;
  if (!a) { L.log('ℹ️ 账号库没加载：本机只跑游戏主档（同样加密）。', 'dim'); return; }
  interceptAccount(a);
  void warmUp('zombie-survival');
}

/* 探针用：当前是否已经拿到密钥、镜像里有多少条 */
export const accountVaultStatus = () => ({
  keyReady: !!cipher,
  magic: ENVELOPE_MAGIC,
  mirrored: mirror.size,
});
