import { K, loadDB, readJSON, readSess, removeKey, saveDB, writeJSON } from './storage.js';
import { b64url, bytes, enc } from './crypto.js';
import { cfg } from './worker.js';

// 授权回调、PKCE 和第三方存储访问。
export function oauthMethods(Account) {
  return {
    _pkce: async function () {
      var verifier = b64url(bytes(48));
      var challenge = b64url(await crypto.subtle.digest('SHA-256', enc(verifier)));
      return { verifier: verifier, challenge: challenge, state: b64url(bytes(16)) };
    },
    /** 开弹窗 → 回调页把 code postMessage 回来；关掉弹窗也算取消 */
    _popup: function (url, provider, state) {
      return new Promise(function (resolve) {
        var w = 640, h = 720;
        var left = Math.max(0, (screen.width - w) / 2), top = Math.max(0, (screen.height - h) / 2);
        const popup = window.open(url, 'dsh-oauth', 'width=' + w + ',height=' + h + ',left=' + left + ',top=' + top);
        if (!popup) { resolve(null); return; }
        writeJSON(K.oauth, { provider: provider, state: state, at: Date.now() });
        var done = false;
        function finish(code) {
          if (done) return; done = true;
          removeKey(K.oauth);
          removeEventListener('message', onMsg);
          clearInterval(timer);
          try { if (popup && !popup.closed) popup.close(); } catch (e) { /* ignore */ }
          resolve(code);
        }
        function onMsg(e) {
          var d = e.data || {};
          if (d.type !== 'dsh-oauth' || d.provider !== provider) return;
          if (d.state !== state) { finish(null); return; }        // state 不匹配 = 可能被塞了别人的 code
          finish(d.code || null);
        }
        addEventListener('message', onMsg);
        var timer = setInterval(function () { if (popup && popup.closed) finish(null); }, 700);
        setTimeout(function () { finish(null); }, 5 * 60 * 1000);
      });
    },
    _msToken: async function (params) {
      var c = cfg().microsoft;
      return fetch('https://login.microsoftonline.com/' + c.tenant + '/oauth2/v2.0/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(Object.assign({ client_id: c.clientId, redirect_uri: cfg().redirect, scope: c.scope }, params)).toString(),
      }).then(function (r) { return r.json(); }).catch(function (e) { return { error: 'cors', error_description: String(e.message) }; });
    },
    /** 拿一个还能用的云访问令牌（微软与 GitHub 的会顺手刷新） */
    _cloudToken: async function (provider) {
      var db = loadDB(), u = db.users[Account.currentUid()];
      var p = u && u.providers && u.providers[provider];
      if (!p) return null;
      if (provider === 'github') {
        /* 本机模式的令牌在 sessionStorage；云模式的令牌在服务端，前端根本拿不到。
           M23：GitHub 即账号，令牌另记一份在 localStorage（K.ghtokKeep），关标签页不用重登。 */
        var bag = readSess(K.ghtok, {});
        var gtok = bag[u.uid];
        if (gtok) return gtok;
        var keep = readJSON(K.ghtokKeep, null);
        if (keep && keep.token && (!keep.uid || keep.uid === u.uid)) return keep.token;
        return null;
      }
      if (Date.now() < (p.exp || 0)) return p.access;
      if (!p.refresh) return null;
      var t = await Account._msToken({ grant_type: 'refresh_token', refresh_token: p.refresh });
      if (!t.access_token || Account.currentUid() !== u.uid) return null;
      // Another tab may have written the local profile during the token refresh.
      db = loadDB();
      var fresh = db.users[u.uid] && db.users[u.uid].providers[provider];
      if (!fresh || fresh.oid !== p.oid || fresh.refresh !== p.refresh) return null;
      p = fresh;
      p.access = t.access_token; p.refresh = t.refresh_token || p.refresh;
      p.exp = Date.now() + (t.expires_in || 3600) * 1000 - 60000;
      saveDB(db);
      return p.access;
    },
  };
}
