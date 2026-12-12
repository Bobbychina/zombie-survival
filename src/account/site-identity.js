import { emit } from './events.js';
import { activeSession, loadDB, sameSession, saveDB } from './storage.js';
import { siteText, staleAccount } from './messages.js';

// 将站点授权身份与旧游戏厅账号关联。
export function siteIdentityMethods(Account) {
  function grantId() {
    const status = Account.siteAuthStatus();
    return status.signedIn ? String(status.user?.sub || status.user?.id || '') : '';
  }

  return {
    siteMe: async function () {
      try {
        if (window.SiteAuth) {
          var u = await window.SiteAuth.refreshProfile().catch(function () { return null; });
          if (u && u.sub) return { id: u.sub, username: u.username, email: u.email, via: 'oauth' };
        }
        var r = await fetch('/api/auth/identity/me', { credentials: 'same-origin', cache: 'no-store' });
        return r.ok ? (await r.json()) : null;
      } catch (e) { return null; }
    },
    /** 站点授权登录态（供游戏 UI 判断该显示"授权登录"还是"已登录"） */
    siteAuthStatus: function () {
      try {
        if (!window.SiteAuth) return { available: false, signedIn: false, reason: 'no-sdk' };
        var s = window.SiteAuth.status();
        return { available: !!s.available, signedIn: !!s.signedIn, user: s.user || null, error: s.error || '' };
      } catch (e) { return { available: false, signedIn: false, reason: 'error' }; }
    },
    /** 发起站点授权（整页跳转；弹窗版见 SiteAuth.signInPopup） */
    siteSignIn: function (opts) {
      if (!window.SiteAuth) return { ok: false, err: siteText("arcade.copy.61ee23fb0f33","没有加载站点授权 SDK（/games/site-auth.js）") };
      window.SiteAuth.signIn(opts || {});
      return { ok: true, redirecting: true };
    },
    siteSignOut: async function () {
      const session = activeSession();
      try {
        if (window.SiteAuth) await window.SiteAuth.signOut({ global: true });
      } catch (e) { /* 网络失败也要清本地 */ }
      return sameSession(session) ? Account.logout() : staleAccount();
    },
    siteCredential: async function () {
      try {
        var r = await fetch('/api/games/arcade', { credentials: 'same-origin', cache: 'no-store' });
        return r.ok ? (await r.json()) : null;
      } catch (e) { return null; }
    },
    /** 站点身份 → 游戏厅自动登录；账号不存在就按派生名自动开一个。失败只回 {ok:false,err}，不抛。
     *  2026-10-08：优先用 OAuth 授权态（SiteAuth）；站点会话（域级 Cookie）只是兜底。 */
    signInSite: async function () {
      const original = activeSession(), grant = grantId();
      var cur = Account.current();
      if (cur) return { ok: true, already: true, name: cur.name };
      var me = await Account.siteMe();
      if (!sameSession(original) || grantId() !== grant) return staleAccount();
      if (!me || !me.id) return { ok: false, err: 'no-site-identity', hint: siteText("arcade.copy.94316fe60729","先登录站点账号（未登录时点「用站点账号登录」会自动带你过去）") };
      if (grant && String(me.id) !== grant) return staleAccount();
      var cr = await Account.siteCredential();
      if (!sameSession(original) || grantId() !== grant) return staleAccount();
      if (!cr || !cr.name || !cr.password) return { ok: false, err: 'no-credential', hint: siteText("arcade.copy.7fcec7834c01","站点后端没返回游戏厅凭据（/api/games/arcade）") };
      var r = await Account.login({ name: cr.name, password: cr.password });
      if (r && r.ok) {
        if (r.uid !== Account.currentUid() || grantId() !== grant) return staleAccount();
        Account._tagSite(me.id);
        return { ok: true, viaSite: true, name: cr.name, auto: cr.auto };
      }
      if (!sameSession(original) || grantId() !== grant) return staleAccount();
      var reg = await Account.register({ name: cr.name, password: cr.password });
      if (reg && reg.ok) {
        if (reg.uid !== Account.currentUid() || grantId() !== grant) return staleAccount();
        Account._tagSite(me.id);
        return { ok: true, viaSite: true, created: true, name: cr.name };
      }
      return { ok: false, err: (reg && reg.err) || (r && r.err) || 'login-failed' };
    },
    /** 在本机账号壳上记一笔"这个游戏厅账号属于哪个站点身份"（换设备时用来认领，不存令牌） */
    _tagSite: function (identityId) {
      var id = Account.currentUid();
      if (!id || !identityId) return;
      var db = loadDB(), u = db.users[id];
      if (!u) return;
      u.site = String(identityId);
      u.server = true;
      saveDB(db);
      emit();
    },
    /** 当前登录的游戏厅账号关联的站点身份（没有则空串） */
    siteIdentity: function () {
      var u = Account._raw();
      return (u && u.site) || '';
    },
    /** 把已有的游戏厅账号并进站点身份：验证旧口令 → 改成派生口令 → 后端记下绑定。
     *  老存档、榜单、GitHub 绑定全部原样保留（账号还是那个账号，只是换了把钥匙）。 */
    linkExisting: async function (name, password) {
      const original = activeSession(), grant = grantId();
      var nm = String(name || '').trim(), pw = String(password || '');
      if (!nm || !pw) return { ok: false, err: siteText("arcade.copy.1c48e4a5a2d3","填一下旧账号名和口令") };
      var me = await Account.siteMe();
      if (!sameSession(original) || grantId() !== grant) return staleAccount();
      if (!me || !me.id) return { ok: false, err: siteText("arcade.copy.e0f776b5d95d","先登录站点账号") };
      if (grant && String(me.id) !== grant) return staleAccount();
      var cr = await Account.siteCredential();
      if (!sameSession(original) || grantId() !== grant) return staleAccount();
      if (!cr || !cr.password) return { ok: false, err: siteText("arcade.copy.abcb5efa2580","拿不到派生口令") };
      var li = await Account.login({ name: nm, password: pw });
      if (!li || !li.ok) return { ok: false, err: (li && li.err) || siteText("arcade.copy.fc2cd949d652","旧账号登录失败") };
      if (li.uid !== Account.currentUid() || grantId() !== grant) return staleAccount();
      var ch = await Account.changePassword(pw, cr.password);
      if (!ch || !ch.ok) return { ok: false, err: (ch && ch.err) || siteText("arcade.copy.bda4cc501575","换口令失败") };
      if (li.uid !== Account.currentUid() || grantId() !== grant) return staleAccount();
      try {
        var r = await fetch('/api/games/arcade/link', {
          method: 'POST', credentials: 'same-origin',
          headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: nm }),
        });
        if (!r.ok) return { ok: false, err: siteText("arcade.copy.78a7e0254961","绑定记录失败(") + r.status + ')' };
      } catch (e) { return { ok: false, err: siteText("arcade.copy.62bed4c59e30","绑定记录失败") }; }
      return { ok: true, name: nm };
    },
  };
}
