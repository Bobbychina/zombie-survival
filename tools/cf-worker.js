/* ============================================================================
   bobbychina 云账号 + 云存档（Cloudflare Worker，单文件）
   ----------------------------------------------------------------------------
   一个 Worker 干三件事：
     1) /api/*    真正的服务端账号：注册 / 登录 / 会话 / 云存档（存 Cloudflare KV）
     2) /relay/*  原来的 GitHub OAuth 跨域中继（浏览器拿不到 GitHub 的 token 端点响应）
     3) /api/score & /api/ghost  游戏全站榜与幽灵车（契约文档见下方「全站排行榜 / 幽灵车」注释段）

   安全模型（重要，别自我感动）：
     · 口令**不在服务端做 KDF**（Workers 免费版每次调用只有 10ms CPU，PBKDF2 210k 轮跑不动）。
       改为：浏览器用 WebCrypto PBKDF2(210k, 16B 盐) 算出 verifier 再上传；
       服务端只存 SHA256(pepper + verifier)，pepper 是 Worker 的 Secret，**不在数据库里**。
       → 只拿到 KV 数据的人，没有 pepper 就无法构造出可登录的 verifier；只拿到 pepper 也没有哈希。
     · 会话令牌 32 字节随机，服务端只存它的 SHA256（带 TTL），泄漏 KV 也拿不到可用令牌。
     · 登录/注册按 IP 限流（每分钟 20 次）挡暴力猜口令。
     · 只接受白名单 Origin 的跨域请求；所有响应 no-store。

   部署：
     1) 控制台 → Workers & Pages → 你的 Worker → 编辑代码 → 整段粘贴本文件 → Deploy
     2) KV：Workers & Pages → KV → Create namespace（名字随意，如 bobbychina-kv）
        → 回到 Worker → Settings → Bindings → Add → KV namespace
           Variable name 必须是 DSH_KV ，选刚建的 namespace → Save（会提示重新部署，点一下）
     3) Secret：Worker → Settings → Variables and Secrets → Add → Secret
           名称 DSH_PEPPER ／ 值 = 随便一串长随机字符（比如 40 位）
        （不配也能跑，但会退化成固定 pepper，/api/health 里会写明 pepper:"default"）
     4) 自检：浏览器打开 https://<你的>.workers.dev/api/health
           期望 {"ok":true,"kv":true,"pepper":"custom"}

    推荐用同目录的 wrangler.toml 声明式部署（cd tools && npx wrangler deploy）：
    绑定写在配置里就不会点错，也不用每次往面板贴代码。

    账号安全模型（免费额度下的取舍）：
      · 口令：客户端 PBKDF2-SHA256 210k → verifier；服务端只存 SHA256(pepper + verifier)
      · 会话：KV 里只存 SHA256(token)，退登即删
      · 存档：客户端 AES-GCM 端到端加密，服务端只有密文
      · 存档密钥（DEK）是随机的，被"口令"和"恢复码"各包一份存在用户记录里（wrap.pw / wrap.rc）：
        忘了口令可以拿恢复码解开 DEK、换个口令重包一次，老存档照旧能读
        （代价：拿到 KV 的人可以离线猜口令，PBKDF2 210k 挡着——这是所有端到端方案的固有属性）
      · 配额：每账号每天 SAVE_WRITES_PER_DAY 次云存档上传（护 KV 免费额度 1000 写/天），
        以 UTC+8 零点为界，超了返回 429 quota_exceeded

   本地测试：本文件不依赖 Cloudflare 专有 API（只用 env.DSH_KV 的 get/put/delete/list），
   所以 tools/dev-api-server.mjs 能用内存 KV 把它跑在 Node 上，tools/test-worker.mjs 直接跑断言。
   ========================================================================== */

const ALLOW_ORIGINS = ['https://bobbychina.github.io', 'http://127.0.0.1:5180', 'http://localhost:5180'];
const RELAY = {
  '/relay/oauth/access_token': 'https://github.com/login/oauth/access_token',
  '/relay/login/device/code': 'https://github.com/login/device/code',
};
const MAX_SAVE_BYTES = 262144;        // 单份存档 256KB
const SESSION_DAYS = 60;
const RL_PER_MIN = 20;                // 每 IP 每分钟的注册/登录尝试上限
const DEFAULT_PEPPER = 'dsh-default-pepper-please-set-DSH_PEPPER';
const SAVE_WRITES_PER_DAY = 10;       // 每账号每天云存档上传上限（护 KV 免费额度：1000 写/天）
const QUOTA_TZ_OFFSET = 8 * 3600e3;   // 以 UTC+8 划"一天"，对国内玩家最直观

/* ---------- 小工具 ---------- */
const enc = new TextEncoder();
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
async function sha256(s) { return hex(await crypto.subtle.digest('SHA-256', enc.encode(s))); }
function rand(n = 32) { return hex(crypto.getRandomValues(new Uint8Array(n))); }
function timingSafeEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
const nowISO = () => new Date().toISOString();

/* ---------- KV 包装（Node 测试时注入内存实现） ---------- */
function kv(env) { return env && env.DSH_KV ? env.DSH_KV : null; }
async function kvGet(env, key, json = true) {
  const k = kv(env); if (!k) return null;
  const raw = await k.get(key, json ? 'json' : 'text');
  return raw === undefined ? null : raw;
}
async function kvPut(env, key, val, opts) {
  const k = kv(env); if (!k) throw new Error('KV 未绑定：见文件顶部第 2 步');
  await k.put(key, typeof val === 'string' ? val : JSON.stringify(val), opts);
}

/* ---------- KV 冷却闸（排行榜 60 秒 / 幽灵车 30 秒共用） ----------
   踩过的坑：KV 的 expirationTtl **下限就是 60 秒**（传 30 会直接报错），
   所以短冷却不能靠 TTL 实现 —— 值里记下开始时间，TTL 取 max(60, sec)，读取时自己算还剩几秒。 */
async function cdLeft(env, key, sec) {
  const rec = await kvGet(env, key);
  if (!rec) return 0;
  const at = Number(rec && rec.at) || Date.now();   // 老格式（值=1，没有时间戳）当"刚开始冷却"算：宁可多拦一次
  return Math.max(0, Math.ceil((at + sec * 1000 - Date.now()) / 1000));
}
async function cdMark(env, key, sec) {
  await kvPut(env, key, { at: Date.now() }, { expirationTtl: Math.max(60, sec) });
}

/* ---------- 存档索引 ---------- */
const saveKey = (uid, game, slot) => 'v:' + uid + ':' + game + ':' + slot;
const idxKey = (uid, game) => 'i:' + uid + ':' + game;
async function idxRead(env, uid, game) { return (await kvGet(env, idxKey(uid, game))) || { slots: {} }; }
async function idxWrite(env, uid, game, idx) {
  if (Object.keys(idx.slots).length) await kvPut(env, idxKey(uid, game), idx);
  else { const k = kv(env); if (k) await k.delete(idxKey(uid, game)); }
}

/* ---------- 会话 ---------- */
async function newSession(env, uid, name) {
  const token = rand(32);
  const exp = Date.now() + SESSION_DAYS * 86400000;
  await kvPut(env, 's:' + (await sha256(token)), { uid, name, exp }, { expirationTtl: SESSION_DAYS * 86400 });
  return { token, exp };
}
async function authed(env, req) {
  const h = req.headers.get('authorization') || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  if (!m) return null;
  const s = await kvGet(env, 's:' + (await sha256(m[1].trim())));
  if (!s || (s.exp && s.exp < Date.now())) return null;
  return { uid: s.uid, name: s.name, token: m[1].trim() };
}

/* ---------- 限流 ---------- */
async function rateLimited(env, req) {
  const ip = req.headers.get('cf-connecting-ip') || req.headers.get('x-forwarded-for') || 'local';
  const key = 'rl:' + ip + ':' + Math.floor(Date.now() / 60000);
  const rec = (await kvGet(env, key)) || { n: 0 };
  rec.n++;
  await kvPut(env, key, rec, { expirationTtl: 120 }).catch(() => { });
  return rec.n > RL_PER_MIN;
}

/* ---------- 响应 ---------- */
function cors(req) {
  const origin = req.headers.get('origin') || '';
  const allow = ALLOW_ORIGINS.includes(origin) ? origin : ALLOW_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Headers': 'content-type, authorization',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Max-Age': '86400',
    'Cache-Control': 'no-store',
    Vary: 'Origin',
  };
}
const json = (req, obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { ...cors(req), 'content-type': 'application/json' } });
const err = (req, status, code, msg) => json(req, { error: code, message: msg }, status);
const readJSON = async req => { try { return await req.json(); } catch { return null; } };
const validName = n => typeof n === 'string' && /^[\w\u4e00-\u9fa5.-]{2,24}$/.test(n);
const validVerifier = v => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);   // PBKDF2-SHA256 → 32B → 64 hex
const validSalt = s => typeof s === 'string' && /^[0-9a-f]{32}$/.test(s);        // 16B → 32 hex
/* 客户端包好的存档密钥（信封加密）：形如 v1.<b64 iv>.<b64 ct>，服务端只存不拆 */
const validWrap = w => typeof w === 'string' && /^v1\.[A-Za-z0-9_-]{12,32}\.[A-Za-z0-9_-]{40,400}$/.test(w);

/* ---------- 每日上传配额 ----------
   免费版 KV 每天只有 1000 次写，所以给每账号每天 10 次云存档上传的机会。
   KV 没有原子自增：并发下最多多放行几次——配额是防滥用，不是计费，容忍这点误差。 */
function dayInfo(ts = Date.now()) {
  const local = ts + QUOTA_TZ_OFFSET;                       // 挪到 UTC+8
  const day = new Date(local).toISOString().slice(0, 10);   // 取日期部分
  const nextMidnightLocal = Math.floor(local / 86400000) * 86400000 + 86400000;
  return {
    day,
    resetAt: new Date(nextMidnightLocal - QUOTA_TZ_OFFSET).toISOString(),
    ttl: Math.ceil((nextMidnightLocal - local) / 1000) + 3600,   // 多留 1 小时，避免边界抖动
  };
}
const quotaKey = (uid, day) => 'q:' + uid + ':' + day;
async function quotaRead(env, uid) {
  const d = dayInfo();
  const rec = await kvGet(env, quotaKey(uid, d.day));
  const used = (rec && Number(rec.n)) || 0;
  return { day: d.day, used, limit: SAVE_WRITES_PER_DAY, left: Math.max(0, SAVE_WRITES_PER_DAY - used), resetAt: d.resetAt, ttl: d.ttl };
}
async function quotaBump(env, uid, q) {
  await kvPut(env, quotaKey(uid, q.day), { n: q.used + 1, day: q.day }, { expirationTtl: q.ttl });
}

/* ---------- 令牌"落地即加密"（AES-GCM，密钥由 DSH_PEPPER 派生） ----------
   为什么不用 PBKDF2 派生这把钥匙：免费版 Worker 只有 10ms CPU，PBKDF2 会超。
   pepper 本身是高熵随机串，单次 SHA-256 做成 AES 密钥在密码学上够用（不涉及抗暴力）。 */
async function atrestKey(env) {
  const seed = await sha256('dsh-at-rest-v1:' + ((env && env.DSH_PEPPER) || DEFAULT_PEPPER));
  const raw = new Uint8Array(32);
  for (let i = 0; i < 32; i++) raw[i] = parseInt(seed.substr(i * 2, 2), 16);
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
async function seal(env, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await atrestKey(env), enc.encode(JSON.stringify(obj)));
  return 'v1.' + b64(iv) + '.' + b64(ct);
}
async function unseal(env, str) {
  const [v, ivs, cts] = String(str || '').split('.');
  if (v !== 'v1' || !ivs || !cts) throw new Error('密文格式不对');
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(ivs) }, await atrestKey(env), unb64(cts));
  return JSON.parse(new TextDecoder().decode(pt));
}

/* ---------- GitHub：token 只在服务端，前端永远拿不到 ---------- */
async function ghApi(token, method, path, body) {
  const r = await fetch('https://api.github.com' + path, {
    method,
    headers: Object.assign({ Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token },
      body ? { 'Content-Type': 'application/json' } : {}),
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  return { ok: r.ok, status: r.status, data, err: (data && data.message) || ('HTTP ' + r.status) };
}
const GIST_DESC = 'bobbychina.github.io/games 云存档（自动生成，可随时删除）';
const FILE_RE = /^[a-z0-9_-]{1,32}__[a-z0-9_-]{1,32}$/i;          // <game>__<slot>，不接受任意文件名
const fileOf = (game, slot) => String(game).toLowerCase() + '__' + String(slot).toLowerCase();
async function ghState(env, uid) {
  const rec = await kvGet(env, 'gh:' + uid);
  if (!rec) return null;
  try { return Object.assign({}, rec, { token: await unseal(env, rec.tokenEnc) }); }
  catch (e) { return null; }                                        // pepper 换过 → 旧令牌解不开，让用户重绑
}
async function ghSaveState(env, uid, st) {
  await kvPut(env, 'gh:' + uid, { tokenEnc: await seal(env, { t: st.token }), login: st.login, avatar: st.avatar || '', gistId: st.gistId || '', linkedAt: st.linkedAt || nowISO() });
}
/** 只认自己那一个 gist：id 存在 KV 里，别的 gist 一律不碰 */
async function ghEnsureGist(env, uid, st) {
  if (st.gistId) {
    const chk = await ghApi(st.token, 'GET', '/gists/' + st.gistId);
    if (chk.ok) return st.gistId;
  }
  const found = await ghApi(st.token, 'GET', '/gists?per_page=100');
  if (found.ok && Array.isArray(found.data)) {
    const hit = found.data.filter(g => g.description === GIST_DESC)[0];
    if (hit) { st.gistId = hit.id; await ghSaveState(env, uid, st); return hit.id; }
  }
  const made = await ghApi(st.token, 'POST', '/gists', { description: GIST_DESC, public: false, files: { 'manifest.json': { content: '{"files":{}}' } } });
  if (!made.ok) throw new Error(made.err);
  st.gistId = made.data.id;
  await ghSaveState(env, uid, st);
  return st.gistId;
}
async function ghReadGist(env, uid, st) {
  const id = await ghEnsureGist(env, uid, st);
  const g = await ghApi(st.token, 'GET', '/gists/' + id);
  if (!g.ok) throw new Error(g.err);
  let manifest = { files: {} };
  try { manifest = JSON.parse((g.data.files['manifest.json'] || {}).content || '{"files":{}}'); } catch { /* 坏了就重建 */ }
  if (!manifest.files) manifest.files = {};
  return { id, gist: g.data, manifest, version: (g.data.history && g.data.history[0] && g.data.history[0].version) || '' };
}
async function ghWriteFile(env, uid, st, name, payload, opts) {
  const cur = await ghReadGist(env, uid, st);
  if (opts && opts.expectVersion && cur.version && opts.expectVersion !== cur.version) {
    return { conflict: true, version: cur.version };                 // 别的设备刚写过 → 让前端先拉再重试
  }
  const files = {};
  files[name + '.json'] = { content: typeof payload === 'string' ? payload : JSON.stringify(payload) };
  if (opts && opts.delete) files[name + '.json'] = null;
  const manifest = { files: Object.assign({}, cur.manifest.files) };
  if (opts && opts.delete) delete manifest.files[name];
  else manifest.files[name] = { updatedAt: (opts && opts.updatedAt) || nowISO(), bytes: (typeof payload === 'string' ? payload : JSON.stringify(payload)).length };
  files['manifest.json'] = { content: JSON.stringify(manifest) };
  const r = await ghApi(st.token, 'PATCH', '/gists/' + cur.id, { files });
  if (!r.ok) throw new Error(r.err);
  return { ok: true, version: (r.data.history && r.data.history[0] && r.data.history[0].version) || '' };
}

/* ---------- 幽灵车（ghost）：把你的最佳单圈轨迹存下来，别人能下载当"影子车"同场跑 ----------
   接口契约（客户端已按这份实现，别随手改字段名）：
     POST /api/ghost   Authorization: Bearer <会话>   —— 上传（**要登录**）
       Body: { game:'racing3d', track:'oval', lap:18345, data:'0,0,0,0;16,1,2,0.1;...' }
         · lap  这条幽灵对应的**单圈毫秒整数**，1000 ~ 600000
         · data 客户端采样串，1 ~ 24000 字符；支持 g1|车型id|单圈毫秒|t,x,z,yaw;...，兼容历史纯数字串
         · 名字只认会话里的账号名，**body 里塞 name 一律忽略**（否则谁都能往别人名下写幽灵）
       响应：
         { ok:true,  kept:true,  best:<lap> }            写入成功（比原来的更好）
         { ok:true,  kept:false, best:<旧的 lap> }       老的那条更好，不覆盖
         { ok:false, err:'cooldown', retryAfter:<秒> }   429：同一个人 + 同一条赛道 30 秒一次
         { ok:false, err:'rate_limited', retryAfter:60 } 429：同 IP 每分钟 20 次（与注册/登录同一套限流）
         { ok:false, err:'bad_game'|'bad_track'|'bad_lap'|'bad_data' }  400：非法字段
         { error:'unauthorized', message:'没登录或会话过期' }            401：没带会话（与 /api/score 同口径）
     GET /api/ghost?game=racing3d&track=oval&name=<账号名>   —— 下载（**不用登录**，公开只读）
       响应：
         { ok:true, ghost:{ name, lap, data, at } }   命中
         { ok:true, ghost:null }                      **没有这条也回 200 + null**（客户端按 null 处理，不要 404）
         { ok:false, err:'bad_game'|'bad_track'|'bad_name' }  400
     KV：ghost:<game>:<track>:<账号名小写> = { name, lap, data, at }（24KB 上限 → 免费版 1000 写/天扛得住）
       冷却键 ghostcd:<game>:<track>:<账号名小写>；账号名键段统一小写（注册本来就大小写不敏感）
   ---------------------------------------------------------------------------- */
const GHOST_LAP_MIN = 1000, GHOST_LAP_MAX = 600000;        // 单圈 1 秒 ~ 10 分钟
const GHOST_DATA_RE = /^[0-9eE+\-.,;:|\s]{1,24000}$/;      // 历史纯数字格式，保留已有客户端契约
/** 赛车实际使用 g1 头与车型 id，不能交给纯数字白名单；逐字段校验，不放宽任意字母。 */
function ghostDataValid(data, lap) {
  if (typeof data !== 'string' || !data.length || data.length > 24000) return false;
  if (GHOST_DATA_RE.test(data)) return true;
  const parts = data.split('|');
  if (parts.length !== 4 || parts[0] !== 'g1' || !/^[a-z][a-z0-9_-]{0,31}$/.test(parts[1])) return false;
  if (!/^\d+$/.test(parts[2]) || Number(parts[2]) !== lap) return false;
  const rows = parts[3].split(';');
  if (rows.length < 2) return false;
  let previousTime = -1;
  for (const row of rows) {
    const fields = row.split(',');
    if (fields.length !== 4 || fields.some(field => !/^-?\d+$/.test(field))) return false;
    const values = fields.map(Number);
    if (values.some(value => !Number.isSafeInteger(value))) return false;
    const time = values[0];
    if (time <= previousTime || time > lap) return false;
    previousTime = time;
  }
  return true;
}
const GHOST_CD_SEC = 30;                                   // 同一个人 + 同一条赛道 30 秒一次
const ghostKey = (game, track, name) => 'ghost:' + game + ':' + track + ':' + String(name).toLowerCase();
const ghostCdKey = (game, track, name) => 'ghostcd:' + game + ':' + track + ':' + String(name).toLowerCase();
/** 幽灵车接口的错误体按契约走 {ok:false, err:'bad_x'}，与 err() 的 {error,message} 不是一套口径 */
const ghostErr = (req, code) => json(req, { ok: false, err: code }, 400);

/* ============================ 主入口 ============================ */
/* ---------- 全站排行榜（游戏要的"全球榜"） ----------
   口径：
     · **看榜不用登录**（GET /api/score 是公开只读），**上榜要登录云账号** —— 服务端只认自己的会话，
       所以名字无法伪造（GitHub-Gist 模式的账号不经过服务端，上不了榜，前端会明说）。
     · 存的东西只有「账号名 + 成绩数字 + 时间戳」，不含 uid / 邮箱 / IP。
     · 写额度：每次提交 1 次读取 + 至多 3 次写（冷却键 / 个人最好 / 榜单快照）；榜单只留前 50，
       其它成绩不落库。免费版 KV 每天 1000 写，够 300+ 次提交。
     · 榜单用「读-改-写」维护，两个人同时提交极小概率丢一条 —— 这个场景下可以接受（榜单不是账本）。
   ----------------------------------------------------------------------------
   两个榜，两套口径（2026-09-23 加赛车榜）：
     · vampire-survivors：生存榜，比 **存活时间**（**越大越好** ⇒ 降序），键 lb:vampire-survivors
     · racing3d        ：赛车榜，比 **最快单圈**（**越小越好** ⇒ 升序），**按赛道分榜** ⇒ 键 lb:racing3d:<track>
       赛车榜没法像生存榜那样只用一个键：不同赛道圈速不可比，所以 track 进 key。
       track 由游戏侧提供，用正则严格限形（别让它变成任意 key 的记事板）。 */
const LB_MAX = 50;
const SCORE_CD_SEC = 60;                                       // 每人每个榜 60 秒一次（冷却闸见 cdLeft / cdMark）
const LB_GAMES = new Set(['vampire-survivors', 'racing3d']);   // 白名单：别让它被当成任意 key 的记事板
const lbKey = (game, track) => 'lb:' + game + (track ? ':' + track : '');
const scoreKey = (game, uid, track) => 'score:' + game + (track ? ':' + track : '') + ':' + uid;
const scoreNum = (v, lo, hi) => { const n = Math.floor(Number(v)); return isFinite(n) && n >= lo && n <= hi ? n : null; };
/** 校验成绩字段：任何一项越界就整条丢掉（宁可漏一个成绩，也不让脏数据进榜） */
function scoreValid(b) {
  if (!b || typeof b !== 'object') return null;
  const game = String(b.game || '');
  if (!LB_GAMES.has(game)) return null;
  const time = scoreNum(b.time, 1, 86400), kills = scoreNum(b.kills, 0, 1000000);
  const level = scoreNum(b.level, 1, 999), wave = scoreNum(b.wave, 1, 9999);
  if (time === null || kills === null || level === null || wave === null) return null;
  return { game, time, kills, level, wave };
}

/* ---- 赛车榜（racing3d）：按赛道分榜，单圈毫秒数越小越好 ---- */
const RACE_TRACK_RE = /^[a-z0-9_-]{2,18}$/;
const RACE_LAP_MIN = 3000, RACE_LAP_MAX = 3600000;      // 单圈 3 秒 ~ 1 小时（挡住手滑与离谱数据）
const RACE_TOTAL_MAX = 86400000, RACE_SPEED_MAX = 1200; // 总用时 ≤ 24h，最高速度 ≤ 1200 km/h
function raceValid(b) {
  if (!b || typeof b !== 'object') return null;
  if (String(b.game || '') !== 'racing3d') return null;
  const track = String(b.track || '').toLowerCase();
  if (!RACE_TRACK_RE.test(track)) return null;
  const lap = scoreNum(b.lap, RACE_LAP_MIN, RACE_LAP_MAX);
  const total = scoreNum(b.total, RACE_LAP_MIN, RACE_TOTAL_MAX);
  const speed = scoreNum(b.speed, 0, RACE_SPEED_MAX);
  if (lap === null || total === null || speed === null) return null;
  return { game: 'racing3d', track, lap, total, speed };
}
// 校验一个成绩是否合法（按 game 分派），返回 null = 脏数据
function scoreAny(b) {
  const game = String((b && b.game) || '');
  if (game === 'racing3d') return raceValid(b);
  return scoreValid(b);
}
async function lbRead(env, game, track) {
  const r = await kvGet(env, lbKey(game, track));
  return (r && Array.isArray(r.list)) ? r : { at: '', list: [] };
}
/** 同名只留一条（换设备/重登还是同一个人）
    · 生存榜按存活时间降序
    · 赛车榜按单圈**升序**（时间越短越靠前） */
function lbInsert(list, row, game) {
  const out = (list || []).filter(x => x && x.name && x.name !== row.name);
  out.push(row);
  if (game === 'racing3d') {
    out.sort((a, b) => (a.lap - b.lap) || (b.speed - a.speed) || String(a.name).localeCompare(String(b.name)));
  } else {
    out.sort((a, b) => (b.time - a.time) || (b.kills - a.kills) || String(a.name).localeCompare(String(b.name)));
  }
  return out.slice(0, LB_MAX);
}
/** 个人最好是否被刷新（两个榜的方向相反） */
function lbBetter(game, row, prev) {
  if (!prev) return true;
  if (game === 'racing3d') return row.lap < (prev.lap || Infinity);
  return row.time > (prev.time || 0) || (row.time === (prev.time || 0) && row.kills > (prev.kills || 0));
}

// Restricted to the game endpoint. Do not expand account CORS.
// vs2 keeps the original twenty doubles. Numeric vectors have a fixed, bounded schema.
function balanceVectors(groups) {
  const limits = [
    [4,16,24,36], null, Array(12).fill(1), Array(16).fill(16),
    Array(20).fill(1e9), Array(20).fill(1e9), Array(10).fill(1e9),
    Array(7).fill(1e9), [10000,1e9,10000,10000,1e9,1e9],
    [4,4,4,1e9,1e9,1e9,1e9], Array(20).fill(1e9)
  ];
  if (!Array.isArray(groups) || groups.length !== limits.length) return false;
  if (!Array.isArray(groups[1]) || ![5,10,15,20].includes(groups[1].length)) return false;
  limits[1] = Array(groups[1].length / 5).fill([16,16,1,24,16]).flat();
  return groups.every((v,i) => Array.isArray(v) && v.length === limits[i].length &&
    v.every((n,j) => Number.isSafeInteger(n) && n >= 0 && n <= limits[i][j])) &&
    groups[5].every((n,i)=>n<=groups[4][i] && groups[10][i]<=n) &&
    groups[9][2]<=groups[9][1] && groups[9][1]<=groups[9][0];
}

async function balance(req, env) {
  const origin = req.headers.get('origin');
  if (!['https://bobbycn.cc','https://www.bobbycn.cc','https://bobbychina.github.io'].includes(origin))
    return new Response(null, {status:403});
  const reply = status => new Response(null, {status, headers:{
    'Access-Control-Allow-Origin':origin, 'Access-Control-Allow-Methods':'POST',
    'Access-Control-Allow-Headers':'content-type', 'Cache-Control':'no-store', Vary:'Origin'
  }});
  if (req.method === 'OPTIONS') return reply(204);
  if (req.method !== 'POST') return reply(405);
  if (req.headers.get('content-type') !== 'application/json') return reply(415);
  if (req.headers.has('content-encoding') || !req.body) return reply(400);
  const reader = req.body.getReader();
  let raw = '';
  const decoder = new TextDecoder();
  let bytes = 0;
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > 2048) { await reader.cancel(); return reply(413); }
      raw += decoder.decode(value,{stream:true});
    }
    const row = JSON.parse(raw + decoder.decode());
    if (!Array.isArray(row)) return reply(400);
    const v2 = row[0] === 'vs2';
    if (!v2 && bytes > 768) return reply(413);
    if (row.length !== (v2 ? 26 : 25)) return reply(400);
    const vectors = v2 ? row.pop() : [];
    if (v2 && !balanceVectors(vectors)) return reply(400);
    const [version,run,mode,event,chapter,...values] = row;
    if ((!v2 && version !== 'vs1') || typeof run !== 'string' || !/^[a-f0-9]{24}$/.test(run) ||
        !['campaign','surge','endless'].includes(mode) ||
        !['minute','clear','death','failed','victory','exit','boss','practice','stop'].includes(event) ||
        !Number.isInteger(chapter) || chapter < 1 || chapter > 6 ||
        !values.every(n => Number.isSafeInteger(n) && n >= 0 && n <= 1e9)) return reply(400);
    if (!env.VS_BALANCE) return reply(503);
    env.VS_BALANCE.writeDataPoint({indexes:[run],blobs:[version,mode,event,String(chapter),...vectors.map(v=>v.join(','))],doubles:values});
    return reply(204);
  } catch (e) { return reply(e instanceof SyntaxError ? 400 : 503); }
}


export async function handle(req, env) {
  const url = new URL(req.url);
  const path = url.pathname;
  if (path === '/api/vs-balance') return balance(req, env);
  const pepper = (env && env.DSH_PEPPER) || DEFAULT_PEPPER;

  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });

  /* ---- GitHub OAuth 中继（保留旧路径 /oauth/access_token 兼容已部署的前端） ---- */
  const relayTarget = RELAY[path] || RELAY[path.replace(/^\/(oauth|login)\//, '/relay/$1/')] ||
    (path === '/oauth/access_token' ? RELAY['/relay/oauth/access_token'] : null);
  if (relayTarget && req.method === 'POST') {
    let body = await req.text();
    const secret = env && env.GH_CLIENT_SECRET;
    if (/oauth\/access_token$/.test(relayTarget) && secret && !/(^|&)client_secret=/.test(body)) {
      body += '&client_secret=' + encodeURIComponent(secret);
    }
    try {
      const r = await fetch(relayTarget, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body,
      });
      return new Response(await r.text(), { status: r.status, headers: { ...cors(req), 'content-type': 'application/json' } });
    } catch (e) {
      return err(req, 502, 'upstream_failed', String(e && e.message || e));
    }
  }
  if (RELAY[path] || path === '/oauth/access_token') return err(req, 405, 'method_not_allowed', '只接受 POST');
  if (path === '/' || path === '') return json(req, { ok: true, service: 'bobbychina cloud', api: ['/api/health', '/api/hit', '/api/register', '/api/login', '/api/recover/begin', '/api/recover/commit', '/api/me', '/api/quota', '/api/saves', '/api/save', '/api/score', '/api/ghost'] });

  /* ---- 第一方匿名计数（页面访问量）: 写 Analytics Engine，不占 KV 写额度 ----
     为什么不用 KV：KV 免费版每天只有 1000 次写，页面访问量会瞬间把它刷光，
     而 Analytics Engine 免费额度是 10 万点/天，正好干这个。
     隐私：只记页面路径 / 来源域名 / 语言 / 屏宽，不写 Cookie、不存 IP、不做指纹。 */
  if (path === '/api/hit' && req.method === 'POST') {
    if (!ALLOW_ORIGINS.includes(req.headers.get('origin') || '')) {
      return err(req, 403, 'bad_origin', '只接受本站页面的计数请求');
    }
    const b = (await readJSON(req)) || {};
    const page = String(b.p || '/').slice(0, 120);
    const ref = String(b.r || '').slice(0, 80);
    const lang = String(b.l || '').slice(0, 16);
    const wide = Number(b.w) || 0;
    const ae = env && env.AE;
    if (!ae || typeof ae.writeDataPoint !== 'function') {
      return json(req, { ok: false, reason: 'no_analytics_engine' }, 200);   // 没绑 AE 也不报错，静默降级
    }
    try {
      ae.writeDataPoint({ blobs: [page, ref, lang], doubles: [1, wide], indexes: [page] });
      return json(req, { ok: true }, 200);
    } catch (e) {
      return json(req, { ok: false, reason: 'write_failed' }, 200);
    }
  }

  /* ---- 健康检查 ---- */
  if (path === '/api/health') {
    let kvOk = false;
    try { const k = kv(env); if (k) { await k.put('__health', '1', { expirationTtl: 60 }); kvOk = true; } } catch { kvOk = false; }
    return json(req, { ok: true, kv: kvOk, pepper: (env && env.DSH_PEPPER) ? 'custom' : 'default', time: nowISO() });
  }

  /* ---- 需要 KV 的接口 ---- */
  if (path.startsWith('/api/')) {
    if (!kv(env)) return err(req, 503, 'kv_missing', 'Worker 还没绑定 KV：Settings → Bindings → 添加 DSH_KV');

    if (path === '/api/register' && req.method === 'POST') {
      if (await rateLimited(env, req)) return err(req, 429, 'rate_limited', '请求太频繁，等一分钟再试');
      const b = await readJSON(req);
      if (!b || !validName(b.name)) return err(req, 400, 'bad_name', '用户名 2~24 字，可用中文/字母/数字/._-');
      if (!validVerifier(b.verifier) || !validSalt(b.salt)) return err(req, 400, 'bad_credential', '客户端派生值格式不对');
      /* 恢复码是可选的：给了就必须三件套齐全（盐 + 派生值 + 用它包好的存档密钥） */
      const hasRc = b.rcVerifier || b.rcSalt || (b.wrap && b.wrap.rc);
      if (hasRc && !(validVerifier(b.rcVerifier) && validSalt(b.rcSalt) && b.wrap && validWrap(b.wrap.rc))) {
        return err(req, 400, 'bad_recovery', '恢复码字段不完整');
      }
      if (b.wrap && b.wrap.pw && !validWrap(b.wrap.pw)) return err(req, 400, 'bad_wrap', '存档密钥包裹格式不对');
      const key = 'u:' + String(b.name).toLowerCase();
      if (await kvGet(env, key)) return err(req, 409, 'name_taken', '这个名字已经被注册了');
      const uid = rand(9);
      const rec = {
        uid, name: b.name, email: String(b.email || '').slice(0, 120),
        salt: b.salt, pw: await sha256(pepper + b.verifier), v: 1, createdAt: nowISO(),
      };
      if (hasRc) { rec.rcSalt = b.rcSalt; rec.rcPw = await sha256(pepper + b.rcVerifier); }
      if (b.wrap && validWrap(b.wrap.pw)) rec.wrap = { pw: b.wrap.pw, ...(hasRc ? { rc: b.wrap.rc } : {}) };
      await kvPut(env, key, rec);
      await kvPut(env, 'uid:' + uid, { name: rec.name });
      const s = await newSession(env, uid, rec.name);
      return json(req, { uid, name: rec.name, email: rec.email, createdAt: rec.createdAt,
        wrap: rec.wrap || null, hasRecovery: !!rec.rcPw, ...s }, 201);
    }

    if (path === '/api/login' && req.method === 'POST') {
      if (await rateLimited(env, req)) return err(req, 429, 'rate_limited', '请求太频繁，等一分钟再试');
      const b = await readJSON(req);
      if (!b || !validName(b.name) || !validVerifier(b.verifier)) return err(req, 400, 'bad_request', '缺用户名或派生值');
      const rec = await kvGet(env, 'u:' + String(b.name).toLowerCase());
      const want = await sha256(pepper + b.verifier);
      // 用户名不存在时也走一次哈希比较，避免用响应时间区分"用户不存在/口令错"
      if (!rec || !timingSafeEq(rec.pw, want)) return err(req, 401, 'bad_credentials', '用户名或口令不对');
      const s = await newSession(env, rec.uid, rec.name);
      /* 把"被口令包好的存档密钥"交给客户端：服务端解不开，但忘口令时客户端可用恢复码解开它 */
      return json(req, { uid: rec.uid, name: rec.name, email: rec.email || '', createdAt: rec.createdAt,
        wrap: rec.wrap || null, hasRecovery: !!rec.rcPw, ...s });
    }

    /* ---- 忘记口令：用恢复码找回（两个都是登录前接口，所以放在鉴权之前） ----
       流程：begin 校验恢复码 → 客户端用恢复码解开存档密钥 → commit 换新口令 + 重包密钥
       服务端全程只见到密文，既不知道恢复码也不知道新口令的明文。 */
    if (path === '/api/recover/begin' && req.method === 'POST') {
      if (await rateLimited(env, req)) return err(req, 429, 'rate_limited', '请求太频繁，等一分钟再试');
      const b = await readJSON(req);
      if (!b || !validName(b.name) || !validVerifier(b.rcVerifier)) return err(req, 400, 'bad_request', '缺用户名或恢复码派生值');
      const rec = await kvGet(env, 'u:' + String(b.name).toLowerCase());
      const want = await sha256(pepper + b.rcVerifier);
      if (!rec || !rec.rcPw || !timingSafeEq(rec.rcPw, want)) {
        return err(req, 401, 'bad_recovery', '恢复码不对，或这个账号没有设置恢复码');
      }
      if (!rec.wrap || !rec.wrap.rc) return err(req, 409, 'no_wrap', '这个账号没有可恢复的存档密钥（旧版账号，请用原口令登录后补设恢复码）');
      return json(req, { ok: true, name: rec.name, rcSalt: rec.rcSalt, wrap: { rc: rec.wrap.rc } });
    }
    if (path === '/api/recover/commit' && req.method === 'POST') {
      if (await rateLimited(env, req)) return err(req, 429, 'rate_limited', '请求太频繁，等一分钟再试');
      const b = await readJSON(req);
      if (!b || !validName(b.name) || !validVerifier(b.rcVerifier)) return err(req, 400, 'bad_request', '缺用户名或恢复码派生值');
      if (!validVerifier(b.verifier) || !validSalt(b.salt) || !b.wrap || !validWrap(b.wrap.pw)) {
        return err(req, 400, 'bad_request', '缺新口令派生值 / 新盐 / 重包后的密钥');
      }
      const key = 'u:' + String(b.name).toLowerCase();
      const rec = await kvGet(env, key);
      const want = await sha256(pepper + b.rcVerifier);
      if (!rec || !rec.rcPw || !timingSafeEq(rec.rcPw, want)) return err(req, 401, 'bad_recovery', '恢复码不对');
      rec.pw = await sha256(pepper + b.verifier);     // 换口令哈希
      rec.salt = b.salt;                              // 换口令盐（恢复码的盐不动 → 恢复码继续有效）
      rec.wrap = { pw: b.wrap.pw, ...(rec.wrap && rec.wrap.rc ? { rc: rec.wrap.rc } : {}) };
      rec.recoveredAt = nowISO();
      await kvPut(env, key, rec);
      const s = await newSession(env, rec.uid, rec.name);
      return json(req, { ok: true, uid: rec.uid, name: rec.name, email: rec.email || '', createdAt: rec.createdAt,
        wrap: rec.wrap, hasRecovery: true, recovered: true, ...s });
    }

    /* 登录前取盐（公开接口）：用户不存在时也返回一个稳定的假盐，
       避免用响应差异去枚举"哪些用户名已注册" */
    if (path === '/api/salt' && req.method === 'GET') {
      if (await rateLimited(env, req)) return err(req, 429, 'rate_limited', '请求太频繁，等一分钟再试');
      const name = String(url.searchParams.get('name') || '');
      if (!validName(name)) return err(req, 400, 'bad_name', '用户名格式不对');
      const rec = await kvGet(env, 'u:' + name.toLowerCase());
      const salt = (rec && rec.salt) ? rec.salt : (await sha256('nosuch:' + name.toLowerCase() + pepper)).slice(0, 32);
      return json(req, { salt });
    }

    /* ---- 全站排行榜：**看榜不用登录**（公开只读），上榜才要登录 ---- */
    if (path === '/api/score' && req.method === 'GET') {
      const game = String(url.searchParams.get('game') || '');
      if (!LB_GAMES.has(game)) return err(req, 400, 'bad_game', '没有这个榜：' + [...LB_GAMES].join(' / '));
      if (game === 'racing3d') {
        /* 赛车榜按赛道分开：不同赛道圈速不可比 */
        const track = String(url.searchParams.get('track') || '').toLowerCase();
        if (!RACE_TRACK_RE.test(track)) return err(req, 400, 'bad_track', '要带 track 参数（赛道 id，如 oval / dirt）');
        const rec = await lbRead(env, game, track);
        return json(req, { ok: true, game, track, updatedAt: rec.at || '', list: rec.list });
      }
      const rec = await lbRead(env, game);
      return json(req, { ok: true, game, updatedAt: rec.at || '', list: rec.list });
    }

    /* ---- 幽灵车：**下载不用登录**（和看榜一个口径，公开只读） ---- */
    if (path === '/api/ghost' && req.method === 'GET') {
      const game = String(url.searchParams.get('game') || '');
      if (!LB_GAMES.has(game)) return ghostErr(req, 'bad_game');
      const track = String(url.searchParams.get('track') || '').toLowerCase();
      if (!RACE_TRACK_RE.test(track)) return ghostErr(req, 'bad_track');
      const name = String(url.searchParams.get('name') || '');
      if (!validName(name)) return ghostErr(req, 'bad_name');
      const rec = await kvGet(env, ghostKey(game, track, name));
      if (!rec) return json(req, { ok: true, ghost: null });     // 没有这条也回 200 + null（客户端按 null 处理）
      /* 只挑契约里的四个字段回，KV 里多塞了东西也不外泄 */
      return json(req, { ok: true, ghost: { name: rec.name, lap: rec.lap, data: rec.data, at: rec.at } });
    }

    const me = await authed(env, req);
    if (!me) return err(req, 401, 'unauthorized', '没登录或会话过期');

    /* ---- 提交一局成绩上榜（要登录）：只留个人最好的一局，再并进全站前 50 ---- */
    if (path === '/api/score' && req.method === 'POST') {
      if (await rateLimited(env, req)) return err(req, 429, 'rate_limited', '请求太频繁，等一分钟再试');
      const raw = await readJSON(req);
      const s = scoreAny(raw);
      if (!s) return err(req, 400, 'bad_score', '成绩字段不合法（生存榜: game/time/kills/level/wave；赛车榜: game=racing3d & track/lap/total/speed）');
      /* KV 的 expirationTtl 下限为 60 秒，实际冷却按记录时间计算。 */
      const cooldownSec = s.game === 'racing3d' ? 15 : SCORE_CD_SEC;
      const cdKey = 'scorecd:' + s.game + (s.track ? ':' + s.track : '') + ':' + me.uid;
      const wait = await cdLeft(env, cdKey, cooldownSec);
      if (wait > 0) return json(req, { ok: false, error: 'cooldown', message: '刚提交过，' + wait + ' 秒后再来' }, 429);
      await cdMark(env, cdKey, cooldownSec);

      const name = String(me.name || '').slice(0, 24);
      const row = (s.game === 'racing3d')
        ? { name, lap: s.lap, total: s.total, speed: s.speed, at: nowISO() }
        : { name, time: s.time, kills: s.kills, level: s.level, wave: s.wave, at: nowISO() };
      const prev = await kvGet(env, scoreKey(s.game, me.uid, s.track));
      const better = lbBetter(s.game, row, prev);
      if (better) await kvPut(env, scoreKey(s.game, me.uid, s.track), row);
      const mine = better ? row : prev;

      const lb = await lbRead(env, s.game, s.track);
      const list = lbInsert(lb.list, mine, s.game);
      await kvPut(env, lbKey(s.game, s.track), { at: nowISO(), list });
      const rank = list.findIndex(x => x.name === mine.name) + 1;
      const best = (s.game === 'racing3d')
        ? { lap: mine.lap, total: mine.total || 0, speed: mine.speed || 0 }
        : { time: mine.time, kills: mine.kills || 0, level: mine.level || 1, wave: mine.wave || 1 };
      return json(req, { ok: true, better, rank, best, list });
    }

    /* ---- 上传幽灵车（要登录）：只留自己更好的那条，名字取会话账号名 ---- */
    if (path === '/api/ghost' && req.method === 'POST') {
      if (await rateLimited(env, req)) return json(req, { ok: false, err: 'rate_limited', retryAfter: 60 }, 429);
      const b = (await readJSON(req)) || {};
      const game = String(b.game || '');
      if (!LB_GAMES.has(game)) return ghostErr(req, 'bad_game');
      const track = String(b.track || '').toLowerCase();
      if (!RACE_TRACK_RE.test(track)) return ghostErr(req, 'bad_track');
      /* lap 必须是整数：scoreNum 会向下取整，所以再比一次原值，挡住 18345.5 这种 */
      const lap = scoreNum(b.lap, GHOST_LAP_MIN, GHOST_LAP_MAX);
      if (lap === null || lap !== Number(b.lap)) return ghostErr(req, 'bad_lap');
      if (!ghostDataValid(b.data, lap)) return ghostErr(req, 'bad_data');

      const name = String(me.name || '').slice(0, 24);           // 名字只认会话，body 里的 name 一律不看（防冒充）
      /* 冷却闸在写之前：同一人同赛道 30 秒内重复提交直接回 cooldown（与 /api/score 的闸门顺序一致） */
      const cdKey = ghostCdKey(game, track, name);
      const wait = await cdLeft(env, cdKey, GHOST_CD_SEC);
      if (wait > 0) return json(req, { ok: false, err: 'cooldown', retryAfter: wait }, 429);
      await cdMark(env, cdKey, GHOST_CD_SEC);

      const key = ghostKey(game, track, name);
      const prev = await kvGet(env, key);
      if (prev && Number(prev.lap) <= lap) {                     // 老的那条更好 → 不覆盖，如实回旧的 best
        return json(req, { ok: true, kept: false, best: Number(prev.lap) });
      }
      await kvPut(env, key, { name, lap, data: b.data, at: Date.now() });
      return json(req, { ok: true, kept: true, best: lap });
    }

    /* ---- 今日上传额度（账号面板显示"今天还能传几次"） ---- */
    if (path === '/api/quota' && req.method === 'GET') {      const q = await quotaRead(env, me.uid);
      return json(req, { used: q.used, limit: q.limit, left: q.left, resetAt: q.resetAt });
    }

    /* ---- 补设恢复码（老账号：口令登录后补一份"被恢复码包好的存档密钥"） ---- */
    if (path === '/api/wrap' && req.method === 'POST') {
      const b = await readJSON(req);
      if (!b || !validVerifier(b.rcVerifier) || !validSalt(b.rcSalt) || !b.wrap || !validWrap(b.wrap.rc)) {
        return err(req, 400, 'bad_request', '缺 rcVerifier / rcSalt / wrap.rc');
      }
      const key = 'u:' + String(me.name).toLowerCase();
      const rec = await kvGet(env, key);
      if (!rec) return err(req, 404, 'not_found', '账号记录不见了');
      rec.rcSalt = b.rcSalt;
      rec.rcPw = await sha256(pepper + b.rcVerifier);
      rec.wrap = { ...(rec.wrap || {}), rc: b.wrap.rc };
      if (b.wrap.pw && validWrap(b.wrap.pw)) rec.wrap.pw = b.wrap.pw;   // 老账号同时补口令包，之后就走上信封加密
      await kvPut(env, key, rec);
      return json(req, { ok: true, hasRecovery: true });
    }

    /* ---- 改口令：只重包存档密钥，云端密文一个字节都不用动 ---- */
    if (path === '/api/password' && req.method === 'POST') {
      const b = await readJSON(req);
      if (!b || !validVerifier(b.verifier) || !validSalt(b.salt) || !b.wrap || !validWrap(b.wrap.pw)) {
        return err(req, 400, 'bad_request', '缺新口令派生值 / 新盐 / 重包后的密钥');
      }
      const key = 'u:' + String(me.name).toLowerCase();
      const rec = await kvGet(env, key);
      if (!rec) return err(req, 404, 'not_found', '账号记录不见了');
      rec.pw = await sha256(pepper + b.verifier);
      rec.salt = b.salt;
      rec.wrap = { ...(rec.wrap || {}), pw: b.wrap.pw };
      rec.pwChangedAt = nowISO();
      await kvPut(env, key, rec);
      return json(req, { ok: true });
    }

    /* ---- GitHub 绑定：换 token 只在服务端做，前端拿到的永远只是用户名/头像 ---- */
    if (path === '/api/gh/bind' && req.method === 'POST') {
      const b = await readJSON(req);
      if (!b || !b.code || !b.client_id) return err(req, 400, 'bad_request', '缺 code / client_id');
      const secret = env && env.GH_CLIENT_SECRET;
      if (!secret) return err(req, 503, 'no_secret', 'Worker 没配 GH_CLIENT_SECRET，无法在服务端换 token');
      const form = new URLSearchParams({
        client_id: b.client_id, client_secret: secret, code: String(b.code),
        redirect_uri: String(b.redirect_uri || ''), ...(b.verifier ? { code_verifier: String(b.verifier) } : {}),
      });
      let tok = null;
      try {
        const r = await fetch('https://github.com/login/oauth/access_token', {
          method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: form.toString(),
        });
        tok = await r.json();
      } catch (e) { return err(req, 502, 'github_unreachable', String(e && e.message || e)); }
      if (!tok || !tok.access_token) {
        /* 把 GitHub 的错误码一并带出来：bad_verification_code = 客户端凭据没问题、只是 code 无效；
           incorrect_client_credentials = client_id/secret 配错了。排查时一眼能分清（这次就是靠它验证 secret 生效的） */
        const code = (tok && tok.error) || '';
        const desc = (tok && tok.error_description) || code || '换 token 失败';
        return json(req, { error: 'exchange_failed', github: code, message: desc + (code ? '（' + code + '）' : '') }, 400);
      }
      const usr = await ghApi(tok.access_token, 'GET', '/user');
      if (!usr.ok) return err(req, 400, 'token_invalid', usr.err);
      const st = { token: tok.access_token, login: usr.data.login, avatar: usr.data.avatar_url || '', gistId: '', linkedAt: nowISO() };
      try { await ghEnsureGist(env, me.uid, st); } catch (e) { /* 建 gist 失败不影响绑定 */ }
      return json(req, { ok: true, login: st.login, avatar: st.avatar, gistId: st.gistId, scope: 'gist read:user' });
    }
    if (path === '/api/gh/token' && req.method === 'POST') {
      const b = await readJSON(req);
      const t = String((b && b.token) || '').trim();
      if (!/^(gh[pousr]_|github_pat_)/.test(t)) return err(req, 400, 'bad_token', '这不像 GitHub 令牌');
      const usr = await ghApi(t, 'GET', '/user');
      if (!usr.ok) return err(req, 400, 'token_invalid', usr.err);
      const st = { token: t, login: usr.data.login, avatar: usr.data.avatar_url || '', gistId: '', linkedAt: nowISO() };
      try { await ghEnsureGist(env, me.uid, st); } catch (e) { }
      return json(req, { ok: true, login: st.login, avatar: st.avatar, gistId: st.gistId });
    }
    if (path === '/api/gh/status' && req.method === 'GET') {
      const st = await ghState(env, me.uid);
      return json(req, st ? { bound: true, login: st.login, avatar: st.avatar, gistId: st.gistId, linkedAt: st.linkedAt }
        : { bound: false });
    }
    if (path === '/api/gh/unbind' && req.method === 'POST') {
      const st = await ghState(env, me.uid);
      let revoked = false;
      if (st) {
        /* 退出就顺手在 GitHub 侧撤销这个 token（用户不用再手动去设置页删） */
        const secret = env && env.GH_CLIENT_SECRET, cid = (await readJSON(req) || {}).client_id;
        if (secret && cid) {
          try {
            const r = await fetch('https://api.github.com/applications/' + cid + '/token', {
              method: 'DELETE', headers: { Authorization: 'Basic ' + btoa(cid + ':' + secret), Accept: 'application/vnd.github+json' },
              body: JSON.stringify({ access_token: st.token }),
            });
            revoked = r.ok || r.status === 204;
          } catch (e) { /* 撤销失败也要把本地令牌删掉 */ }
        }
      }
      const k = kv(env); await k.delete('gh:' + me.uid);
      return json(req, { ok: true, revoked });
    }
    /* 设备码：整条流程也放服务端，前端只拿到 9 位码（token 同样不落地前端） */
    if (path === '/api/gh/device/start' && req.method === 'POST') {
      const b = (await readJSON(req)) || {};
      if (!b.client_id) return err(req, 400, 'bad_request', '缺 client_id');
      let d = null;
      try {
        const r = await fetch('https://github.com/login/device/code', {
          method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
          body: new URLSearchParams({ client_id: String(b.client_id), scope: 'gist read:user' }).toString(),
        });
        d = await r.json();
      } catch (e) { return err(req, 502, 'github_unreachable', String(e && e.message || e)); }
      if (!d || !d.device_code) return err(req, 502, 'device_failed', (d && (d.error_description || d.error)) || '拿设备码失败');
      await kvPut(env, 'dev:' + me.uid, { device_code: d.device_code, client_id: String(b.client_id) }, { expirationTtl: 900 });
      return json(req, { user_code: d.user_code, verification_uri: d.verification_uri, expires_in: d.expires_in, interval: d.interval });
    }
    if (path === '/api/gh/device/poll' && req.method === 'POST') {
      const rec = await kvGet(env, 'dev:' + me.uid);
      if (!rec) return err(req, 409, 'no_device', '没有进行中的设备码流程');
      let t = null;
      try {
        const r = await fetch('https://github.com/login/oauth/access_token', {
          method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
          body: new URLSearchParams({ client_id: rec.client_id, device_code: rec.device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }).toString(),
        });
        t = await r.json();
      } catch (e) { return err(req, 502, 'github_unreachable', String(e && e.message || e)); }
      if (t && t.access_token) {
        const usr = await ghApi(t.access_token, 'GET', '/user');
        if (!usr.ok) return err(req, 400, 'token_invalid', usr.err);
        const st = { token: t.access_token, login: usr.data.login, avatar: usr.data.avatar_url || '', gistId: '', linkedAt: nowISO() };
        try { await ghEnsureGist(env, me.uid, st); } catch (e) { }
        await kv(env).delete('dev:' + me.uid);
        return json(req, { ok: true, login: st.login, avatar: st.avatar, gistId: st.gistId });
      }
      if (t && t.error && t.error !== 'authorization_pending' && t.error !== 'slow_down') {
        return err(req, 400, 'device_failed', t.error_description || t.error);
      }
      return json(req, { ok: false, pending: true });
    }

    /* 代理读写 Gist：前端只能通过这里，且只允许动我们那一个 gist 里的 <game>__<slot>.json */
    if (path === '/api/gh/saves' && req.method === 'GET') {
      const st = await ghState(env, me.uid);
      if (!st) return err(req, 409, 'not_bound', '这个账号还没绑定 GitHub');
      const game = String(url.searchParams.get('game') || '').toLowerCase();
      try {
        const cur = await ghReadGist(env, me.uid, st);
        const slots = Object.keys(cur.manifest.files)
          .filter(f => FILE_RE.test(f) && (!game || f.split('__')[0] === game))
          .map(f => ({ game: f.split('__')[0], slot: f.split('__')[1], ...cur.manifest.files[f] }));
        return json(req, { ok: true, gistId: cur.id, version: cur.version, slots });
      } catch (e) { return err(req, 502, 'gist_failed', String(e.message)); }
    }
    if (path === '/api/gh/save' && req.method === 'GET') {
      const st = await ghState(env, me.uid);
      if (!st) return err(req, 409, 'not_bound', '这个账号还没绑定 GitHub');
      const name = fileOf(url.searchParams.get('game') || '', url.searchParams.get('slot') || '');
      if (!FILE_RE.test(name)) return err(req, 400, 'bad_name', 'game/slot 只允许字母数字_-');
      try {
        const cur = await ghReadGist(env, me.uid, st);
        const f = cur.gist.files[name + '.json'];
        if (!f) return err(req, 404, 'not_found', 'Gist 里没有这份存档');
        const content = f.truncated ? await (await fetch(f.raw_url)).text() : f.content;
        let payload = null; try { payload = JSON.parse(content); } catch { payload = { raw: content }; }
        return json(req, { ok: true, payload, updatedAt: (cur.manifest.files[name] || {}).updatedAt || '', version: cur.version });
      } catch (e) { return err(req, 502, 'gist_failed', String(e.message)); }
    }
    if (path === '/api/gh/save' && req.method === 'PUT') {
      const st = await ghState(env, me.uid);
      if (!st) return err(req, 409, 'not_bound', '这个账号还没绑定 GitHub');
      const b = await readJSON(req);
      const name = fileOf((b && b.game) || '', (b && b.slot) || '');
      if (!FILE_RE.test(name) || !b || typeof b.payload === 'undefined') return err(req, 400, 'bad_request', '缺 game/slot/payload 或名字不合法');
      const body = typeof b.payload === 'string' ? b.payload : JSON.stringify(b.payload);
      if (body.length > MAX_SAVE_BYTES) return err(req, 413, 'too_large', '单份存档上限 ' + Math.round(MAX_SAVE_BYTES / 1024) + 'KB');
      try {
        const r = await ghWriteFile(env, me.uid, st, name, body, { updatedAt: b.updatedAt, expectVersion: b.expectVersion });
        if (r.conflict) return json(req, { error: 'conflict', message: '别的设备刚写过，先拉取再重试', version: r.version }, 409);
        return json(req, { ok: true, version: r.version, updatedAt: b.updatedAt || nowISO() });
      } catch (e) { return err(req, 502, 'gist_failed', String(e.message)); }
    }
    if (path === '/api/gh/save' && req.method === 'DELETE') {
      const st = await ghState(env, me.uid);
      if (!st) return err(req, 409, 'not_bound', '这个账号还没绑定 GitHub');
      const name = fileOf(url.searchParams.get('game') || '', url.searchParams.get('slot') || '');
      if (!FILE_RE.test(name)) return err(req, 400, 'bad_name', 'game/slot 只允许字母数字_-');
      try { await ghWriteFile(env, me.uid, st, name, null, { delete: true }); return json(req, { ok: true }); }
      catch (e) { return err(req, 502, 'gist_failed', String(e.message)); }
    }

    if (path === '/api/logout' && req.method === 'POST') {
      const k = kv(env); await k.delete('s:' + (await sha256(me.token)));
      return json(req, { ok: true });
    }

    if (path === '/api/me' && req.method === 'GET') {
      const rec = await kvGet(env, 'u:' + String(me.name).toLowerCase());
      const games = {};
      if (rec) {
        const list = await kvList(env, 'i:' + rec.uid + ':');
        for (const k of list) {
          const game = k.name.slice(('i:' + rec.uid + ':').length);
          const idx = await kvGet(env, k.name);
          games[game] = idx ? Object.entries(idx.slots).map(([slot, v]) => ({ slot, ...v })) : [];
        }
      }
      return json(req, { uid: me.uid, name: me.name, email: (rec && rec.email) || '', createdAt: (rec && rec.createdAt) || '', games });
    }

    /* 列出某个游戏（或全部游戏）的存档索引 */
    if (path === '/api/saves' && req.method === 'GET') {
      const want = url.searchParams.get('game');
      if (want) {
        const idx = await idxRead(env, me.uid, want);
        return json(req, { game: want, slots: Object.entries(idx.slots).map(([slot, v]) => ({ slot, ...v })) });
      }
      const out = {};
      for (const k of await kvList(env, 'i:' + me.uid + ':')) {
        const game = k.name.slice(('i:' + me.uid + ':').length);
        const idx = await kvGet(env, k.name);
        out[game] = idx ? Object.entries(idx.slots).map(([slot, v]) => ({ slot, ...v })) : [];
      }
      return json(req, { games: out });
    }

    /* 取一份存档 */
    if (path === '/api/save' && req.method === 'GET') {
      const game = url.searchParams.get('game'), slot = url.searchParams.get('slot');
      if (!game || !slot) return err(req, 400, 'bad_request', '缺 game / slot');
      const rec = await kvGet(env, saveKey(me.uid, game, slot));
      if (!rec) return err(req, 404, 'not_found', '云端没有这份存档');
      return json(req, rec);
    }

    /* 写一份存档（幂等覆盖，带 digest 供客户端校验完整性） */
    if (path === '/api/save' && req.method === 'PUT') {
      const b = await readJSON(req);
      if (!b || !b.game || !b.slot || typeof b.data === 'undefined') return err(req, 400, 'bad_request', '缺 game / slot / data');
      /* 每日上传配额：先查后写，超了直接 429，让 KV 免费额度（1000 写/天）撑得住 */
      const q = await quotaRead(env, me.uid);
      if (q.used >= q.limit) {
        const hoursLeft = Math.max(1, Math.ceil((Date.parse(q.resetAt) - Date.now()) / 3600000));
        return json(req, { error: 'quota_exceeded', used: q.used, limit: q.limit, left: 0, resetAt: q.resetAt,
          message: `今天的云存档上传次数用完了（${q.limit}/${q.limit}），${hoursLeft} 小时后（UTC+8 零点）恢复` }, 429);
      }
      const body = JSON.stringify(b.data);
      if (body.length > MAX_SAVE_BYTES) return err(req, 413, 'too_large', '单份存档上限 ' + Math.round(MAX_SAVE_BYTES / 1024) + 'KB');
      const game = String(b.game).slice(0, 64), slot = String(b.slot).slice(0, 64);
      /* 乐观并发：带上你上次看到的 updatedAt，若云端已经被别的设备改过就 409，让前端先拉再重试
         （不放任"最后写入赢"把另一台设备的进度吃掉） */
      const prev = await kvGet(env, saveKey(me.uid, game, slot));
      if (b.expectUpdatedAt && prev && prev.updatedAt && prev.updatedAt !== b.expectUpdatedAt) {
        return json(req, { error: 'conflict', message: '云端这份存档已被别的设备更新', updatedAt: prev.updatedAt }, 409);
      }
      const rec = { updatedAt: nowISO(), bytes: body.length, digest: b.digest || '', data: b.data, enc: !!b.enc };
      await kvPut(env, saveKey(me.uid, game, slot), rec);
      const idx = await idxRead(env, me.uid, game);
      idx.slots[slot] = { updatedAt: rec.updatedAt, bytes: rec.bytes, digest: rec.digest };
      await idxWrite(env, me.uid, game, idx);
      /* 计数放在写成功之后：计数失败就当这次白送，绝不因为配额记账而丢存档 */
      try { await quotaBump(env, me.uid, q); } catch { /* 记账失败不影响存档 */ }
      return json(req, { ok: true, slot, updatedAt: rec.updatedAt, bytes: rec.bytes,
        quota: { used: q.used + 1, limit: q.limit, left: Math.max(0, q.limit - q.used - 1), resetAt: q.resetAt } });
    }

    /* 删一份存档 */
    if (path === '/api/save' && req.method === 'DELETE') {
      const game = url.searchParams.get('game'), slot = url.searchParams.get('slot');
      if (!game || !slot) return err(req, 400, 'bad_request', '缺 game / slot');
      const k = kv(env);
      await k.delete(saveKey(me.uid, game, slot));
      const idx = await idxRead(env, me.uid, game);
      delete idx.slots[slot];
      await idxWrite(env, me.uid, game, idx);
      return json(req, { ok: true });
    }

    /* 注销账号：删掉 vault 里这个 uid 的一切（存档 + 索引 + 会话 + 用户名记录） */
    if (path === '/api/deleteAccount' && req.method === 'POST') {
      const b = await readJSON(req);
      if (!b || b.confirm !== me.name) return err(req, 400, 'need_confirm', '要把用户名原样传进 confirm');
      const k = kv(env);
      for (const prefix of ['v:' + me.uid + ':', 'i:' + me.uid + ':', 'q:' + me.uid + ':']) {
        for (const item of await kvList(env, prefix)) await k.delete(item.name);
      }
      await k.delete('u:' + String(me.name).toLowerCase());
      await k.delete('uid:' + me.uid);
      await k.delete('s:' + (await sha256(me.token)));
      return json(req, { ok: true });
    }

    return err(req, 404, 'no_such_api', '没有这个接口：' + path);
  }

  return err(req, 404, 'not_found', '没这个路径：' + path);
}

/** KV 列表（Node 内存实现与 Cloudflare 都提供 list({prefix, limit, cursor})） */
async function kvList(env, prefix, limit = 1000) {
  const k = kv(env); if (!k) return [];
  const out = [];
  let cursor;
  do {
    const r = await k.list({ prefix, limit, cursor });
    (r.keys || []).forEach(x => out.push(x));
    cursor = r.list_complete ? undefined : r.cursor;
  } while (cursor && out.length < 5000);
  return out;
}

export default { fetch: (req, env) => handle(req, env) };
