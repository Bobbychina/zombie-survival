import { changed, siteText, syncError } from './messages.js';
import { nowISO } from './storage.js';

// 站点云存档桥接层，异步操作以原身份和列表版本为准。
export function siteSaveMethods(Account) {
  function siteGuard(sdk) {
    var uid = Account.currentUid(), linked = Account.siteIdentity();
    var auth = window.SiteAuth, grant = auth && auth.status();
    var owner = grant && grant.signedIn && grant.user && grant.user.sub;
    function check() {
      var active = auth && auth.status();
      if (!owner || sdk !== window.SiteSaves || auth !== window.SiteAuth || uid !== Account.currentUid() ||
          linked !== Account.siteIdentity() || (uid && !linked) || (linked && linked !== owner) ||
          !active || !active.signedIn || !active.user || active.user.sub !== owner || active.clientId !== grant.clientId) {
        throw Error(changed());
      }
    }
    check();
    return check;
  }

  return {
    serverSaves: function () { return window.SiteSaves || null; },
    /** 服务端云存档是否可用（需要 SiteAuth 已授权 + 后端 saves 端点在线） */
    serverSavesAvailable: async function () {
      var s = window.SiteSaves;
      if (!s) return false;
      try { return await s.available(); } catch (e) { return false; }
    },
    serverSavePut: async function (game, slot, data, meta, migrated, localTime) {
      var s = window.SiteSaves;
      if (!s) return { ok: false, err: 'no-sdk' };
      try {
        var check = siteGuard(s);
        if (!(await s.available())) return { ok: false, err: 'not-available' };
        check();
        var view;
        if (localTime) {
          view = await s.snapshot(game);
          check();
          var previous = view.slots.find(function (row) { return row.slot === slot; });
          if (previous && !(Date.parse(localTime) > Date.parse(previous.updatedAt))) throw Error(changed());
          if (Account.saveInfo(game, slot)?.updatedAt !== localTime) throw Error(changed());
        }
        return await s.put(game, slot, data, meta, migrated, view);
      } catch (e) { return { ok: false, err: e.message }; }
    },
    serverSaveGet: async function (game, slot) {
      var s = window.SiteSaves;
      if (!s) return null;
      try {
        var check = siteGuard(s);
        var before = Account.saveInfo(game, slot);
        if (!(await s.available())) return null;
        check();
        var row = await s.get(game, slot);
        check();
        if (!row) return null;
        if (row.data == null) throw Error(syncError());
        // A read may return an older remote version without replacing a newer local one.
        var cached = false;
        if (Account.currentUid() && (!before || Date.parse(row.updatedAt) > Date.parse(before.updatedAt))) {
          var now = Account.saveInfo(game, slot);
          if ((before && before.updatedAt) !== (now && now.updatedAt)) throw Error(changed());
          var saved = Account.savePut(game, slot, row.data, { noServer: true, updatedAt: row.updatedAt, cloud: 'site' });
          if (!saved.ok) throw Error(saved.err);
          cached = true;
        }
        return { ok: true, cached: cached, data: row.data, meta: row.meta, updatedAt: row.updatedAt, migrated: row.migrated };
      } catch (e) { return { ok: false, err: e.message }; }
    },
    serverSaveList: async function (game) {
      var s = window.SiteSaves;
      if (!s) return [];
      try { if (!(await s.available())) return []; return await s.list(game); } catch (e) { return []; }
    },
    serverSaveDelete: async function (game, slot) {
      var s = window.SiteSaves;
      if (!s) return { ok: false, err: 'no-sdk' };
      try {
        var check = siteGuard(s);
        var view = await s.snapshot(game);
        check();
        return await s.remove(game, slot, view);
      } catch (e) { return { ok: false, err: e.message }; }
    },
    serverSummary: async function () {
      var s = window.SiteSaves;
      if (!s) return null;
      try { if (!(await s.available())) return null; return await s.summary(); } catch (e) { return null; }
    },
    /**
     * 一次性迁移：把**老存档**（本地明文，以及老云端用口令派生密钥加密的密文）搬进服务端托管存档。
     *
     * 为什么要迁：老密文的钥匙由游戏厅口令派生，而站内游戏已经不再让用户记这个口令了
     * （站点账号授权登录）。钥匙还在（后端派发的凭据），但这条路是过渡用的，
     * 搬完就该让新存档只认"站点身份托管钥匙"。
     *
     * 返回 {ok, migrated, skipped, failed, note}。列表读取失败、版本冲突或身份变化时停止。
     */
    migrateLegacySaves: async function (game) {
      var out = { ok: false, migrated: [], failed: [], skipped: [], note: '' };
      if (!game) { out.note = siteText("arcade.copy.d5add4ff7d95","要指定游戏"); return out; }
      var uid = Account.currentUid();
      if (!uid) { out.note = siteText("arcade.copy.71066094e9b9","先登录"); return out; }
      var slots = Account.slots(game);
      if (!slots.length) { out.note = siteText("arcade.copy.d8ed505357db","本机没有这个游戏的存档，无需迁移"); return out; }
      var site = Account.serverSaves();
      var view;
      try {
        if (!site || !site.snapshot) throw Error('no save SDK');
        view = await site.snapshot(game);
        if (!view.conditionalWrites) throw Error('server does not support version checks');
      } catch (e) {
        out.note = siteText("games.saves.unverified","无法核对云端存档版本，已停止迁移。");
        return out;
      }

      for (var i = 0; i < slots.length; i++) {
        var slot = slots[i].slot;
        var legacyOwner = Account.siteIdentity();
        if (Account.currentUid() !== uid || (legacyOwner && legacyOwner !== view.owner)) {
          out.failed.push({ slot: slot, err: 'account changed' });
          break;
        }
        var same = view.slots.find(function (row) { return row.slot === slot; });
        // Only newer local saves may replace a previously observed slot.
        if (same && !(Date.parse(slots[i].updatedAt) > Date.parse(same.updatedAt))) {
          out.skipped.push(slot);
          continue;
        }
        var plain = Account.saveGet(game, slot);
        if (plain == null) { out.skipped.push(slot); continue; }
        try {
          var res = await site.importLegacy(game, slot, plain, { migratedFrom: 'legacy', at: nowISO() }, view);
          if (!res || !res.ok) throw Error('save failed');
          out.migrated.push(slot);
        } catch (e) {
          out.failed.push({ slot: slot, err: String(e.message || e) });
          break;
        }
      }
      out.ok = out.failed.length === 0;
      out.note = out.migrated.length
        ? (siteText("arcade.copy.94e8f6fe9cc7","已迁移 ") + out.migrated.length + siteText("arcade.copy.61d1db432731"," 个槽位到站点账号（老存档原件保留，没删）"))
        : (out.failed.length ? siteText("arcade.copy.293888f46ca1","有槽位迁移失败") : siteText("arcade.copy.fa99aaf3f5fb","没有需要迁移的槽位"));
      return out;
    },
  };
}
