import { K, activeSession, forgetGitHub, loadDB, nowISO, publicUser, readJSON, readSess, sameSession, saveDB, writeJSON, writeSess } from './storage.js';
import { api, beginOperation, cfg, confirmedPost, serverMode } from './worker.js';
import { emit } from './events.js';
import { gh } from './drives.js';
import { ghTokenExtra, ghTokenWithFallback, githubDeviceFlow, probeGitHubChannel } from './github-auth.js';
import { localFailure, siteText, staleAccount } from './messages.js';

// 第三方身份的本机或服务端绑定，保留原有入口。
export function providerMethods(Account) {
  return {
    /** GitHub 绑定状态（云模式下来自服务端；本地模式来自本机记录） */
    ghStatus: async function () {
      if (serverMode()) {
        var r = await api('/api/gh/status');
        if (r.ok) return r.data;
      }
      var u = Account.current();
      var g = u && u.providers && u.providers.github;
      return { bound: !!g, login: g ? g.login : '', avatar: g ? g.avatar : '', serverSide: false };
    },
    config: cfg,
    providerInfo: function () { return Account.current() ? Account.current().providers : {}; },
    /** extra 里可以带 refresh/exp（本地模式才需要；云模式下 token 不进前端，见 _bindServerGithub） */
    bindGitHubToken: async function (token, extra) {
      const operation = beginOperation();
      token = String(token || '').trim();
      if (!/^(gh[pousr]_|github_pat_)/.test(token)) return { ok: false, err: siteText("arcade.copy.81f8ced5e776","这不像 GitHub 令牌（应以 ghp_ / github_pat_ 开头）") };
      /* 云模式：令牌只发给自己的 Worker，由服务端保存（前端不留 token，gist 授权太宽，不能落地） */
      if (serverMode()) {
        var sr = await operation.request('/api/gh/token', { method: 'POST', body: { token: token } });
        if (!sr.ok) return { ok: false, err: siteText("arcade.copy.5e83241d4963","服务端校验令牌失败：") + sr.err };
        return Account._bindServerGithub(sr.data);
      }
      var me = await gh('GET', '/user', token);
      if (!operation.current()) return staleAccount();
      if (!me.ok) return { ok: false, err: siteText("arcade.copy.02fb7e95da3d","令牌无效或缺少权限：") + me.err };
      return Account._bind('github', Object.assign({
        token: token, login: me.data.login, name: me.data.name || me.data.login,
        avatar: me.data.avatar_url, boundAt: nowISO(),
      }, extra || {}));
    },
    /** 服务端绑定成功后只记"身份"，不记令牌 */
    _bindServerGithub: function (d) {
      return Account._bind('github', {
        login: d.login, name: d.login, avatar: d.avatar || '', gistId: d.gistId || '',
        serverSide: true, boundAt: nowISO(),
      });
    },
    /** GitHub OAuth（PKCE）：需要 auth-config.js 里填 clientId；设备码流程见 bindGitHubDevice */
    bindGitHubOAuth: async function () {
      const operation = beginOperation();
      var c = cfg().github;
      if (!c.clientId) return { ok: false, err: siteText("arcade.copy.6ef462914b84","还没配 GitHub client_id（见 /games/auth-config.js）") };
      var pk = await Account._pkce();
      // state 带上 provider 前缀：回调页只拿到 state 与 code，靠前缀才知道是谁的授权
      pk.state = 'github:' + pk.state;
      var url = 'https://github.com/login/oauth/authorize?' + new URLSearchParams({
        client_id: c.clientId, redirect_uri: cfg().redirect, scope: c.scope,
        state: pk.state, code_challenge: pk.challenge, code_challenge_method: 'S256',
      });
      var code = await Account._popup(url, 'github', pk.state);
      if (!operation.current()) return staleAccount();
      if (!code) return { ok: false, err: siteText("arcade.copy.ffe05baa8f79","授权被取消") };
      /* 云模式：把 code 交给服务端去换 token（带 PKCE verifier），令牌永远不进这个页面 */
      if (serverMode()) {
        var sr = await operation.request('/api/gh/bind', {
          method: 'POST',
          body: { code: code, client_id: c.clientId, redirect_uri: cfg().redirect, verifier: pk.verifier },
        });
        if (!sr.ok) return { ok: false, err: siteText("arcade.copy.a150271da989","服务端换 token 失败：") + sr.err, tried: ['server-side: ' + sr.err] };
        return Account._bindServerGithub(sr.data);
      }
      /* 本机模式（没配云后端）：只能在前端换 token —— 存 sessionStorage 而不是 localStorage，
         并且明确提示这条路的风险（gist 是全量授权） */
      var ex = await ghTokenWithFallback({ client_id: c.clientId, code: code, code_verifier: pk.verifier, redirect_uri: cfg().redirect });
      if (!ex.data || !ex.data.access_token) {
        return {
          ok: false,
          err: siteText("arcade.copy.b56b0b3ff922","换 token 失败：") + (ex.data ? (ex.data.error_description || ex.data.error || siteText("account.unknown","未知")) : siteText("arcade.copy.be3712121be3","浏览器读不到 GitHub 的响应")) +
            siteText("arcade.copy.c82c6517dd3f","（尝试记录：") + ex.tried.join(' ｜ ') + '）',
          tried: ex.tried,
        };
      }
      if (!operation.current()) return staleAccount();
      return Account.bindGitHubToken(ex.data.access_token, ghTokenExtra(ex.data));
    },
    /** 通道诊断：用户点一下就出结论（纯 GET/POST 空跑，用假 code，不会产生任何令牌） */
    diagnoseGitHub: probeGitHubChannel,
    /** GitHub 设备码流程：只需 client_id（OAuth App 里要勾选 Enable Device Flow）
     *  云模式：整条流程在 Worker 里跑，前端只拿到 9 位码；本机模式：先 form 再 json 直连。 */
    bindGitHubDevice: async function (onCode) {
      return githubDeviceFlow(Account, onCode, function (t, ex) { return Account.bindGitHubToken(t, ex); });
    },
    /** M23：设备码**登录**（没登录过也能用：拿到令牌直接建号/进号；已登录则等同绑定） */
    signInGitHubDevice: async function (onCode) {
      return githubDeviceFlow(Account, onCode, function (t, ex) { return Account.signInGitHub(t, ex); });
    },
    /** 微软账号：授权码 + PKCE（SPA 平台注册，无需 client secret） */
    bindMicrosoft: async function () {
      const operation = beginOperation();
      var c = cfg().microsoft;
      if (!c.clientId) return { ok: false, err: siteText("arcade.copy.4cc3e55b9f75","还没配 Microsoft client_id（见 /games/auth-config.js）") };
      var pk = await Account._pkce();
      pk.state = 'microsoft:' + pk.state;
      var url = 'https://login.microsoftonline.com/' + c.tenant + '/oauth2/v2.0/authorize?' + new URLSearchParams({
        client_id: c.clientId, response_type: 'code', redirect_uri: cfg().redirect, response_mode: 'query',
        scope: c.scope, state: pk.state, code_challenge: pk.challenge, code_challenge_method: 'S256', prompt: 'select_account',
      });
      var code = await Account._popup(url, 'microsoft', pk.state);
      if (!operation.current()) return staleAccount();
      if (!code) return { ok: false, err: siteText("arcade.copy.ffe05baa8f79","授权被取消") };
      var tok = await Account._msToken({ grant_type: 'authorization_code', code: code, code_verifier: pk.verifier });
      if (!operation.current()) return staleAccount();
      if (!tok.access_token) return { ok: false, err: siteText("arcade.copy.b56b0b3ff922","换 token 失败：") + (tok.error_description || tok.error || siteText("account.unknown","未知")) };
      var me = await fetch('https://graph.microsoft.com/v1.0/me', { headers: { Authorization: 'Bearer ' + tok.access_token } })
        .then(function (r) { return r.json(); }).catch(function () { return {}; });
      if (!operation.current()) return staleAccount();
      return Account._bind('microsoft', {
        access: tok.access_token, refresh: tok.refresh_token || '', exp: Date.now() + (tok.expires_in || 3600) * 1000 - 60000,
        oid: me.id || '', name: me.displayName || me.userPrincipalName || siteText("arcade.copy.0648c0d9accd","微软用户"), email: me.mail || me.userPrincipalName || '', boundAt: nowISO(),
      });
    },
    async unbind(provider) {
      const session = activeSession();
      const uid = session?.uid;
      const binding = uid && loadDB().users[uid]?.providers?.[provider];
      if (!binding || !['github', 'microsoft'].includes(provider)) {
        return { ok: false, err: siteText('arcade.copy.3520c3a43c88', '没绑定这个') };
      }
      const server = provider === 'github' && binding.serverSide;
      function unchanged(db = loadDB()) {
        return sameSession(session) && JSON.stringify(db.users[uid]?.providers?.[provider]) === JSON.stringify(binding);
      }
      let note = '';
      if (server) {
        if (!session.token) return staleAccount();
        const result = await confirmedPost('/api/gh/unbind', { client_id: cfg().github.clientId }, unchanged);
        if (!result.ok) return result;
        note = result.data.revoked
          ? siteText('arcade.copy.cebdd89d2be4', '已同时撤销 GitHub 授权')
          : siteText('arcade.copy.53d85b3b12c5', '服务端记录已删除');
      } else if (provider === 'github') {
        note = siteText('arcade.copy.08f6ffb6a652', '本机令牌已清除（可去 GitHub 设置里再撤销那次授权）');
      }
      const db = loadDB();
      if (!unchanged(db)) return localFailure(staleAccount().err, server);
      delete db.users[uid].providers[provider];
      const saved = saveDB(db);
      if (!saved.ok) return localFailure(saved.err, server);
      if (provider === 'github') forgetGitHub(uid);
      emit();
      return { ok: true, note };
    },
    signInGitHub: async function (token, extra) {
      const operation = beginOperation();
      token = String(token || '').trim();
      if (!/^(gh[pousr]_|github_pat_)/.test(token)) return { ok: false, err: siteText("arcade.copy.81f8ced5e776","这不像 GitHub 令牌（应以 ghp_ / github_pat_ 开头）") };
      if (serverMode()) {
        /* 云后端模式下账号由服务端持有，这里只做"已登录时的绑定"，避免两套身份打架 */
        if (!Account.currentUid()) return { ok: false, err: siteText("arcade.copy.0e6dfdd81052","云后端模式下请先用账号密码登录，再绑定 GitHub") };
        return Account.bindGitHubToken(token, extra);
      }
      var me = await gh('GET', '/user', token);
      if (!operation.current()) return staleAccount();
      if (!me.ok) return { ok: false, err: siteText("arcade.copy.02fb7e95da3d","令牌无效或缺少权限：") + me.err };
      var login = String(me.data.login || '').trim();
      if (!login) return { ok: false, err: siteText("arcade.copy.c198023fb76f","GitHub 没返回用户名") };
      var db = loadDB(), found = null, lower = login.toLowerCase();
      /* 已经有同 login 的记录（例如老账号绑过 GitHub）→ 复用，进度与存档槽都跟着走 */
      Object.keys(db.users).forEach(function (k) {
        var u = db.users[k], g = u.providers && u.providers.github;
        if (g && String(g.login || '').toLowerCase() === lower) found = found || u;
      });
      if (!found) {
        var uid = 'gh-' + lower;
        found = db.users[uid] || { uid: uid, name: login, email: '', createdAt: nowISO(), providers: {}, games: {} };
        found.name = found.name || login;
        db.users[uid] = found;
        var w = saveDB(db);
        if (!w.ok) return { ok: false, err: w.err };
      }
      const saved = Account._setSession(found.uid);
      if (!saved.ok) return saved;
      /* 令牌记在 localStorage：不然每次开标签页都要重做一遍设备码（"更方便"就无从谈起）。
         公用电脑上玩完点「解绑」即可清掉。 */
      writeJSON(K.ghtokKeep, { uid: found.uid, login: login, token: token, at: nowISO() });
      var r = Account._bind('github', {
        token: token, login: login, name: me.data.name || login, avatar: me.data.avatar_url, boundAt: nowISO(),
      }, extra);
      if (!r.ok) return r;
      return { ok: true, uid: found.uid, user: Account.current(), created: !found.createdAt || false, provider: 'github', info: r.info };
    },
    /** 已经记住过令牌（上次登录留着的那份）：一键回来，不用再走设备码 */
    rememberedGitHub: function () {
      var r = readJSON(K.ghtokKeep, null);
      return r && r.token ? { login: r.login || '', at: r.at || '' } : null;
    },
    ghToken: function () { var r = readJSON(K.ghtokKeep, null); return r && r.token ? r.token : null; },
    /** 用记住的令牌直接登录（令牌失效会返回 ok:false，UI 再引导去设备码/粘贴） */
    signInGitHubRemembered: async function () {
      var r = readJSON(K.ghtokKeep, null);
      if (!r || !r.token) return { ok: false, err: siteText("arcade.copy.b49d7229a0e3","这台设备还没记住令牌") };
      return Account.signInGitHub(r.token);
    },
    _bind: function (provider, data) {
      var db = loadDB(), u = db.users[Account.currentUid()];
      if (!u) return { ok: false, err: siteText("arcade.copy.71066094e9b9","先登录") };
      u.providers = u.providers || {};
      /* 本机模式的 GitHub 令牌一律不写进账号记录（那是 localStorage）：挪到 sessionStorage */
      if (provider === 'github' && data && data.token) {
        var bag = readSess(K.ghtok, {});
        bag[u.uid] = data.token;
        writeSess(K.ghtok, bag);
        data = Object.assign({}, data);
        delete data.token;
      }
      u.providers[provider] = data;
      var w = saveDB(db);
      if (!w.ok) return { ok: false, err: w.err };
      emit({ type: 'bind', provider: provider });
      return { ok: true, provider: provider, info: publicUser(u).providers[provider] };
    },
  };
}
