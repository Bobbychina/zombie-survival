import { K, loadDB, nowISO, readJSON, writeBatch } from './storage.js';
import { api, serverMode, serverToken } from './worker.js';
import { emit } from './events.js';
import { encryptSave } from './crypto.js';
import { siteText, syncError } from './messages.js';

// 本机按用户和游戏分开保存。加密回写和下载请求需用 noServer。
const MAX_SAVE_BYTES = 1024 * 1024;          // 单份存档上限 1MB（localStorage 5MB 总配额）

export function localSaveMethods(Account) {
  return {
    slots: function (game) {
      var id = Account.currentUid();
      if (!id) return [];
      var m = readJSON(K.manifest(id, game), {});
      return Object.keys(m).map(function (slot) { return { slot: slot, updatedAt: m[slot].updatedAt, bytes: m[slot].bytes }; })
        .sort(function (a, b) { return String(b.updatedAt).localeCompare(String(a.updatedAt)); });
    },
    saveGet: function (game, slot) {
      var id = Account.currentUid();
      if (!id) return null;
      var rec = readJSON(K.save(id, game, slot), null);
      return rec && typeof rec.data !== 'undefined' ? rec.data : null;
    },
    saveInfo: function (game, slot) {
      var id = Account.currentUid();
      if (!id) return null;
      var rec = readJSON(K.save(id, game, slot), null);
      return rec ? { updatedAt: rec.updatedAt, bytes: rec.bytes, cloud: rec.cloud || null } : null;
    },
    savePut: function (game, slot, data, opts) {
      var id = Account.currentUid();
      if (!id) return { ok: false, err: siteText("arcade.copy.33d341791ccc","先登录再存") };
      var body = JSON.stringify(data);
      if (body == null) return { ok: false, err: syncError() };
      if (body.length > MAX_SAVE_BYTES) return { ok: false, err: siteText("arcade.copy.e7815ec9c389","这份存档太大了（>") + Math.round(MAX_SAVE_BYTES / 1024) + 'KB）' };
      var savedAt = opts && opts.noServer && opts.updatedAt;
      var rec = { updatedAt: Number.isFinite(Date.parse(savedAt)) ? savedAt : nowISO(),
        bytes: body.length, data: data, cloud: (opts && opts.cloud) || null };
      const db = loadDB(), user = db.users[id];
      if (!user) return { ok: false, err: siteText('arcade.copy.33d341791ccc', '先登录再存') };
      const index = K.manifest(id, game);
      const manifest = readJSON(index, {});
      Object.defineProperty(manifest, slot, { value: { updatedAt: rec.updatedAt, bytes: rec.bytes }, enumerable: true });
      const edits = [[K.save(id, game, slot), rec], [index, manifest]];
      // Only touch the profile on first use. An unindexed slot would survive account removal.
      if (!Object.prototype.hasOwnProperty.call(user.games || {}, game)) {
        user.games = { ...user.games, [game]: true };
        edits.push([K.accounts, db]);
      }
      const result = writeBatch(edits);
      if (!result.ok) return result;
      /* 云账号：顺手推到服务端（失败不阻塞本地存档，由 syncNow/下次上传补）
         上传的是**密文**（未解锁就不传，避免明文落库） */
      if (serverMode() && !(opts && opts.noServer)) {
        void (async function () {
          var session = serverToken();
          var envl = await encryptSave(data);
          if (id !== Account.currentUid() || session !== serverToken()) return;
          if (!envl) { console.warn(siteText("arcade.copy.bd0fee8b9e2d","[account] 未解锁（缺少加密密钥），这次只存了本地")); return; }
          var r = await api('/api/save', { method: 'PUT', body: { game: game, slot: slot, data: envl, enc: true, expectUpdatedAt: (opts && opts.expectUpdatedAt) || '' } });
          if (!r.ok && !r.offline && r.status !== 409) console.warn(siteText("arcade.copy.b6e79da69ec9","[account] 服务端存档失败：") + r.err);
        })();
      }
      /* 新的站点云存档（服务端托管钥匙）：登录过站点授权就一并写一份，失败不影响本地 */
      if (!(opts && opts.noServer)) void Account.serverSavePut(game, slot, data, opts && opts.meta, false);
      emit({ type: 'save', game: game, slot: slot });
      return { ok: true, updatedAt: rec.updatedAt, bytes: rec.bytes };
    },
    saveDelete: function (game, slot, quiet) {
      var id = Account.currentUid();
      if (!id) return { ok: false, err: siteText("arcade.copy.71066094e9b9","先登录") };
      const index = K.manifest(id, game);
      const manifest = readJSON(index, {});
      delete manifest[slot];
      const saved = writeBatch([[K.save(id, game, slot)], [index, Object.keys(manifest).length ? manifest : undefined]]);
      if (!saved.ok) return saved;
      if (!quiet) emit({ type: 'save-delete', game: game, slot: slot });
      return { ok: true };
    },
  };
}
