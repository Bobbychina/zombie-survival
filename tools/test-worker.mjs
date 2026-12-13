/* 云账号后端（Cloudflare Worker）的端到端测试：不连 Cloudflare，用内存 KV 把 handle() 跑起来。
   覆盖：注册/重名/坏参数、登录/错口令、会话与鉴权、存档增删查改、跨设备同步、限流、
        注销清空、CORS 白名单、以及 GitHub 中继的转发（fetch 打桩）。
   用法：node tools/test-worker.mjs      （退出码 0 = 全绿） */
import { handle } from './cf-worker.js';
import { memoryKV } from './memory-kv.mjs';

const env = { DSH_KV: memoryKV(), DSH_PEPPER: 'test-pepper-please-change', GH_CLIENT_SECRET: 'ghs_fake' };
const ORIGIN = 'https://bobbychina.github.io';
let pass = 0, fail = 0;
const results = [];

function ok(name, cond, extra = '') {
  if (cond) { pass++; results.push('  ✅ ' + name); }
  else { fail++; results.push('  ⛔ ' + name + (extra ? '  → ' + extra : '')); }
}
const req = (method, path, { body, token, origin = ORIGIN, ip } = {}) => new Request('https://api.test' + path, {
  method,
  headers: {
    ...(body ? { 'content-type': 'application/json' } : {}),
    ...(token ? { authorization: 'Bearer ' + token } : {}),
    ...(origin ? { origin } : {}),
    ...(ip ? { 'cf-connecting-ip': ip } : {}),
  },
  ...(body ? { body: JSON.stringify(body) } : {}),
});
const j = async r => { const t = await r.text(); try { return JSON.parse(t); } catch { return { raw: t }; } };
/* 客户端派生值：真机上由浏览器 WebCrypto 算，这里直接给固定 64 hex */
const VER = 'a'.repeat(64), VER2 = 'b'.repeat(64), SALT = 'c'.repeat(32);

console.log('\n=== bobbychina 云账号后端 · 端到端测试 ===\n');

/* 1. 健康检查 */
{
  const r = await handle(req('GET', '/api/health'), env);
  const b = await j(r);
  ok('health 200 + kv 已绑定 + pepper 自定义', r.status === 200 && b.kv === true && b.pepper === 'custom', JSON.stringify(b));
  const r2 = await handle(req('GET', '/api/health'), { ...env, DSH_KV: null });
  ok('没绑 KV 时 health 仍可用并如实报告 kv:false', r2.status === 200 && (await j(r2)).kv === false);
}

/* 2. 注册 */
let token1 = '', uid1 = '';
{
  const bad = await handle(req('POST', '/api/register', { body: { name: 'a', verifier: VER, salt: SALT } }), env);
  ok('用户名太短 → 400', bad.status === 400, String(bad.status));
  const badVer = await handle(req('POST', '/api/register', { body: { name: 'tester', verifier: 'xyz', salt: SALT } }), env);
  ok('派生值格式不对 → 400', badVer.status === 400, String(badVer.status));
  const r = await handle(req('POST', '/api/register', { body: { name: 'tester', verifier: VER, salt: SALT, email: 't@example.com' } }), env);
  const b = await j(r);
  token1 = b.token; uid1 = b.uid;
  ok('注册成功 201 + 返回 uid/token', r.status === 201 && !!b.uid && !!b.token, JSON.stringify(b).slice(0, 120));
  ok('服务器不存明文口令（KV 里只有 pepper+verifier 的哈希）', !JSON.stringify(env.DSH_KV._dump()).includes(VER));
  const dup = await handle(req('POST', '/api/register', { body: { name: 'TESTER', verifier: VER2, salt: SALT } }), env);
  ok('重名（大小写不敏感）→ 409', dup.status === 409, String(dup.status));
}

/* 3. 登录 */
{
  const wrong = await handle(req('POST', '/api/login', { body: { name: 'tester', verifier: VER2 } }), env);
  ok('口令错 → 401', wrong.status === 401, String(wrong.status));
  const ghost = await handle(req('POST', '/api/login', { body: { name: 'nobody', verifier: VER } }), env);
  ok('用户不存在 → 401（与口令错同样话术）', ghost.status === 401);
  const r = await handle(req('POST', '/api/login', { body: { name: 'tester', verifier: VER } }), env);
  const b = await j(r);
  ok('登录成功 + 新 token', r.status === 200 && !!b.token && b.uid === uid1);
}

/* 4. 会话与鉴权 */
{
  const noTok = await handle(req('GET', '/api/me'), env);
  ok('无 token → 401', noTok.status === 401);
  const badTok = await handle(req('GET', '/api/me', { token: 'deadbeef' }), env);
  ok('伪造 token → 401', badTok.status === 401);
  const me = await j(await handle(req('GET', '/api/me', { token: token1 }), env));
  ok('/api/me 返回账号信息', me.name === 'tester' && me.uid === uid1, JSON.stringify(me).slice(0, 120));
}

/* 5. 存档：写 → 读 → 列表 → 跨设备 → 删 */
{
  const save = { day: 12, hp: 88, mat: 41, inv: { wood: 9 }, __integrity: { d: 'abc' } };
  const put = await handle(req('PUT', '/api/save', { token: token1, body: { game: 'zombie-survival', slot: 'main', data: save, digest: 'abc' } }), env);
  ok('PUT 存档 200', put.status === 200, String(put.status));
  const got = await j(await handle(req('GET', '/api/save?game=zombie-survival&slot=main', { token: token1 }), env));
  ok('GET 存档内容一致', JSON.stringify(got.data) === JSON.stringify(save));
  ok('GET 带 updatedAt/bytes/digest', !!got.updatedAt && got.bytes > 0 && got.digest === 'abc');
  const list = await j(await handle(req('GET', '/api/saves?game=zombie-survival', { token: token1 }), env));
  ok('索引里有 main 槽', list.slots.length === 1 && list.slots[0].slot === 'main', JSON.stringify(list));
  /* 新设备 = 新登录 */
  const t2 = (await j(await handle(req('POST', '/api/login', { body: { name: 'tester', verifier: VER } }), env))).token;
  const list2 = await j(await handle(req('GET', '/api/saves?game=zombie-survival', { token: t2 }), env));
  const got2 = await j(await handle(req('GET', '/api/save?game=zombie-survival&slot=main', { token: t2 }), env));
  ok('另一台设备能列出并拉到同一份存档', list2.slots.length === 1 && JSON.stringify(got2.data) === JSON.stringify(save));
  const big = await handle(req('PUT', '/api/save', { token: token1, body: { game: 'zombie-survival', slot: 'huge', data: 'x'.repeat(300000) } }), env);
  ok('超大存档 → 413', big.status === 413, String(big.status));
  const del = await handle(req('DELETE', '/api/save?game=zombie-survival&slot=main', { token: token1 }), env);
  const gone = await handle(req('GET', '/api/save?game=zombie-survival&slot=main', { token: token1 }), env);
  ok('DELETE 后读到 404', del.status === 200 && gone.status === 404);
  const list3 = await j(await handle(req('GET', '/api/saves?game=zombie-survival', { token: token1 }), env));
  ok('索引同步清理（空游戏不再出现在 /api/me 里）', list3.slots.length === 0);
}

/* 6. 登出使 token 失效 */
{
  const t = (await j(await handle(req('POST', '/api/login', { body: { name: 'tester', verifier: VER } }), env))).token;
  await handle(req('POST', '/api/logout', { token: t }), env);
  const after = await handle(req('GET', '/api/me', { token: t }), env);
  ok('登出后 token 立刻失效', after.status === 401);
}

/* 7. CORS 白名单 */
{
  const good = await handle(req('GET', '/api/health', { origin: ORIGIN }), env);
  ok('允许的 Origin 原样回显', good.headers.get('access-control-allow-origin') === ORIGIN, String(good.headers.get('access-control-allow-origin')));
  const evil = await handle(req('GET', '/api/health', { origin: 'https://evil.example' }), env);
  ok('陌生 Origin 不回显它（只给默认站点）', evil.headers.get('access-control-allow-origin') === ORIGIN, String(evil.headers.get('access-control-allow-origin')));
  const pre = await handle(req('OPTIONS', '/api/login', { origin: ORIGIN }), env);
  ok('OPTIONS 预检 204', pre.status === 204);
}

/* 8. 限流（每 IP 每分钟 20 次） */
{
  const e2 = { ...env, DSH_KV: memoryKV(), DSH_PEPPER: env.DSH_PEPPER };
  await handle(req('POST', '/api/register', { body: { name: 'rl', verifier: VER, salt: SALT } }), e2);
  let limited = false, codes = [];
  for (let i = 0; i < 25; i++) {
    const r = await handle(req('POST', '/api/login', { body: { name: 'rl', verifier: VER2 } }), e2);
    codes.push(r.status);
    if (r.status === 429) { limited = true; break; }
  }
  ok('暴力猜口令会被限流（429）', limited, '状态序列 ' + codes.join(','));
}

/* 9. 注销账号 */
{
  const e3 = { ...env, DSH_KV: memoryKV() };
  const t = (await j(await handle(req('POST', '/api/register', { body: { name: 'gone', verifier: VER, salt: SALT } }), e3))).token;
  await handle(req('PUT', '/api/save', { token: t, body: { game: 'g', slot: 's', data: { a: 1 } } }), e3);
  const wrong = await handle(req('POST', '/api/deleteAccount', { token: t, body: { confirm: 'nope' } }), e3);
  ok('注销需要原样确认用户名', wrong.status === 400);
  const del = await handle(req('POST', '/api/deleteAccount', { token: t, body: { confirm: 'gone' } }), e3);
  const relog = await handle(req('POST', '/api/login', { body: { name: 'gone', verifier: VER } }), e3);
  /* 只允许剩下限流计数器（rl:<ip>:<分钟>，自带 TTL）——账号、会话、存档索引都必须清干净 */
  const leftovers = Object.keys(e3.DSH_KV._dump()).filter(k => !k.startsWith('rl:'));
  ok('注销后账号没了、存档也清了', del.status === 200 && relog.status === 401 && leftovers.length === 0, '剩余 ' + JSON.stringify(leftovers));
}

/* 10. 并发保护 + GitHub 绑定（token 只在服务端、加密落盘、只能碰自己那一个 gist） */
{
  const e = { ...env, DSH_KV: memoryKV(), GH_CLIENT_SECRET: 'ghs_fake' };
  const t = (await j(await handle(req('POST', '/api/register', { body: { name: 'ghuser', verifier: VER, salt: SALT } }), e))).token;
  /* KV 存档的乐观并发 */
  await handle(req('PUT', '/api/save', { token: t, body: { game: 'g', slot: 'main', data: { a: 1 } } }), e);
  const first = await j(await handle(req('GET', '/api/save?game=g&slot=main', { token: t }), e));
  const okPut = await handle(req('PUT', '/api/save', { token: t, body: { game: 'g', slot: 'main', data: { a: 2 }, expectUpdatedAt: first.updatedAt } }), e);
  ok(('带上最新的 updatedAt 可以正常覆盖'), okPut.status === 200);
  const stale = await handle(req('PUT', '/api/save', { token: t, body: { game: 'g', slot: 'main', data: { a: 3 }, expectUpdatedAt: '2020-01-01T00:00:00.000Z' } }), e);
  const staleBody = await j(stale);
  ok('拿着过期 updatedAt 写入 → 409 conflict（不吃掉别的设备的进度）', stale.status === 409 && staleBody.error === 'conflict', JSON.stringify(staleBody));

  /* GitHub：把 fetch 打桩成"假 GitHub" */
  const realFetch = globalThis.fetch;
  const ghCalls = [];
  const gistFiles = {};
  globalThis.fetch = async (url, init) => {
    const u = String(url), m = (init && init.method) || 'GET';
    ghCalls.push(m + ' ' + u.replace('https://api.github.com', '').replace('https://github.com', ''));
    const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json' } });
    if (u.includes('github.com/login/oauth/access_token')) {
      const body = String(init.body || '');
      if (!body.includes('client_secret=ghs_fake')) return J({ error: 'incorrect_client_credentials' }, 200);
      return J({ access_token: 'ghp_SERVERSIDE', token_type: 'bearer', scope: 'gist read:user' });
    }
    if (u.endsWith('/user')) return J({ login: 'bobby', avatar_url: 'https://x/a.png' });
    if (u.includes('/gists?per_page')) return J([]);
    if (m === 'POST' && /\/gists$/.test(u)) { gistFiles['manifest.json'] = { content: '{"files":{}}' }; return J({ id: 'gist1', files: gistFiles }, 201); }
    if (m === 'GET' && u.includes('/gists/gist1')) return J({ id: 'gist1', files: gistFiles, history: [{ version: 'v' + ghCalls.length }] });
    if (m === 'PATCH' && u.includes('/gists/gist1')) {
      const body = JSON.parse(init.body);
      for (const [k, v] of Object.entries(body.files)) { if (v === null) delete gistFiles[k]; else gistFiles[k] = { content: v.content }; }
      return J({ id: 'gist1', files: gistFiles, history: [{ version: 'v' + ghCalls.length }] });
    }
    if (m === 'DELETE' && u.includes('/applications/')) return new Response(null, { status: 204 });
    return J({ message: 'unstubbed ' + m + ' ' + u }, 404);
  };

  const bind = await j(await handle(req('POST', '/api/gh/bind', { token: t, body: { code: 'CODE1', client_id: 'Ov23liXX', redirect_uri: 'https://bobbychina.github.io/games/oauth-callback.html' } }), e));
  ok('绑定 GitHub：服务端换 token，前端只拿到 login（token 不出现）', bind.ok === true && bind.login === 'bobby' && !('token' in bind) && !JSON.stringify(bind).includes('ghp_'), JSON.stringify(bind));
  const dump = JSON.stringify(e.DSH_KV._dump());
  ok('令牌在 KV 里是密文（AES-GCM v1. 前缀，找不到明文）', dump.includes('v1.') && !dump.includes('ghp_SERVERSIDE'));
  const st = await j(await handle(req('GET', '/api/gh/status', { token: t }), e));
  ok('状态接口只回 login/头像/gistId', st.bound === true && st.login === 'bobby' && st.gistId === 'gist1' && !JSON.stringify(st).includes('ghp_'));

  const putGh = await j(await handle(req('PUT', '/api/gh/save', { token: t, body: { game: 'zombie-survival', slot: 'main', payload: { enc: 'CIPHERTEXT' }, updatedAt: '2026-09-12T00:00:00.000Z' } }), e));
  ok('通过 Worker 代理写 Gist（前端不碰 token）', putGh.ok === true, JSON.stringify(putGh));
  const listGh = await j(await handle(req('GET', '/api/gh/saves?game=zombie-survival', { token: t }), e));
  ok('列 Gist 里的槽位', listGh.slots.length === 1 && listGh.slots[0].slot === 'main');
  const getGh = await j(await handle(req('GET', '/api/gh/save?game=zombie-survival&slot=main', { token: t }), e));
  ok('读回 Gist 内容', JSON.stringify(getGh.payload) === JSON.stringify({ enc: 'CIPHERTEXT' }));
  const conflict = await handle(req('PUT', '/api/gh/save', { token: t, body: { game: 'zombie-survival', slot: 'main', payload: { enc: 'X' }, expectVersion: 'vOLD' } }), e);
  ok('Gist 版本对不上 → 409（不自作主张覆盖）', conflict.status === 409, String(conflict.status));
  const evil = await handle(req('PUT', '/api/gh/save', { token: t, body: { game: '../../evil', slot: 'x', payload: {} } }), e);
  ok('非法 game/slot 名 → 400（不许写到别的文件）', evil.status === 400, String(evil.status));
  const delGh = await handle(req('DELETE', '/api/gh/save?game=zombie-survival&slot=main', { token: t }), e);
  const listAfter = await j(await handle(req('GET', '/api/gh/saves?game=zombie-survival', { token: t }), e));
  ok('删掉 Gist 里的存档', delGh.status === 200 && listAfter.slots.length === 0);
  const unbind = await j(await handle(req('POST', '/api/gh/unbind', { token: t, body: { client_id: 'Ov23liXX' } }), e));
  const stAfter = await j(await handle(req('GET', '/api/gh/status', { token: t }), e));
  ok('解绑会去 GitHub 撤销 token 并清掉服务端记录', unbind.revoked === true && stAfter.bound === false,
    'revoked=' + unbind.revoked + ' ghCalls=' + ghCalls.filter(c => c.startsWith('DELETE')).join(','));
  const notBound = await handle(req('GET', '/api/gh/saves?game=g', { token: t }), e);
  ok('解绑后再调 Gist 接口 → 409 not_bound', notBound.status === 409);
  globalThis.fetch = realFetch;
}

/* 12. 每日上传配额（每账号 10 次/天，护 KV 免费额度 1000 写/天） */
{
  const e = { ...env, DSH_KV: memoryKV(), DSH_PEPPER: env.DSH_PEPPER };
  const t = (await j(await handle(req('POST', '/api/register', { body: { name: 'quota', verifier: VER, salt: SALT } }), e))).token;
  const q0 = await j(await handle(req('GET', '/api/quota', { token: t }), e));
  ok('新账号额度 0/10，剩 10 次', q0.used === 0 && q0.limit === 10 && q0.left === 10, JSON.stringify(q0));
  ok('额度带重置时间（ISO 串）', /^\d{4}-\d{2}-\d{2}T/.test(q0.resetAt), q0.resetAt);

  let last = null;
  for (let i = 1; i <= 10; i++) {
    last = await handle(req('PUT', '/api/save', { token: t, body: { game: 'g', slot: 'auto', data: { i } } }), e);
    if (last.status !== 200) break;
  }
  const b10 = await j(last);
  ok('第 10 次上传仍然成功', last.status === 200, 'HTTP ' + last.status);
  ok('第 10 次响应带回剩余额度 0', b10.quota && b10.quota.used === 10 && b10.quota.left === 0, JSON.stringify(b10.quota));

  const over = await handle(req('PUT', '/api/save', { token: t, body: { game: 'g', slot: 'auto', data: { i: 11 } } }), e);
  const ob = await j(over);
  ok('第 11 次上传 → 429 quota_exceeded', over.status === 429 && ob.error === 'quota_exceeded', 'HTTP ' + over.status + ' ' + ob.error);
  ok('429 里带 used/limit/resetAt 供前端提示', ob.used === 10 && ob.limit === 10 && !!ob.resetAt, JSON.stringify(ob).slice(0, 120));
  const still = await j(await handle(req('GET', '/api/save?game=g&slot=auto', { token: t }), e));
  ok('被拒的那次没污染云端存档（仍是第 10 次的内容）', still.data.i === 10, JSON.stringify(still.data));

  const t2 = (await j(await handle(req('POST', '/api/register', { body: { name: 'quota2', verifier: VER2, salt: SALT } }), e))).token;
  const r2 = await handle(req('PUT', '/api/save', { token: t2, body: { game: 'g', slot: 'auto', data: { ok: 1 } } }), e);
  ok('额度按账号隔离（别人不受影响）', r2.status === 200, 'HTTP ' + r2.status);

  const qkey = Object.keys(e.DSH_KV._dump()).find(k => k.startsWith('q:'));
  ok('配额计数落在 KV 里（q:<uid>:<日期>）', !!qkey && /^q:[0-9a-f]+:\d{4}-\d{2}-\d{2}$/.test(qkey), String(qkey));
  await e.DSH_KV.delete(qkey);
  const next = await handle(req('PUT', '/api/save', { token: t, body: { game: 'g', slot: 'auto', data: { i: 11 } } }), e);
  ok('跨天（计数键过期）后额度恢复', next.status === 200, 'HTTP ' + next.status);
  const del = await handle(req('DELETE', '/api/save?game=g&slot=auto', { token: t }), e);
  const qAfterDel = await j(await handle(req('GET', '/api/quota', { token: t }), e));
  ok('删除存档不消耗也不退还额度', del.status === 200 && qAfterDel.used === 1, JSON.stringify(qAfterDel));
}

/* 13. 恢复码：忘口令也能找回账号 + 拿回云存档密钥；老账号可补设 */
{
  const e = { ...env, DSH_KV: memoryKV(), DSH_PEPPER: env.DSH_PEPPER };
  const WRAP = 'v1.' + 'A'.repeat(16) + '.' + 'B'.repeat(44);
  const WRAP2 = 'v1.' + 'C'.repeat(16) + '.' + 'D'.repeat(44);
  const RCSALT = 'd'.repeat(32), RCVER = 'e'.repeat(64), VER3 = 'f'.repeat(64), SALT3 = '1'.repeat(32);
  const reg = await j(await handle(req('POST', '/api/register', {
    body: { name: 'recover', verifier: VER, salt: SALT, rcVerifier: RCVER, rcSalt: RCSALT, wrap: { pw: WRAP, rc: WRAP2 } } }), e));
  ok('注册带恢复码 → 201 且 hasRecovery=true', reg.hasRecovery === true && reg.wrap && reg.wrap.rc === WRAP2, JSON.stringify(reg).slice(0, 100));
  ok('注册响应里没有口令/恢复码哈希、也不回显派生值（只有包好的密文）',
    reg.pw === undefined && reg.rcPw === undefined
      && !JSON.stringify(reg).includes(VER) && !JSON.stringify(reg).includes(RCVER),
    JSON.stringify(reg).slice(0, 100));
  const lg = await j(await handle(req('POST', '/api/login', { body: { name: 'recover', verifier: VER } }), e));
  ok('登录响应带回口令包好的密钥（服务端解不开）', lg.wrap && lg.wrap.pw === WRAP, JSON.stringify(lg.wrap || {}));

  const badRc = await handle(req('POST', '/api/recover/begin', { body: { name: 'recover', rcVerifier: VER2 } }), e);
  ok('恢复码错 → 401', badRc.status === 401, String(badRc.status));
  const begin = await j(await handle(req('POST', '/api/recover/begin', { body: { name: 'recover', rcVerifier: RCVER } }), e));
  ok('恢复码对 → 拿到 rcSalt + 被恢复码包好的密钥', begin.ok === true && begin.rcSalt === RCSALT && begin.wrap.rc === WRAP2, JSON.stringify(begin));

  const badCommit = await handle(req('POST', '/api/recover/commit', {
    body: { name: 'recover', rcVerifier: VER2, verifier: VER3, salt: SALT3, wrap: { pw: WRAP } } }), e);
  ok('恢复码错时不许改口令 → 401', badCommit.status === 401, String(badCommit.status));
  const commit = await handle(req('POST', '/api/recover/commit', {
    body: { name: 'recover', rcVerifier: RCVER, verifier: VER3, salt: SALT3, wrap: { pw: WRAP } } }), e);
  const cb = await j(commit);
  ok('恢复码改口令成功并直接发会话', commit.status === 200 && !!cb.token && cb.recovered === true, String(commit.status));
  const oldPw = await handle(req('POST', '/api/login', { body: { name: 'recover', verifier: VER } }), e);
  const newPw = await handle(req('POST', '/api/login', { body: { name: 'recover', verifier: VER3 } }), e);
  ok('旧口令立即失效、新口令可登录', oldPw.status === 401 && newPw.status === 200, oldPw.status + '/' + newPw.status);
  const again = await j(await handle(req('POST', '/api/recover/begin', { body: { name: 'recover', rcVerifier: RCVER } }), e));
  ok('恢复码改口令后仍然有效（同一个 DEK 还在）', again.ok === true && again.wrap.rc === WRAP2);

  const t3 = (await j(await handle(req('POST', '/api/register', { body: { name: 'legacy', verifier: VER, salt: SALT } }), e))).token;
  const noRc = await handle(req('POST', '/api/recover/begin', { body: { name: 'legacy', rcVerifier: RCVER } }), e);
  ok('没设过恢复码的账号 → 401（恢复不了，如实说）', noRc.status === 401, String(noRc.status));
  const set = await handle(req('POST', '/api/wrap', { token: t3, body: { rcSalt: RCSALT, rcVerifier: RCVER, wrap: { rc: WRAP2, pw: WRAP } } }), e);
  const afterSet = await j(await handle(req('POST', '/api/recover/begin', { body: { name: 'legacy', rcVerifier: RCVER } }), e));
  ok('老账号补设恢复码后即可走恢复流程', set.status === 200 && afterSet.ok === true && afterSet.wrap.rc === WRAP2, String(set.status));

  const t4 = (await j(await handle(req('POST', '/api/login', { body: { name: 'legacy', verifier: VER } }), e))).token;
  const chg = await handle(req('POST', '/api/password', { token: t4, body: { verifier: VER3, salt: SALT3, wrap: { pw: WRAP } } }), e);
  const oldAfter = await handle(req('POST', '/api/login', { body: { name: 'legacy', verifier: VER } }), e);
  const newAfter = await handle(req('POST', '/api/login', { body: { name: 'legacy', verifier: VER3 } }), e);
  ok('改口令后旧口令失效、新口令可用（云端密文不用重传）', chg.status === 200 && oldAfter.status === 401 && newAfter.status === 200);
  ok('改口令不会伤到恢复码', (await j(await handle(req('POST', '/api/recover/begin', { body: { name: 'legacy', rcVerifier: RCVER } }), e))).ok === true);
  const badWrap = await handle(req('POST', '/api/password', { token: t4, body: { verifier: VER3, salt: SALT3, wrap: { pw: 'not-a-wrap' } } }), e);
  ok('非法密钥包裹格式 → 400', badWrap.status === 400, String(badWrap.status));
}

/* 14. 访问计数：只认白名单 Origin、写 Analytics Engine、没绑 AE 时静默降级 */
{
  const writes = [];
  const e = { ...env, DSH_KV: memoryKV(), DSH_PEPPER: env.DSH_PEPPER, AE: { writeDataPoint: (p) => writes.push(p) } };
  const good = await handle(req('POST', '/api/hit', { body: { p: '/games/', r: 'github.com', w: 1280, l: 'zh-CN' } }), e);
  const gb = await j(good);
  ok('白名单 Origin 计数 → 200 ok:true', good.status === 200 && gb.ok === true, JSON.stringify(gb));
  ok('写进了 Analytics Engine（blobs=页面/来源/语言）', writes.length === 1 && writes[0].blobs[0] === '/games/' && writes[0].blobs[1] === 'github.com' && writes[0].blobs[2] === 'zh-CN', JSON.stringify(writes));
  ok('计数点里不含任何 IP / Cookie 字段', JSON.stringify(writes[0]).indexOf('ip') === -1 && JSON.stringify(writes[0]).indexOf('cookie') === -1, JSON.stringify(writes[0]).slice(0, 120));

  const evil = await handle(req('POST', '/api/hit', { body: { p: '/spam' }, origin: 'https://evil.example' }), e);
  ok('陌生 Origin 计数 → 403（不给外站刷）', evil.status === 403, String(evil.status));
  ok('被拒的请求没有写进 AE', writes.length === 1, 'writes=' + writes.length);

  const noAe = await handle(req('POST', '/api/hit', { body: { p: '/x' } }), { ...env, DSH_KV: memoryKV() });
  const nb = await j(noAe);
  ok('没绑 AE 时静默降级（200 + no_analytics_engine，不报错）', noAe.status === 200 && nb.ok === false && nb.reason === 'no_analytics_engine', JSON.stringify(nb));

  const longBody = await handle(req('POST', '/api/hit', { body: { p: 'x'.repeat(500), r: 'y'.repeat(500), l: 'z'.repeat(90), w: 99999 } }), e);
  ok('超长字段被截断（p≤120 / r≤80 / l≤16）', longBody.status === 200 && writes[1].blobs[0].length === 120 && writes[1].blobs[1].length === 80 && writes[1].blobs[2].length === 16,
    JSON.stringify(writes[1].blobs.map(x => x.length)));
}

/* 14b. 全站排行榜：生存榜（降序）与赛车榜（按赛道分榜・单圈升序） */
{
  const e = { ...env, DSH_KV: memoryKV(), DSH_PEPPER: 'test-pepper-please-change' };
  /* 这一段请求数远超每 IP 每分钟 20 次的上限（测的是排行榜不是限流），
     所以每条请求都换一个 cf-connecting-ip，别让限流器把排行榜用例淹了 */
  let ipN = 0;
  const rq = (method, path, opts = {}) => req(method, path, { ...opts, ip: '10.9.' + (Math.floor(ipN / 250)) + '.' + (ipN++ % 250) });
  const mk = async (name, ver, salt) => (await j(await handle(rq('POST', '/api/register', { body: { name, verifier: ver, salt } }), e))).token;
  const t1 = await mk('racer1', VER, SALT);
  const t2 = await mk('racer2', VER2, SALT);

  /* 看榜不用登录 */
  const anon = await handle(rq('GET', '/api/score?game=racing3d&track=oval'), e);
  const anonB = await j(anon);
  ok('赛车榜 GET 不用登录（公开只读）', anon.status === 200 && anonB.ok === true && Array.isArray(anonB.list) && anonB.list.length === 0, JSON.stringify(anonB).slice(0, 120));
  const noTrack = await handle(rq('GET', '/api/score?game=racing3d'), e);
  ok('赛车榜不带 track → 400 bad_track', noTrack.status === 400 && (await j(noTrack)).error === 'bad_track');
  const badTrack = await handle(rq('GET', '/api/score?game=racing3d&track=../etc'), e);
  ok('赛道 id 只认 [a-z0-9_-]{2,18} → 400', badTrack.status === 400);
  const badGame = await handle(rq('GET', '/api/score?game=hack'), e);
  ok('未登记的游戏 → 400 bad_game', badGame.status === 400);

  /* 上榜要登录 */
  const noAuth = await handle(rq('POST', '/api/score', { body: { game: 'racing3d', track: 'oval', lap: 61234, total: 190000, speed: 210 } }), e);
  ok('没登录提交赛车成绩 → 401', noAuth.status === 401, String(noAuth.status));

  const sub = (token, body) => handle(rq('POST', '/api/score', { body, token }), e);
  const r1 = await j(await sub(t1, { game: 'racing3d', track: 'oval', lap: 61234, total: 190000, speed: 210 }));
  ok('提交合法赛车成绩 → ok + rank 1', r1.ok === true && r1.rank === 1 && r1.better === true, JSON.stringify(r1).slice(0, 160));
  const cd = await sub(t1, { game: 'racing3d', track: 'oval', lap: 60000, total: 180000, speed: 215 });
  ok('同一榜 60 秒冷却 → 429 cooldown', cd.status === 429 && (await j(cd)).error === 'cooldown');
  const cdOther = await sub(t1, { game: 'racing3d', track: 'dirt', lap: 90000, total: 200000, speed: 140 });
  ok('冷却按「榜」分开：换个赛道能立刻提交', cdOther.status === 200, String(cdOther.status));

  /* 单圈越小越靠前（与生存榜方向相反） */
  const t3 = await mk('racer3', 'd'.repeat(64), SALT);
  const r3 = await j(await sub(t3, { game: 'racing3d', track: 'oval', lap: 58000, total: 175000, speed: 232 }));
  const board = await j(await handle(rq('GET', '/api/score?game=racing3d&track=oval'), e));
  ok('赛车榜按单圈升序（58s 排在 61s 前面）', board.list[0].name === 'racer3' && board.list[1].name === 'racer1' && board.list[0].lap === 58000, JSON.stringify(board.list).slice(0, 200));
  ok('提交返回里的 list 也是升序', r3.list[0].name === 'racer3');
  ok('榜单按赛道分开：oval 榜不含 dirt 的成绩', board.list.every(x => x.lap !== 90000));

  /* 脏数据一律 400 */
  const dirty = [
    ['lap 太小（<3s）', { game: 'racing3d', track: 'oval', lap: 100, total: 190000, speed: 200 }],
    ['lap 超上限', { game: 'racing3d', track: 'oval', lap: 99999999, total: 190000, speed: 200 }],
    ['speed 离谱', { game: 'racing3d', track: 'oval', lap: 60000, total: 190000, speed: 9999 }],
    ['缺字段', { game: 'racing3d', track: 'oval', lap: 60000 }],
    ['track 带斜杠', { game: 'racing3d', track: 'a/b', lap: 60000, total: 190000, speed: 200 }],
  ];
  let all400 = true;
  for (let i = 0; i < dirty.length; i++) {
    const t = await mk('dirty' + i + 'x', 'e'.repeat(64), SALT);
    const r = await sub(t, dirty[i][1]);
    if (r.status !== 400) { all400 = false; console.log('    ⚠️ ' + dirty[i][0] + ' 没有被拦住：' + r.status); }
  }
  ok('赛车成绩脏数据全部 400（5 组）', all400);

  /* 生存榜口径没被改动（回归） */
  const t4 = await mk('survivor1', 'f'.repeat(64), SALT);
  const s1 = await j(await sub(t4, { game: 'vampire-survivors', time: 300, kills: 100, level: 5, wave: 3 }));
  ok('生存榜仍可提交且 rank 1', s1.ok === true && s1.rank === 1, JSON.stringify(s1).slice(0, 140));
  const t5 = await mk('survivor2', '1'.repeat(64), SALT);
  const s2 = await sub(t5, { game: 'vampire-survivors', time: 500, kills: 20, level: 7, wave: 4 });
  ok('生存榜第二个人也能上榜（没被限流误伤）', s2.status === 200, String(s2.status));
  const vsBoard = await j(await handle(rq('GET', '/api/score?game=vampire-survivors'), e));
  ok('生存榜仍是「活得久排前面」（降序）', vsBoard.list[0].name === 'survivor2' && vsBoard.list[1].name === 'survivor1', JSON.stringify(vsBoard.list).slice(0, 200));
  ok('生存榜不带 track（键名与旧版一致）', vsBoard.track === undefined && vsBoard.list[0].time === 500);
  const vsDup = await sub(t4, { game: 'vampire-survivors', time: 100, kills: 999, level: 9, wave: 9 });
  ok('个人最好只前进不后退（更差的一局被 429 或 better:false 挡住）', vsDup.status === 429 || (await j(vsDup)).better === false, String(vsDup.status));
}

/* 14c. 幽灵车：上传要登录、下载公开；名字只认会话（防冒充）、只留更好的圈速、30 秒冷却 */
{
  const e = { ...env, DSH_KV: memoryKV(), DSH_PEPPER: 'test-pepper-please-change' };
  /* 这一段请求也多，同样每条换一个 cf-connecting-ip，别让限流器把幽灵车用例淹了 */
  let ipN = 0;
  const rq = (method, path, opts = {}) => req(method, path, { ...opts, ip: '10.11.' + (Math.floor(ipN / 250)) + '.' + (ipN++ % 250) });
  const mk = async (name, ver) => (await j(await handle(rq('POST', '/api/register', { body: { name, verifier: ver, salt: SALT } }), e))).token;
  const up = (token, body) => handle(rq('POST', '/api/ghost', { token, body }), e);
  const get = (q, opts = {}) => handle(rq('GET', '/api/ghost?' + q, opts), e);
  const CD = '0,0,0,0;16,1,2,0.1;33,3,4,0.2';                    // 客户端采样串（t,x,z,yaw 的简化版）
  /* 冷却键的 TTL 是 60 秒，测试里等不起 30 秒，直接把它删掉当作"冷却已过" */
  const cdClear = (track, name) => {
    const k = Object.keys(e.DSH_KV._dump()).find(x => x === 'ghostcd:racing3d:' + track + ':' + name);
    return k ? e.DSH_KV.delete(k) : null;
  };

  const t1 = await mk('ghostrider', VER);
  const t2 = await mk('ghostmate', VER2);

  /* 上传要登录、下载不要 */
  const anon = await up('', { game: 'racing3d', track: 'oval', lap: 18345, data: CD });
  ok('未登录上传幽灵车 → 401（与 /api/score 同口径）', anon.status === 401, String(anon.status));
  const none = await j(await get('game=racing3d&track=oval&name=nobody'));
  ok('GET 不存在的名字 → 200 + ghost:null（不是 404）', none.ok === true && none.ghost === null, JSON.stringify(none));

  /* 正常上传 → 不带 Authorization 也能读回 */
  const r1 = await j(await up(t1, { game: 'racing3d', track: 'oval', lap: 18345, data: CD }));
  ok('上传幽灵车 → ok:true kept:true best=圈速', r1.ok === true && r1.kept === true && r1.best === 18345, JSON.stringify(r1));
  const g1 = await get('game=racing3d&track=oval&name=ghostrider');
  const b1 = await j(g1);
  ok('GET 幽灵车不用登录，读回 name/lap/data/at',
    g1.status === 200 && b1.ok === true && b1.ghost && b1.ghost.name === 'ghostrider' && b1.ghost.lap === 18345
      && b1.ghost.data === CD && typeof b1.ghost.at === 'number' && b1.ghost.at > 0, JSON.stringify(b1).slice(0, 160));
  const gkey = Object.keys(e.DSH_KV._dump()).find(k => k.startsWith('ghost:'));
  ok('KV 键是 ghost:<game>:<track>:<账号名>', gkey === 'ghost:racing3d:oval:ghostrider', String(gkey));

  /* 名字只能来自会话：body 里塞 name 不许往别人名下写 */
  await cdClear('oval', 'ghostrider');
  const spoof = await j(await up(t1, { game: 'racing3d', track: 'oval', lap: 17000, data: '9,9,9,9', name: 'victim' }));
  const victim = await j(await get('game=racing3d&track=oval&name=victim'));
  const self = await j(await get('game=racing3d&track=oval&name=ghostrider'));
  ok('body 里的 name 冒充无效：存进会话账号名，victim 名下查不到',
    spoof.kept === true && victim.ghost === null && self.ghost && self.ghost.lap === 17000 && self.ghost.data === '9,9,9,9',
    JSON.stringify({ spoof, victim }).slice(0, 160));

  /* 冷却：同一人同一赛道 30 秒；按人、按赛道分开 */
  const cd = await up(t1, { game: 'racing3d', track: 'oval', lap: 16000, data: CD });
  const cdb = await j(cd);
  ok('30 秒内重复上传 → 429 + err:cooldown + retryAfter',
    cd.status === 429 && cdb.ok === false && cdb.err === 'cooldown' && cdb.retryAfter > 0 && cdb.retryAfter <= 30, JSON.stringify(cdb));
  const cdTrack = await up(t1, { game: 'racing3d', track: 'dirt', lap: 22000, data: CD });
  ok('冷却按赛道分开：换个赛道能立刻传', cdTrack.status === 200, String(cdTrack.status));
  const cdUser = await up(t2, { game: 'racing3d', track: 'oval', lap: 21000, data: CD });
  ok('冷却按人分开：别人不受影响', cdUser.status === 200, String(cdUser.status));

  /* 更差的圈速不许覆盖自己的最佳（先越过 30 秒冷却） */
  await cdClear('oval', 'ghostrider');
  const worse = await j(await up(t1, { game: 'racing3d', track: 'oval', lap: 25000, data: '1,1,1,1' }));
  const still = await j(await get('game=racing3d&track=oval&name=ghostrider'));
  ok('更差的圈速不覆盖旧的（kept:false，KV 里还是 17000 那条）',
    worse.ok === true && worse.kept === false && worse.best === 17000 && still.ghost.lap === 17000 && still.ghost.data === '9,9,9,9',
    JSON.stringify({ worse, still }).slice(0, 160));

  /* 冷却到期：等不起真 30 秒，直接把冷却键的时间戳往前挪 31 秒（冷却长度存在值里，不靠 TTL） */
  await e.DSH_KV.put('ghostcd:racing3d:oval:ghostrider', JSON.stringify({ at: Date.now() - 31000 }), { expirationTtl: 60 });
  const afterCd = await j(await up(t1, { game: 'racing3d', track: 'oval', lap: 16000, data: CD }));
  ok('冷却过了 30 秒后可以再传（时间戳算，不靠 KV TTL）', afterCd.ok === true && afterCd.kept === true && afterCd.best === 16000, JSON.stringify(afterCd));

  /* 脏数据一律 400：校验在冷却闸之前，所以冷却期内照样测得动 */
  const t3 = await mk('ghostdata', 'd'.repeat(64));
  const dirty = [
    ['lap 太小', { game: 'racing3d', track: 'ring', lap: 999, data: CD }, 'bad_lap'],
    ['lap 超上限', { game: 'racing3d', track: 'ring', lap: 600001, data: CD }, 'bad_lap'],
    ['lap 不是整数', { game: 'racing3d', track: 'ring', lap: 18345.5, data: CD }, 'bad_lap'],
    ['缺 lap', { game: 'racing3d', track: 'ring', data: CD }, 'bad_lap'],
    ['data 24001 字符', { game: 'racing3d', track: 'ring', lap: 18345, data: '1,2,3;'.repeat(4000) + '1' }, 'bad_data'],
    ['data 空串', { game: 'racing3d', track: 'ring', lap: 18345, data: '' }, 'bad_data'],
    ['data 含非法字符', { game: 'racing3d', track: 'ring', lap: 18345, data: '<script>x=1</script>' }, 'bad_data'],
    ['data 不是字符串', { game: 'racing3d', track: 'ring', lap: 18345, data: 12345 }, 'bad_data'],
    ['缺 track', { game: 'racing3d', lap: 18345, data: CD }, 'bad_track'],
    ['track 带斜杠', { game: 'racing3d', track: '../etc', lap: 18345, data: CD }, 'bad_track'],
    ['游戏不在白名单', { game: 'hack', track: 'ring', lap: 18345, data: CD }, 'bad_game'],
    ['缺 game', { track: 'ring', lap: 18345, data: CD }, 'bad_game'],
  ];
  let all400 = true;
  for (const [label, body, code] of dirty) {
    const r = await up(t3, body);
    const rb = await j(r);
    if (r.status !== 400 || rb.err !== code) { all400 = false; console.log('    ⚠️ ' + label + ' → ' + r.status + ' ' + JSON.stringify(rb)); }
  }
  ok('幽灵车脏数据全部 400 且 err 指名字段（12 组）', all400);

  const edge = await up(t3, { game: 'racing3d', track: 'ring', lap: 18345, data: '1,2,3;'.repeat(4000) });
  ok('data 正好 24000 字符 → 收下（边界含）', edge.status === 200 && (await j(edge)).kept === true, String(edge.status));

  /* 实际赛车编码器生成 g1 + 车型头；只测旧数字串会漏掉整个真实客户端无法上传的回归。 */
  const raceData = 'g1|coupe|18345|0,21000,0,1571;100,20900,-200,1600;18345,21000,0,1571';
  const raceUp = await up(t3, { game: 'racing3d', track: 'g1-roundtrip', lap: 18345, data: raceData });
  const raceRead = await j(await get('game=racing3d&track=g1-roundtrip&name=ghostdata'));
  ok('真实赛车 g1 编码可上传并原样公开读回',
    raceUp.status === 200 && (await j(raceUp)).kept === true && raceRead.ghost?.data === raceData,
    String(raceUp.status));
  const altModel = await up(t3, { game: 'racing3d', track: 'g1-model', lap: 1000,
    data: 'g1|future_model-2|1000|8,-20000,1234,-3142;998,20000,-1234,3142' });
  ok('g1 接受合法车型 id 和非零首帧，不限制为已知车型', altModel.status === 200);
  const malformedG1 = [
    raceData.replace('g1|', 'g2|'),
    raceData.replace('coupe', '<script>'),
    raceData.replace('coupe', 'a'.repeat(33)),
    raceData.replace('|18345|', '|18000|'),
    raceData.replace('|18345|', '|18345x|'),
    'g1|coupe|18345|0,1,2,3',
    'g1|coupe|18345|-1,1,2,3;100,1,2,3',
    'g1|coupe|18345|100,1,2,3;100,2,3,4',
    'g1|coupe|18345|100,1,2,3;99,2,3,4',
    'g1|coupe|18345|0,1,2,3;18346,2,3,4',
    'g1|coupe|18345|0,1,2,3;100,2,3',
    'g1|coupe|18345|0,1,2,3;100,2,3,4,5',
    'g1|coupe|18345|0,1,2,3;100,2.5,3,4',
    'g1|coupe|18345|0,1,2,3;100,NaN,3,4',
    'g1|coupe|18345|0,1,2,3;100,9007199254740992,3,4',
    raceData + ';',
    raceData + '|extra',
  ];
  let badG1 = 0;
  for (const data of malformedG1) {
    const response = await up(t3, { game: 'racing3d', track: 'g1-invalid', lap: 18345, data });
    if (response.status === 400 && (await j(response)).err === 'bad_data') badG1++;
  }
  ok('g1 拒绝坏版本、车型、圈时、帧格式和非递增时间（' + malformedG1.length + ' 组）', badG1 === malformedG1.length);

  /* 用安全整数的前导零补齐长度，只考察传输上限，不卡在字段格式上。 */
  const sizeBase = 'g1|coupe|1000|0,0,0,0;1000,0,0,0';
  const sizeEdge = sizeBase.replace('1000,0,0,0', '1000,' + '0'.repeat(24000 - sizeBase.length + 1) + ',0,0');
  const g1Edge = await up(t3, { game: 'racing3d', track: 'g1-edge', lap: 1000, data: sizeEdge });
  const g1Over = await up(t3, { game: 'racing3d', track: 'g1-edge', lap: 1000, data: sizeEdge + '0' });
  ok('g1 数据恰好 24000 字符可上传，24001 字符拒绝',
    sizeEdge.length === 24000 && g1Edge.status === 200 && g1Over.status === 400 && (await j(g1Over)).err === 'bad_data');

  /* GET 的参数校验与大小写口径 */
  const gNoName = await get('game=racing3d&track=ring');
  ok('GET 缺 name → 400 bad_name', gNoName.status === 400 && (await j(gNoName)).err === 'bad_name', String(gNoName.status));
  const gNoTrack = await get('game=racing3d&name=ghostrider');
  ok('GET 缺 track → 400 bad_track', gNoTrack.status === 400 && (await j(gNoTrack)).err === 'bad_track');
  const gBadGame = await get('game=hack&track=ring&name=ghostrider');
  ok('GET 白名单外的游戏 → 400 bad_game', gBadGame.status === 400 && (await j(gBadGame)).err === 'bad_game');
  const gOther = await j(await get('game=racing3d&track=ring&name=ghostrider'));
  ok('GET 别的名字 → ghost:null（不是串了别人的幽灵车）', gOther.ok === true && gOther.ghost === null, JSON.stringify(gOther));
  const gSelf = await j(await get('game=racing3d&track=ring&name=GhostData'));
  ok('GET 账号名大小写不敏感，命中且 name 回原标题', gSelf.ghost && gSelf.ghost.lap === 18345 && gSelf.ghost.name === 'ghostdata', JSON.stringify(gSelf).slice(0, 140));

  /* 赛车只冷却 15 秒，KV 最短留存 60 秒。 */
  const scBody = { game: 'racing3d', track: 'ring', lap: 30000, total: 95000, speed: 200 };
  const s1 = await handle(rq('POST', '/api/score', { token: t3, body: scBody }), e);
  const s2 = await handle(rq('POST', '/api/score', { token: t3, body: scBody }), e);
  const scKey = Object.keys(e.DSH_KV._dump()).find(k => k.startsWith('scorecd:'));
  const realNow = Date.now;
  const fixed = realNow();
  try {
    Date.now = () => fixed;
    for (const [elapsed,status] of [[14999,429],[15000,200]]) {
      await e.DSH_KV.put(scKey, JSON.stringify({ at: fixed - elapsed }), { expirationTtl: 60 });
      const response = await handle(rq('POST','/api/score',{token:t3,body:scBody}),e);
      ok('赛车冷却 '+elapsed+' ms', response.status === status, response.status);
    }
  } finally { Date.now = realNow; }
  await e.DSH_KV.put(scKey, JSON.stringify({ at: Date.now() - 61000 }), { expirationTtl: 60 });
  const s3 = await handle(rq('POST', '/api/score', { token: t3, body: scBody }), e);
  ok('赛车立即重试 429，61 秒后放行',
    s1.status === 200 && s2.status === 429 && s3.status === 200, s1.status + '/' + s2.status + '/' + s3.status);
}

/* 15. 密钥不外泄：任何接口的响应体里都不应该出现 pepper / GH secret / 令牌原文 */
{
  const e = { ...env, DSH_KV: memoryKV(), DSH_PEPPER: 'PEPPER-CANARY-abc123', GH_CLIENT_SECRET: 'GHSECRET-CANARY-xyz789' };
  const t = (await j(await handle(req('POST', '/api/register', { body: { name: 'leaktest', verifier: VER, salt: SALT } }), e))).token;
  const probe = [
    await handle(req('GET', '/api/health'), e),
    await handle(req('GET', '/api/me', { token: t }), e),
    await handle(req('GET', '/api/saves?game=g', { token: t }), e),
    await handle(req('GET', '/api/gh/status', { token: t }), e),
    await handle(req('GET', '/api/save?game=g&slot=x', { token: t }), e),
    await handle(req('POST', '/api/login', { body: { name: 'leaktest', verifier: VER2 } }), e),
    await handle(req('GET', '/api/nope', { token: t }), e),
  ];
  const bodies = await Promise.all(probe.map(r => r.text()));
  const leaked = bodies.filter(b => /PEPPER-CANARY|GHSECRET-CANARY|ghs_fake/.test(b));
  ok('所有接口响应体里都不出现 pepper / GH secret', leaked.length === 0, JSON.stringify(leaked).slice(0, 200));
  ok('/api/health 只报 pepper 是 custom 还是 default，不回值', bodies[0].includes('"pepper":"custom"') && !bodies[0].includes('PEPPER-CANARY'));
}
/* 失败时把每条断言都打出来（成功的不刷屏），否则只看到"有失败"没法定位 */
const fails = results.filter(r => r.includes('⛔'));
if (fails.length) console.log(fails.join('\n'));
console.log(`\n${fail === 0 ? '✅ 全绿' : '⛔ 有失败'}：${pass} 通过 / ${fail} 失败\n`);
process.exit(fail === 0 ? 0 : 1);
