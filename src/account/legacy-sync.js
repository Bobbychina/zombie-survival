import { K, nowISO } from './storage.js';
import { api, checked, serverMode, serverToken } from './worker.js';
import { changed, siteText, syncError } from './messages.js';
import { decryptSave, encryptSave } from './crypto.js';
import { emit } from './events.js';
import { ghFileGet, ghFilePut, ghManifest, msFileGet, msFilePut, msManifest, msUrl } from './drives.js';

// 旧服务共用同步计划。每个异步边界检查原账号和本机槽位。
function legacyContext(Account) {
  var u = Account.current();
  if (!u) throw Error(siteText("arcade.copy.71066094e9b9","先登录"));
  var provider = Account.backend(), session = serverToken();
  if (!provider) throw Error(siteText("games.acct.noCloud","未绑定云账号"));
  function binding(user) {
    var p = user && user.providers[provider];
    return p && JSON.stringify([p.oid, p.login, p.boundAt]);
  }
  var initial = binding(u);
  return { provider: provider, uid: u.uid, check: function () {
    if (u.uid !== Account.currentUid() || session !== serverToken() ||
        provider !== Account.backend() || initial !== binding(Account.current())) throw Error(changed());
  }};
}

function indexSlots(slots) {
  if (!Array.isArray(slots)) throw Error(syncError());
  var index = new Map();
  for (var row of slots) {
    if (!row || typeof row.slot !== 'string' || !row.slot || index.has(row.slot)) throw Error(syncError());
    index.set(row.slot, row);
  }
  return index;
}
async function legacyList(ctx, game) {
  if (ctx.provider === 'github') return ghManifest(ctx.token, game, ctx);
  if (ctx.provider === 'microsoft') return msManifest(ctx.token, game);
  var data = checked(await api('/api/saves?game=' + encodeURIComponent(game)));
  if (!data || data.game !== game) throw Error(syncError());
  return data.slots;
}
async function legacyGet(ctx, game, row) {
  if (ctx.provider === 'github') return ghFileGet(ctx.token, row.id, ctx.gistId);
  if (ctx.provider === 'microsoft') return msFileGet(ctx.token, game, row.slot);
  var rec = checked(await api('/api/save?game=' + encodeURIComponent(game) + '&slot=' + encodeURIComponent(row.slot)));
  ctx.check();
  if (rec && rec.updatedAt && row.updatedAt && rec.updatedAt !== row.updatedAt) throw Error(changed());
  return rec && decryptSave(rec.data);
}
async function legacyPut(ctx, game, slot, data, previous) {
  if (ctx.provider === 'github') return ghFilePut(ctx.token, game, slot, data, ctx);
  if (ctx.provider === 'microsoft') return msFilePut(ctx.token, game, slot, data);
  var env = await encryptSave(data);
  if (!env) throw Error(siteText("arcade.copy.bd0fee8b9e2d","未解锁，这次只存了本地"));
  ctx.check();
  var result = checked(await api('/api/save', { method: 'PUT', guard: ctx.check, body: {
    game: game, slot: slot, data: env, enc: true, expectUpdatedAt: previous ? previous.updatedAt : 'missing',
  }}));
  return !!(result && result.ok && result.slot === slot);
}
async function legacyDelete(ctx, game, slot) {
  if (ctx.provider === 'server') {
    checked(await api('/api/save?game=' + encodeURIComponent(game) + '&slot=' + encodeURIComponent(slot), { method: 'DELETE', guard: ctx.check }));
  } else if (ctx.provider === 'microsoft') {
    var r = await fetch(msUrl(game, slot, ''), { method: 'DELETE', headers: { Authorization: 'Bearer ' + ctx.token } });
    if (!r.ok && r.status !== 404) throw Error('HTTP ' + r.status);
  } else {
    await ghFilePut(ctx.token, game, slot, null, ctx);
  }
}

export function legacySyncMethods(Account) {
  async function legacySync(game, mode, target, validate) {
    var result = { ok: false, pulled: [], pushed: [] };
    try {
      var ctx = legacyContext(Account);
      result.provider = ctx.provider;
      var local = indexSlots(mode === 'list' || mode === 'delete' ? [] : Account.slots(game));
      var original = new Map();
      local.forEach(function (_, slot) { original.set(slot, localStorage.getItem(K.save(ctx.uid, game, slot))); });
      function unchanged(slot) {
        ctx.check();
        if (localStorage.getItem(K.save(ctx.uid, game, slot)) !== (original.get(slot) || null)) throw Error(changed());
      }
      if (ctx.provider !== 'server') {
        ctx.token = await Account._cloudToken(ctx.provider);
        ctx.check();
        if (!ctx.token) throw Error(siteText("arcade.copy.2be88d1d7142","云令牌失效"));
      }
      var remote = indexSlots(await legacyList(ctx, game));
      ctx.check();
      if (mode === 'list') return { ok: true, provider: ctx.provider, remote: Array.from(remote.values()) };
      if (mode === 'delete') {
        if (!remote.has(target)) throw Error(changed());
        await legacyDelete(ctx, game, target);
        return { ok: true, provider: ctx.provider };
      }
      // Validate before starting the batch. A missing timestamp is not an empty cloud slot.
      var plan = [];
      for (var slot of new Set([...local.keys(), ...remote.keys()])) {
        var here = local.get(slot), there = remote.get(slot);
        var a = here && Date.parse(here.updatedAt), b = there && Date.parse(there.updatedAt);
        if (here && there && mode !== 'pull' && (!Number.isFinite(a) || !Number.isFinite(b))) throw Error(changed());
        if (there && (mode === 'pull' || (mode === 'sync' && (!here || b > a)))) {
          plan.push({ slot: slot, pull: true, row: there });
        } else if (here && (mode === 'push' || (mode === 'sync' && (!there || a > b)))) {
          plan.push({ slot: slot, pull: false, row: there });
        }
      }
      for (var step of plan) {
        unchanged(step.slot);
        if (step.pull) {
          var data = await legacyGet(ctx, game, step.row);
          unchanged(step.slot);
          if (data == null || (validate && !(await validate(data)))) throw Error(syncError());
          unchanged(step.slot);
          var saved = Account.savePut(game, step.slot, data, { noServer: true, updatedAt: step.row.updatedAt,
            cloud: { provider: ctx.provider, at: nowISO() } });
          if (!saved.ok) throw Error(saved.err);
          result.pulled.push(step.slot);
        } else {
          // Read the persisted representation. Games may return decrypted objects from saveGet.
          var record = JSON.parse(original.get(step.slot));
          if (!record || record.data == null || !(await legacyPut(ctx, game, step.slot, record.data, step.row))) {
            throw Error(syncError());
          }
          ctx.check();
          result.pushed.push(step.slot);
        }
      }
      if (mode === 'sync') emit({ type: 'sync', game: game });
      result.ok = true;
    } catch (error) {
      result.err = error.message || syncError();
      result.status = error.status;
    }
    return result;
  }

  return {
    /** 这份账号现在能往哪同步：优先云后端，其次绑定的 GitHub/微软云盘 */
    backend: function () {
      var u = Account.current();
      if (!u) return null;
      if (serverMode()) return 'server';
      if (u.providers.github) return 'github';
      if (u.providers.microsoft) return 'microsoft';
      return null;
    },
    syncNow: function (game, validate) { return legacySync(game, 'sync', null, validate); },
    pushAll: function (game) { return legacySync(game, 'push'); },
    pullAll: function (game, validate) { return legacySync(game, 'pull', null, validate); },
    cloudSummary: function (game) { return legacySync(game, 'list'); },
    cloudDelete: function (game, slot) { return legacySync(game, 'delete', slot); },
  };
}

export { legacyContext };
