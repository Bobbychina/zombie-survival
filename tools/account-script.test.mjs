// Exercise the real classic script against the project's legacy Worker entirely in memory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { handle } from './cf-worker.js';
import { bundleAccount, inlineAccount } from './account-script.mjs';

const source = await bundleAccount(resolve(import.meta.dirname, '..'));
const game = 'zombie-survival';
const name = 'TestPlayer';
const passwords = ['local-demo-01', 'local-demo-02', 'local-demo-03'];

function storage() {
  const data = new Map();
  return {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: key => data.delete(key),
  };
}

function worker() {
  const db = new Map();
  const kv = {
    async get(key, type) {
      const value = db.get(key);
      if (value == null) return null;
      return type === 'json' ? JSON.parse(value) : value;
    },
    async put(key, value) { db.set(key, value); },
    async delete(key) { db.delete(key); },
    async list({ prefix }) {
      const keys = [...db.keys()].filter(name => name.startsWith(prefix)).map(name => ({ name }));
      return { keys, list_complete: true };
    },
  };
  return async (url, options) => {
    assert.equal(new URL(url).origin, 'https://worker.invalid');
    return handle(new Request(url, options), { DSH_KV: kv, DSH_PEPPER: 'in-memory-only' });
  };
}

function client(fetch, localStorage = storage()) {
  const window = {
    crypto: webcrypto, location: new URL('https://game.invalid/'), btoa, atob,
    TextEncoder, TextDecoder, URLSearchParams, clearTimeout, setTimeout, console,
    localStorage, sessionStorage: storage(), fetch,
    DSH_AUTH_CONFIG: fetch ? { api: 'https://worker.invalid' } : {},
  };
  window.window = window;
  const keys = Object.keys(window);
  vm.runInNewContext(source, window);
  assert.deepEqual(Object.keys(window).filter(key => !keys.includes(key)), ['DSHAccount']);
  return window.DSHAccount;
}

function success(result) {
  assert.equal(result.ok, true, result.err || 'operation failed');
  return result;
}

test('the browser entry produces one stable classic script and an inline-safe copy', async () => {
  assert.equal(await bundleAccount(resolve(import.meta.dirname, '..')), source);
  assert.equal(inlineAccount(source).match(/<\/script/gi).length, 1);
  assert.equal(inlineAccount('const s = "</SCRIPT>";').match(/<\/script/gi).length, 1);
  const account = client();
  assert.equal(typeof account._internal.gistEnsure, 'function');
  assert.equal(typeof account.siteSignIn, 'function');
  assert.equal(typeof account.serverSavePut, 'function');
  assert.equal(typeof account.migrateLegacySaves, 'function');
});

test('local profiles survive a reload, logout, wrong password and password change', async () => {
  const device = storage();
  const first = client(undefined, device);
  const reg = success(await first.register({name, password: passwords[0]}));
  assert.equal(reg.server, false);
  success(first.savePut(game, 'main', {level: 3}, {noServer: true}));
  const next = client(undefined, device);
  assert.equal(next.current().uid, reg.uid);
  success(await next.changePassword(passwords[0], passwords[1]));
  success(await next.logout());
  assert.equal(next.current(), null);
  assert.equal((await next.login({name, password: passwords[0]})).ok, false);
  success(await next.login({name, password: passwords[1]}));
  assert.equal(next.saveGet(game, 'main').level, 3);
  success(await next.deleteAccount(name, {uid:reg.uid, server:false}));
  assert.equal(first.current(), null);
  assert.equal(device.getItem(first._internal.K.save(reg.uid, game, 'main')), null);
});

test('real Worker round trip keeps encrypted saves through password change and recovery on new devices', async () => {
  const fetch = worker();
  const first = client(fetch);
  const reg = success(await first.register({name, password: passwords[0]}));
  assert.equal(reg.server, true);
  assert.ok(reg.recoveryCode);
  success(first.savePut(game, 'main', {level: 19}, {noServer: true}));
  const upload = success(await first.pushAll(game));
  assert.deepEqual([...upload.pushed], ['main']);
  const stored = async () => {
    const response = await fetch('https://worker.invalid/api/save?game=' + game + '&slot=main', {
      headers: {authorization: 'Bearer ' + first.sessionToken()},
    });
    assert.equal(response.status, 200);
    return (await response.json()).data;
  };
  const encrypted = await stored();
  assert.equal(encrypted.alg, 'A256GCM');
  assert.ok(encrypted.ct);
  assert.equal(encrypted.level, undefined);
  success(await first.changePassword(passwords[0], passwords[1]));
  assert.deepEqual(await stored(), encrypted);
  const recovery = success(await first.setRecovery());
  const other = client(fetch);
  assert.equal((await other.login({name, password: passwords[0]})).ok, false);
  success(await other.login({name, password: passwords[1]}));
  success(await other.pullAll(game));
  assert.equal(other.saveGet(game, 'main').level, 19);
  const third = client(fetch);
  success(await third.recover({name, code:recovery.code, password:passwords[2]}));
  success(await third.pullAll(game));
  assert.equal(third.saveGet(game, 'main').level, 19);
  success(await third.deleteAccount(name, {uid:reg.uid, server:true}));
  assert.equal(first.saveGet(game, 'main').level, 19);
  assert.equal((await client(fetch).login({name, password: passwords[2]})).ok, false);
});
