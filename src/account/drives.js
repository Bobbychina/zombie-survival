import { changed, siteText, syncError } from './messages.js';
import { checked } from './worker.js';
import { loadDB, nowISO, saveDB } from './storage.js';

// Gist 和 OneDrive 的旧存档格式，读取列表不会创建文件。
function gh(method, path, token, body) {
  return fetch('https://api.github.com' + path, {
    method: method,
    headers: Object.assign({ Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token }, body ? { 'Content-Type': 'application/json' } : {}),
    body: body ? JSON.stringify(body) : undefined,
  }).then(async function (r) {
    var t = await r.text();
    var j = null; try { j = t ? JSON.parse(t) : null; } catch (e) { /* 非 JSON */ }
    if (!r.ok) return { ok: false, err: (j && j.message) || ('HTTP ' + r.status), status: r.status };
    return { ok: true, data: j, status: r.status };
  }).catch(function (e) { return { ok: false, err: siteText("arcade.copy.5bb618775945","网络或跨域失败：") + e.message }; });
}
const GIST_DESC = siteText("arcade.copy.3d19d5e78411","bobbychina.github.io/games 云存档（自动生成，可随时删除）");
async function gistEnsure(token, ctx, create) {
  ctx.check();
  var profile = loadDB().users[ctx.uid].providers.github;
  if (profile.gistId) return profile.gistId;
  var found = checked(await gh('GET', '/gists?per_page=100', token));
  ctx.check();
  if (!Array.isArray(found)) throw Error(syncError());
  var hit = found.find(function (g) { return g.description === GIST_DESC; });
  if (!hit) {
    // Looking at a list must never create a Gist. A full first page can hide older saves.
    if (found.length >= 100) throw Error(syncError());
    if (create === false) return null;
    hit = checked(await gh('POST', '/gists', token, { description: GIST_DESC, public: false,
      files: { 'manifest.json': { content: '{"games":{}}' } } }));
  }
  ctx.check();
  if (!hit || !hit.id) throw Error(syncError());
  var db = loadDB();
  var account = db.users[ctx.uid].providers.github;
  if (account.gistId && account.gistId !== hit.id) throw Error(changed());
  account.gistId = hit.id;
  checked(saveDB(db));
  return hit.id;
}
function gistName(game, slot) { return game + '__' + slot + '.json'; }
function gistIndex(files) {
  if (!files || typeof files !== 'object' || Array.isArray(files)) throw Error(syncError());
  if (!files['manifest.json']) return { games: {} };
  var index = JSON.parse(files['manifest.json'].content);
  if (!index || !index.games || typeof index.games !== 'object' || Array.isArray(index.games)) throw Error(syncError());
  return index;
}
async function ghManifest(token, game, ctx) {
  var id = await gistEnsure(token, ctx, false);
  ctx.check();
  if (!id) return [];
  ctx.gistId = id;
  var gist = checked(await gh('GET', '/gists/' + id, token));
  if (!gist || gist.truncated) throw Error(syncError());
  var index = gistIndex(gist.files), out = [];
  Object.keys(gist.files).forEach(function (f) {
    if (f.indexOf(game + '__') !== 0 || !f.endsWith('.json')) return;
    out.push({ slot: f.slice(game.length + 2, -5), updatedAt: index.games[f] || '', id: f });
  });
  return out;
}
async function ghFileGet(token, fname, id) {
  var g = await gh('GET', '/gists/' + id, token);
  if (!g.ok) return null;
  var f = (g.data.files || {})[fname];
  if (!f) return null;
  if (f.truncated) {
    var raw = await fetch(f.raw_url).then(function (r) { return r.ok ? r.text() : null; }).catch(function () { return null; });
    return raw ? JSON.parse(raw) : null;
  }
  try { return JSON.parse(f.content); } catch (e) { return null; }
}
async function ghFilePut(token, game, slot, data, ctx) {
  var id = ctx.gistId || await gistEnsure(token, ctx, data !== null);
  ctx.check();
  if (!id) throw Error(changed());
  ctx.gistId = id;
  var fname = gistName(game, slot);
  var gist = checked(await gh('GET', '/gists/' + id, token));
  ctx.check();
  if (!gist || gist.truncated) throw Error(syncError());
  var index = gistIndex(gist.files), files = {};
  if (data === null) {
    if (!gist.files[fname]) throw Error(changed());
    delete index.games[fname];
    files[fname] = null;
  } else {
    index.games[fname] = nowISO();
    files[fname] = { content: JSON.stringify(data) };
  }
  files['manifest.json'] = { content: JSON.stringify(index) };
  checked(await gh('PATCH', '/gists/' + id, token, { files: files }));
  return true;
}

function msUrl(game, slot, suffix) {
  var base = 'https://graph.microsoft.com/v1.0/me/drive/special/approot:';
  var p = '/dsh-saves/' + encodeURIComponent(game) + '/' + encodeURIComponent(slot) + '.json';
  return base + p + (suffix || '');
}
async function msManifest(token, game) {
  var res = await fetch('https://graph.microsoft.com/v1.0/me/drive/special/approot:/dsh-saves/' + encodeURIComponent(game) + ':/children', { headers: { Authorization: 'Bearer ' + token } });
  if (res.status === 404) return [];          // 还没上传过：应用文件夹里没有这个游戏（正常，不是错误）
  if (!res.ok) throw new Error('HTTP ' + res.status);
  var r = await res.json();
  if (!r || !Array.isArray(r.value) || r['@odata.nextLink'] ||
      r.value.some(function (item) { return !item || typeof item.name !== 'string'; })) throw Error(syncError());
  return r.value.filter(function (f) { return f.name.endsWith('.json'); })
    .map(function (f) { return { slot: f.name.slice(0, -5), updatedAt: f.lastModifiedDateTime }; });
}
async function msFileGet(token, game, slot) {
  var r = await fetch(msUrl(game, slot, ':/content'), { headers: { Authorization: 'Bearer ' + token } });
  if (!r.ok) return null;
  try { return await r.json(); } catch (e) { return null; }
}
async function msFilePut(token, game, slot, data) {
  var r = await fetch(msUrl(game, slot, ':/content'), {
    method: 'PUT', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  checked(r);
  return true;
}

export { gh, ghFileGet, ghFilePut, ghManifest, gistEnsure, msFileGet, msFilePut, msManifest, msUrl };
