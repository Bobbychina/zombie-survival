import {
  KEK_PW, KEK_RC, PBKDF2_ITER, b64url, bytes, cacheRawKey, cachedKey, currentRawKey,
  decryptSave, fromHex, hashPassword, isEnvelope, kekRaw, keyFromWrap, newRecoveryCode,
  normCode, pbkdf2Hex, rcVerifierHex, safeEqual, toHex, unwrapWith, wrapWith,
} from './crypto.js';
import { K, activeSession, loadDB, saveDB, writeJSON } from './storage.js';
import { apiAvailable, beginOperation, configuredBase, serverMode } from './worker.js';
import { acceptCloudLogin } from './login.js';
import { emit } from './events.js';
import { siteText, staleAccount } from './messages.js';

// 旧游戏厅密钥解锁、口令变更和恢复码。
export function credentialMethods(Account) {
  return {
    /** 端到端加密的状态与解锁（UI 用）：锁着的时候只存本地、不上传 */
    cryptoInfo: function () {
      const rec = cachedKey();
      return { locked: !rec, name: rec ? rec.name : '', alg: 'AES-GCM-256 / PBKDF2-SHA256-' + PBKDF2_ITER };
    },
    /** 重新输入口令解锁（重新登录一次拿回 wrap，再解开 DEK；不新建本地壳）
     *  game 参数：顺手拿这个游戏的一份云端存档试着解一下，避免"假解锁"后把新存档写成解不开的密文。
     *  不传 game 就只做口令校验（以前这里硬编码 'zombie-survival'，别的游戏解锁时探的是别人的存档）。 */
    async unlock(password, game) {
      const operation = beginOperation();
      const user = Account.current();
      if (!user) return { ok: false, err: siteText('arcade.copy.71066094e9b9', '先登录') };
      const wrong = { ok: false, err: siteText('arcade.copy.bc2df22ba49f', '口令不对（解不开云端存档）') };
      if (!configuredBase()) {
        const local = Account._raw();
        if (local?.hash && !safeEqual(await hashPassword(password, local.salt, local.iter), local.hash)) return wrong;
        const key = await keyFromWrap(password, user.name, 'local');
        if (!operation.current()) return staleAccount();
        return cacheRawKey(key.raw, user.name, 'local', 1);
      }
      const saltResponse = await operation.request('/api/salt?name=' + encodeURIComponent(user.name));
      const salt = saltResponse.ok && saltResponse.data?.salt;
      if (!salt) return { ok: false, err: siteText('arcade.copy.e744c44f0fdd', '拿不到盐，无法解锁') };
      const verifier = await pbkdf2Hex(String(password || ''), salt, PBKDF2_ITER);
      const login = await operation.request('/api/login', { method: 'POST', body: { name: user.name, verifier } });
      if (!login.ok) return login;
      if (login.data?.uid !== user.uid || !login.data.token || !(login.data.exp > Date.now())) return staleAccount();
      const key = await keyFromWrap(String(password || ''), user.name, salt, login.data.wrap);
      if (!key) return wrong;
      // Verify the candidate before replacing an existing cached key.
      if (game) {
        const query = '?game=' + encodeURIComponent(game);
        const probe = await operation.request('/api/saves' + query, { token: login.data.token });
        if (probe.ok && probe.data?.slots?.length) {
          const slot = encodeURIComponent(probe.data.slots[0].slot);
          const item = await operation.request('/api/save' + query + '&slot=' + slot, { token: login.data.token });
          const data = item.data?.data;
          if (item.ok && isEnvelope(data) && await decryptSave(data, key.raw) === null) return wrong;
        }
      }
      if (!operation.current()) return staleAccount();
      const saved = Account._setSession(user.uid, { token: login.data.token, exp: login.data.exp },
        { raw: key.raw, name: user.name, salt });
      if (saved.ok) emit();
      return saved;
    },
    changePassword: async function (oldPass, newPass) {
      const operation = beginOperation();
      const u = Account._raw();
      if (!u) return { ok: false, err: siteText("arcade.copy.71066094e9b9","先登录") };
      if (String(newPass || '').length < 6) return { ok: false, err: siteText("arcade.copy.4e1f11e21737","新密码至少 6 位") };
      if (u.hash) {
        var h = await hashPassword(String(oldPass || ''), u.salt, u.iter || PBKDF2_ITER);
        if (!safeEqual(h, u.hash)) return { ok: false, err: siteText("arcade.copy.182107f2a7cd","原密码不对") };
      }
      if (!operation.current()) return staleAccount();
      /* 根因修复：云账号在**没有服务端会话**时原来只改本地壳 —— 云端还是旧口令，
         下次登录必然"口令不对"，号就废了（只能靠恢复码）。现在直接拦住并说清楚怎么做。 */
      if (u.server && !(serverMode() && configuredBase())) {
        return { ok: false, err: siteText("arcade.copy.6e444048294d","云账号改密码要连着云后端（现在连不上）：先退出再重新登录一次，或等网络恢复后再改") };
      }
      /* 云账号：只把 DEK 用新口令重包一次就完事，云端那些密文一个字节都不用动 */
      let shellSaltHex = null;
      if (u.server && serverMode() && configuredBase()) {
        var raw = currentRawKey();
        if (!raw) return { ok: false, err: siteText("arcade.copy.9acb49440196","先解锁（重新输入一次当前口令）再改密码") };
        var salt = toHex(bytes(16));
        var verifier = await pbkdf2Hex(String(newPass), salt, PBKDF2_ITER);
        var wrapPw = await wrapWith(await kekRaw(String(newPass), KEK_PW, u.name, salt), raw);
        var r = await operation.request('/api/password', { method: 'POST', body: { verifier: verifier, salt: salt, wrap: { pw: wrapPw } } });
        if (!r.ok || !r.data?.ok) return { ok: false, err: r.err || siteText('cloud.copy.11252da5caa9', '修改失败') };
        shellSaltHex = salt;
      }
      const encoded = shellSaltHex ? b64url(fromHex(shellSaltHex)) : b64url(bytes(16));
      const hash = await hashPassword(String(newPass), encoded, PBKDF2_ITER);
      const db = loadDB();
      const latest = db.users[u.uid];
      if (!operation.current() || !latest || latest.hash !== u.hash || latest.salt !== u.salt) return staleAccount();
      Object.assign(latest, { salt: encoded, hash, iter: PBKDF2_ITER });
      const saved = saveDB(db);
      if (!saved.ok) return saved;
      if (shellSaltHex) {
        const cached = cacheRawKey(raw, u.name, shellSaltHex);
        if (!cached.ok) return cached;
      }
      emit();
      return { ok: true };
    },
    /** 补设/更新恢复码：把当前 DEK 再用恢复码包一份传给服务端（老账号也能补） */
    setRecovery: async function () {
      const operation = beginOperation();
      var u = Account.current();
      if (!u) return { ok: false, err: siteText("arcade.copy.71066094e9b9","先登录") };
      if (!serverMode() || !configuredBase()) return { ok: false, err: siteText("arcade.copy.aa9218ad9e07","只有云账号能设恢复码") };
      var raw = currentRawKey();
      if (!raw) return { ok: false, err: siteText("arcade.copy.095fc18cafc5","先解锁（重新输入一次口令）再设恢复码") };
      var code = newRecoveryCode();
      var rcSalt = toHex(bytes(16));
      var wrapRc = await wrapWith(await kekRaw(normCode(code), KEK_RC, u.name, rcSalt), raw);
      var body = { rcSalt: rcSalt, rcVerifier: await rcVerifierHex(code, u.name), wrap: { rc: wrapRc } };
      var r = await operation.request('/api/wrap', { method: 'POST', body: body });
      if (!r.ok || !r.data?.ok) return { ok: false, err: r.err || siteText('cloud.copy.11252da5caa9', '修改失败') };
      if (!operation.current()) return staleAccount();
      writeJSON(K.session, { ...activeSession(), hasRecovery: true });
      emit();
      return { ok: true, code: code };
    },
    /** 忘记口令：用恢复码解开 DEK → 设新口令 → 重包 DEK（云端密文不动，存档不丢） */
    recover: async function (opts) {
      const operation = beginOperation();
      opts = opts || {};
      var name = String(opts.name || '').trim();
      var code = String(opts.code || '');
      var pass = String(opts.password || '');
      if (name.length < 2) return { ok: false, err: siteText("arcade.copy.e9fbe7b3365f","用户名至少 2 个字符") };
      if (normCode(code).length < 32) return { ok: false, err: siteText("arcade.copy.2615c3746a44","恢复码看起来不完整（应该是 8 组 4 位）") };
      if (pass.length < 6) return { ok: false, err: siteText("arcade.copy.4e1f11e21737","新密码至少 6 位") };
      if (!configuredBase() || !(await apiAvailable())) return { ok: false, err: siteText("arcade.copy.974bb08045ac","连不上云后端，恢复码只在云账号上有效") };
      var rcVerifier = await rcVerifierHex(code, name);
      var begin = await operation.request('/api/recover/begin', { method: 'POST', body: { name: name, rcVerifier: rcVerifier } });
      if (!begin.ok) return { ok: false, err: begin.err };
      var dek = await unwrapWith(await kekRaw(normCode(code), KEK_RC, name, begin.data.rcSalt), begin.data.wrap && begin.data.wrap.rc);
      if (!dek) return { ok: false, err: siteText("arcade.copy.15161c2d01cb","恢复码不对（解不开存档密钥）") };
      var salt = toHex(bytes(16));
      var verifier = await pbkdf2Hex(pass, salt, PBKDF2_ITER);
      var wrapPw = await wrapWith(await kekRaw(pass, KEK_PW, name, salt), dek);
      var commit = await operation.request('/api/recover/commit', { method: 'POST', body: { name: name, rcVerifier: rcVerifier, verifier: verifier, salt: salt, wrap: { pw: wrapPw } } });
      if (!commit.ok) return { ok: false, err: commit.err };
      return acceptCloudLogin(Account, operation, name, pass, commit.data, salt, dek, true);
    },
  };
}
