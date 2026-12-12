import { ENC_KEY, keyRecord } from './crypto.js';
import { K, activeSession, forgetGitHub, loadDB, publicUser, readJSON, sameSession, writeBatch } from './storage.js';
import { api, apiAvailable, apiBase, cfg, configuredBase, confirmedPost, serverMode } from './worker.js';
import { emit } from './events.js';
import { localFailure, siteText, staleAccount } from './messages.js';

export { serverToken as sessionToken } from './worker.js';

const SESSION_DAYS = 30;

function clearSession() {
  return writeBatch([[ENC_KEY], [K.session]]);
}

function currentUid() {
  const session = readJSON(K.session, null);
  if (!session?.uid) return null;
  if (session.exp && session.exp <= Date.now()) {
    clearSession();
    return null;
  }
  return session.uid;
}

async function logout() {
  const session = activeSession();
  if (session?.token) {
    try {
      await api('/api/logout', { method: 'POST', guard() {
        if (!sameSession(session)) throw Error(staleAccount().err);
      } });
    } catch { /* 本机退出允许断网。 */ }
  }
  if (!sameSession(session)) return staleAccount();
  const result = clearSession();
  if (result.ok) emit();
  return result;
}

// Capture both indexes and payloads. A write during a slow server response may
// replace a slot without changing its timestamp, even in another tab.
function captureSaves(user) {
  const entries = new Map();
  for (const game of Object.keys(user.games || {})) {
    const index = K.manifest(user.uid, game);
    const raw = localStorage.getItem(index);
    entries.set(index, raw);
    const slots = raw === null ? {} : JSON.parse(raw);
    for (const slot of Object.keys(slots)) {
      const key = K.save(user.uid, game, slot);
      entries.set(key, localStorage.getItem(key));
    }
  }
  return entries;
}

// Only the legacy Worker and the selected local arcade profile are in scope.
// SiteAuth, SiteSaves, GitHub files and OneDrive files have separate owners.
async function removeProfile(confirmName, expected) {
  const session = activeSession();
  const uid = session?.uid;
  const user = uid && loadDB().users[uid];
  if (!user || user.uid !== uid) return { ok: false, err: siteText('arcade.copy.71066094e9b9', '先登录') };
  if (String(confirmName || '').trim() !== user.name) {
    return { ok: false, err: siteText('arcade.copy.29560a98838e', '名字不匹配') };
  }
  const server = Boolean(user.server && session.token);
  if (expected && (uid !== expected.uid || expected.server !== server)) return staleAccount();
  if ((user.server && !server && !expected) || (!user.server && session.token)) return staleAccount();

  const saves = captureSaves(user);
  const original = JSON.stringify(user);
  function unchanged(db = loadDB()) {
    if (!sameSession(session) || JSON.stringify(db.users[uid]) !== original) return false;
    for (const [key, raw] of saves) if (localStorage.getItem(key) !== raw) return false;
    return true;
  }
  if (server) {
    const response = await confirmedPost('/api/deleteAccount', { confirm: user.name }, unchanged);
    if (!response.ok) return response;
  }

  // Re-read every account so unrelated profile updates survive the request.
  const db = loadDB();
  if (!unchanged(db)) return localFailure(staleAccount().err, server);
  delete db.users[uid];
  const edits = [[K.accounts, db], [ENC_KEY], [K.session]];
  for (const key of saves.keys()) edits.push([key]);
  if (readJSON(K.ghtokKeep, null)?.uid === uid) edits.push([K.ghtokKeep]);
  const saved = writeBatch(edits);
  if (!saved.ok) return localFailure(saved.err, server);
  forgetGitHub(uid);
  emit();
  return { ok: true };
}

export function sessionMethods(Account) {
  let deleting = false;
  async function deleteAccount(confirmName, expected = undefined) {
    if (deleting) return { ok: false, err: siteText('games.del.working', '正在注销…') };
    deleting = true;
    try {
      return await removeProfile(confirmName, expected);
    } catch {
      return { ok: false, err: siteText('cloud.copy.130b4f7f9f33', '注销失败') };
    } finally {
      deleting = false;
    }
  }
  return {
    serverInfo() {
      const session = activeSession();
      return {
        base: apiBase(), configured: configuredBase(), relay: cfg().relay,
        enabled: Boolean(configuredBase() || cfg().relay), loggedIn: serverMode(),
        hasRecovery: typeof session?.hasRecovery === 'boolean' ? session.hasRecovery : undefined,
      };
    },
    serverAvailable: apiAvailable,
    logout,
    _setSession(uid, extra, key = null) {
      const previous = activeSession();
      const session = { uid, exp: Date.now() + SESSION_DAYS * 86400000 };
      if (previous?.uid === uid) session.hasRecovery = previous.hasRecovery;
      const edits = [[K.session, Object.assign(session, extra)]];
      if (key) edits.push([ENC_KEY, keyRecord(key.raw, key.name, key.salt)]);
      else if (previous?.uid !== uid) edits.push([ENC_KEY]);
      return writeBatch(edits);
    },
    currentUid,
    current() {
      const uid = Account.currentUid();
      if (!uid) return null;
      const user = loadDB().users[uid];
      if (!user) clearSession();
      return publicUser(user);
    },
    _raw() {
      const uid = Account.currentUid();
      return uid ? loadDB().users[uid] : null;
    },
    /** 今日云上传额度（账号面板显示"今天还能传几次"） */
    quota: async function () {
      if (!serverMode() || !configuredBase()) return { ok: false, err: siteText("arcade.copy.771daad147b7","没登录云账号"), local: true };
      var r = await api('/api/quota');
      return r.ok ? { ok: true, used: r.data.used, limit: r.data.limit, left: r.data.left, resetAt: r.data.resetAt } : { ok: false, err: r.err };
    },
    deleteAccount,
  };
}
