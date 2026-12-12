import { siteText } from './messages.js';

// 保留 dsh.* 键和用户记录格式，跨页面和离线版共享相同结构。
const K = {
  accounts: 'dsh.accounts.v1',
  session: 'dsh.session.v1',
  manifest: function (uid, game) { return 'dsh.saves.v1.' + uid + '.' + game; },
  save: function (uid, game, slot) { return 'dsh.save.v1.' + uid + '.' + game + '.' + slot; },
  oauth: 'dsh.oauth.pending',
  ghtok: 'dsh.ghtok.v1',                                 // 本机模式的 GitHub 令牌：只放 sessionStorage
  ghtokKeep: 'dsh.ghtok.keep.v1',                        // M23：记住的 GitHub 令牌（localStorage，解绑时清）
};

function nowISO() { return new Date().toISOString(); }

function readJSON(key, def) {
  try { var raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : def; }
  catch (e) { console.warn(siteText("arcade.copy.1906096b60bd","[account] 读失败"), key, e); return def; }
}
function storageError(error) {
  const quota = /quota|exceed/i.test(String(error?.name) + String(error?.message));
  const err = quota ? siteText('arcade.copy.492fd0a33cf4', '浏览器本地存储已满（清理一些旧存档再试）')
    : siteText('arcade.copy.2bd8b4cde08a', '本地存储不可用（无痕模式？）');
  return { ok: false, err };
}

function writeJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return { ok: true };
  } catch (error) { return storageError(error); }
}

function removeKey(key) {
  try { localStorage.removeItem(key); } catch { /* optional cache cleanup */ }
}

function storeRaw(key, value) {
  if (value === null) localStorage.removeItem(key);
  else localStorage.setItem(key, value);
}

// A one-element entry removes the key. Restore only our own writes if a later
// index, session or payload write fails. localStorage cannot lock other tabs.
export function writeBatch(entries) {
  const written = [];
  try {
    for (const [key, value] of entries) {
      const before = localStorage.getItem(key);
      const after = value === undefined ? null : JSON.stringify(value);
      if (before === after) continue;
      storeRaw(key, after);
      written.push({ key, before, after });
    }
    return { ok: true };
  } catch (error) {
    for (const { key, before, after } of written.reverse()) {
      try {
        if (localStorage.getItem(key) === after) storeRaw(key, before);
      } catch { /* Storage may have become unavailable. Keep trying the remaining keys. */ }
    }
    return storageError(error);
  }
}

/* 会话级存储：GitHub 令牌（仅本机模式才会用到）放这里，关掉标签页即消失，不落 localStorage */
function readSess(key, def) { try { var r = sessionStorage.getItem(key); return r ? JSON.parse(r) : def; } catch (e) { return def; } }
function writeSess(key, v) { try { sessionStorage.setItem(key, JSON.stringify(v)); return { ok: true }; } catch (e) { return { ok: false, err: siteText("arcade.copy.74723b8e2edb","sessionStorage 不可用（无痕模式？）") }; } }

/* ---------- 账号 ---------- */
function loadDB() { return readJSON(K.accounts, { v: 1, users: {} }); }
function saveDB(db) { return writeJSON(K.accounts, db); }

function publicUser(u) {
  if (!u) return null;
  var p = {};
  Object.keys(u.providers || {}).forEach(function (k) {
    var v = u.providers[k];
    p[k] = k === 'github'
      ? { login: v.login, name: v.name, avatar: v.avatar, boundAt: v.boundAt }
      : { name: v.name, email: v.email, oid: v.oid, boundAt: v.boundAt };
  });
  return { uid: u.uid, name: u.name, email: u.email || '', createdAt: u.createdAt, server: !!u.server,
    providers: p, saveGames: Object.keys(u.games || {}), hasPassword: !!u.hash };
}

export { K, loadDB, nowISO, publicUser, readJSON, readSess, removeKey, saveDB, writeJSON, writeSess };

export function activeSession() {
  const session = readJSON(K.session, null);
  if (!session?.uid || (session.exp && session.exp <= Date.now())) return null;
  return session;
}

export function sameSession(expected) {
  const actual = activeSession();
  return actual?.uid === expected?.uid && actual?.token === expected?.token && actual?.exp === expected?.exp;
}

export function forgetGitHub(uid) {
  const bag = readSess(K.ghtok, {});
  if (Object.prototype.hasOwnProperty.call(bag, uid)) {
    delete bag[uid];
    writeSess(K.ghtok, bag);
  }
  if (readJSON(K.ghtokKeep, null)?.uid === uid) removeKey(K.ghtokKeep);
}

export function byName(db, name) {
  const lower = name.toLowerCase();
  return Object.values(db.users).find(user => user.name.toLowerCase() === lower);
}
