import {
  KEK_PW, KEK_RC, PBKDF2_ITER, b64url, bytes, fromB64url, fromHex, hashPassword,
  kekRaw, keyFromWrap, newRecoveryCode, normCode, pbkdf2Hex, rcVerifierHex,
  safeEqual, toHex, wrapWith,
} from './crypto.js';
import { apiAvailable, beginOperation, cfg, configuredBase } from './worker.js';
import { emit } from './events.js';
import { byName, loadDB, nowISO, publicUser, saveDB } from './storage.js';
import { siteText, staleAccount } from './messages.js';

// 兼容云账号和仅存于本机的旧账号。
function uid() {
  var b = crypto.getRandomValues(new Uint8Array(9));
  return 'u' + Array.prototype.map.call(b, function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
}

// Registration, login and recovery all return the same Worker identity.
// Only persist a new local profile after the asynchronous derivation finishes.
export async function acceptCloudLogin(Account, operation, name, pass, data, saltHex, raw, renew = false) {
  if (!data?.uid || !data.token || data.name?.toLowerCase() !== name.toLowerCase() ||
      !Number.isFinite(data.exp) || data.exp <= Date.now()) return staleAccount();
  const salt = b64url(fromHex(saltHex));
  const hash = await hashPassword(pass, salt, PBKDF2_ITER);
  if (!operation.current()) return staleAccount();
  const db = loadDB();
  const other = byName(db, name);
  if (other && other.uid !== data.uid) return staleAccount();
  let user = db.users[data.uid];
  if (user && (user.name.toLowerCase() !== name.toLowerCase() || !user.server)) return staleAccount();
  if (!user) {
    user = { uid: data.uid, name: data.name, email: data.email || '',
      createdAt: data.createdAt || nowISO(), providers: {}, games: {}, server: true };
    db.users[user.uid] = user;
  }
  if (renew || user.salt !== salt || user.hash !== hash || user.iter !== PBKDF2_ITER) {
    Object.assign(user, { salt, hash, iter: PBKDF2_ITER });
    const saved = saveDB(db);
    if (!saved.ok) return saved;
  }
  const session = Account._setSession(user.uid,
    { token: data.token, exp: data.exp, hasRecovery: Boolean(data.hasRecovery) },
    { raw, name, salt: saltHex });
  if (!session.ok) return session;
  emit();
  return { ok: true, uid: user.uid, user: publicUser(user), server: true };
}

export function loginMethods(Account) {
  return {
    register: async function (opts) {
      const operation = beginOperation();
      var name = String((opts && opts.name) || '').trim();
      var pass = String((opts && opts.password) || '');
      if (name.length < 2) return { ok: false, err: siteText("arcade.copy.e9fbe7b3365f","用户名至少 2 个字符") };
      if (name.length > 24) return { ok: false, err: siteText("arcade.copy.f418b612de7f","用户名最长 24 个字符") };
      if (pass.length < 6) return { ok: false, err: siteText("arcade.copy.ac31ae58b658","密码至少 6 位") };
      var db = loadDB();
      const clash = byName(db, name);
      if (clash) return { ok: false, err: siteText("arcade.copy.68440e750e4d","这个名字已经被注册了（换一个，或直接登录）") };
      var salt = toHex(bytes(16));

      /* ① 云后端优先：口令派生在本机做，只有 verifier 上传（服务端再叠一层 pepper 哈希） */
      if (await apiAvailable()) {
        var verifier = await pbkdf2Hex(pass, salt, PBKDF2_ITER);
        /* 存档密钥改成随机 DEK：口令和恢复码各包一份，服务端只存包好的密文 */
        var dek = bytes(32);
        var rcCode = newRecoveryCode();
        var rcSalt = toHex(bytes(16));
        var rcVerifier = await rcVerifierHex(rcCode, name);
        var wrap = {
          pw: await wrapWith(await kekRaw(pass, KEK_PW, name, salt), dek),
          rc: await wrapWith(await kekRaw(normCode(rcCode), KEK_RC, name, rcSalt), dek),
        };
        var r = await operation.request('/api/register', { method: 'POST', body: { name: name, email: String((opts && opts.email) || ''), verifier: verifier, salt: salt, rcSalt: rcSalt, rcVerifier: rcVerifier, wrap: wrap } });
        if (!r.ok) return { ok: false, err: r.err };
        const result = await acceptCloudLogin(Account, operation, name, pass, r.data, salt, dek);
        return result.ok ? { ...result, recoveryCode: rcCode } : result;
      }

      /* ② 云后端连不上：只能建本机账号 —— 但必须**如实告诉调用方**，
            以前这里静默降级（界面照旧说"注册成功"），用户以为有云账号，实际没有恢复码、
            上不了全站榜、换设备也搬不走存档。 */
      var saltB64 = b64url(bytes(16));
      var hash = await hashPassword(pass, saltB64, PBKDF2_ITER);
      var u = { uid: uid(), name: name, email: String((opts && opts.email) || ''), salt: saltB64, hash: hash,
        iter: PBKDF2_ITER, createdAt: nowISO(), providers: {}, games: {} };
      if (!operation.current()) return staleAccount();
      db = loadDB();
      if (byName(db, name)) return staleAccount();
      db.users[u.uid] = u;
      var w2 = saveDB(db);
      if (!w2.ok) return { ok: false, err: w2.err };
      const session = Account._setSession(u.uid);
      if (!session.ok) return session;
      emit();
      var wantedCloud = !!(configuredBase() || cfg().relay);
      return { ok: true, uid: u.uid, user: publicUser(u), server: false,
        degraded: wantedCloud, reason: wantedCloud ? 'cloud_unreachable' : 'no_cloud_configured' };
    },
    login: async function (opts) {
      const operation = beginOperation();
      var name = String((opts && opts.name) || '').trim();
      var pass = String((opts && opts.password) || '');
      var db = loadDB();
      const u = byName(db, name);
      var isServerAccount = !!(u && u.server);

      /* ① 云账号：先问服务端要盐 → 本机派生 verifier → 登录 */
      if (configuredBase() && (isServerAccount || !u) && await apiAvailable()) {
        var sr = await operation.request('/api/salt?name=' + encodeURIComponent(name));
        var saltHex = sr.ok && sr.data && sr.data.salt ? sr.data.salt : null;
        if (!saltHex && u && u.salt) saltHex = toHex(fromB64url(u.salt));
        if (saltHex) {
          var verifier = await pbkdf2Hex(pass, saltHex, PBKDF2_ITER);
          var r = await operation.request('/api/login', { method: 'POST', body: { name: name, verifier: verifier } });
          if (!r.ok) {
            if (!r.offline) return { ok: false, err: r.err };
          } else {
            const key = await keyFromWrap(pass, name, saltHex, r.data?.wrap);
            if (!key) return { ok: false, err: siteText('arcade.copy.bc2df22ba49f', '口令不对（解不开云端存档）') };
            const result = await acceptCloudLogin(Account, operation, name, pass, r.data, saltHex, key.raw);
            return result.ok ? { ...result, needsRecoverySetup: !r.data.wrap?.rc, legacyKey: key.legacy } : result;
          }
        }
      }

      /* ② 本机账号（或断网时用本地口令兜底）。
         注意：云账号走到这里说明**服务端这次没通**（离线/被墙/后端挂了），只能本机放行 ——
         界面必须把"这次是离线登录、不会同步"说出来，不能让用户以为一切照常。 */
      if (!u) return { ok: false, err: siteText("arcade.copy.10ce8510c524","没有这个账号（先注册）") };
      if (!u.hash) return { ok: false, err: siteText("arcade.copy.ade7f64b5ee7","这个账号是用第三方登录建的，请用「") + Object.keys(u.providers || {}).join('/') + siteText("arcade.copy.0a60a0ccbd38","」登录") };
      var h = await hashPassword(pass, u.salt, u.iter || PBKDF2_ITER);
      if (!safeEqual(h, u.hash)) return { ok: false, err: siteText("arcade.copy.16a4b2f15a29","密码不对") };
      if (!operation.current() || loadDB().users[u.uid]?.hash !== u.hash) return staleAccount();
      const session = Account._setSession(u.uid);
      if (!session.ok) return session;
      emit();
      var offlineFallback = !!(u.server && configuredBase());
      return { ok: true, uid: u.uid, user: publicUser(u), server: false,
        degraded: offlineFallback, reason: offlineFallback ? 'cloud_unreachable' : 'local_account' };
    },
  };
}
