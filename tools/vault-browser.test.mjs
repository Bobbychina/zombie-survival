// Use an isolated origin and fresh storage for each scenario, including file-style builds.
// Run after npm run build. PLAYWRIGHT_MODULE and BROWSER_EXE may point to existing installs.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const gamePage = 'https://vault.invalid/game';
const file = fileURLToPath(new URL('../docs/index.html', import.meta.url));
const localKey = 'dsh.save.v1.fixture.zombie-survival.main';
let browser;
before(async () => {
  browser = await chromium.launch({ headless: true, executablePath: process.env.BROWSER_EXE || undefined });
});
after(async () => { await browser?.close(); });

async function isolated(t) {
  const context = await browser.newContext({ serviceWorkers: 'block', locale: 'zh-CN' });
  const errors = [];
  context.on('weberror', event => errors.push(event.error().message));
  t.after(async () => {
    await context.close();
    assert.deepEqual(errors, []);
  });
  context.setDefaultTimeout(9000);
  await context.route('**/*', route => {
    const url = route.request().url();
    if (url === gamePage || url.startsWith(gamePage + '?')) return route.fulfill({ path: file, contentType: 'text/html; charset=utf-8' });
    if (url === gamePage + '/seed') return route.fulfill({ body: '<!doctype html>', contentType: 'text/html' });
    return route.abort();
  });
  const seed = await context.newPage();
  await seed.goto(gamePage + '/seed');
  await seed.evaluate(() => {
    const fixture = { uid: 'fixture', name: 'Fixture', games: {}, providers: {} };
    localStorage.setItem('dsh.accounts.v1', JSON.stringify({ v: 1, users: { fixture } }));
    localStorage.setItem('dsh.session.v1', JSON.stringify({ uid: fixture.uid }));
  });
  return { context, seed };
}

async function start(context, fallback = false, expectAccountKey = true) {
  const page = await context.newPage();
  if (fallback) await page.addInitScript(() => Object.defineProperty(window, 'Worker', { value: undefined }));
  await page.goto(gamePage);
  await page.waitForFunction(() => window.V4Vault?.status().ready && window.V4AccountVault);
  if (expectAccountKey) await page.waitForFunction(() => window.V4AccountVault.status().keyReady);
  assert.equal(await page.evaluate(() => window.V4Vault.status().mode), fallback ? 'main-thread' : 'worker');
  return page;
}

async function save(page, level) {
  const ok = await page.evaluate(async ({ level, localKey }) => {
    const account = window.DSHAccount;
    await window.V4AccountVault.warmUp('zombie-survival');
    const result = account.savePut('zombie-survival', 'main', { level }, { noServer: true });
    if (!result.ok) return false;
    await window.V4AccountVault.warmUp('zombie-survival');
    const stored = JSON.parse(localStorage.getItem(localKey));
    const primary = await window.V4Vault.encrypt(JSON.stringify({ level }));
    localStorage.setItem('fixture-primary', primary);
    localStorage.setItem('fixture-committed-level', String(level));
    return stored?.data?.startsWith('ZSV2:') && primary.startsWith('ZSV1:');
  }, { level, localKey });
  assert.equal(ok, true);
}

async function check(page, level) {
  // The other renderer may not have received the latest storage event yet.
  // Wait for that write only, then decrypt once and verify both actual payloads.
  await page.waitForFunction(level => localStorage.getItem('fixture-committed-level') === String(level), level);
  const found = await page.evaluate(async () => {
    await window.V4AccountVault.warmUp('zombie-survival');
    const data = window.DSHAccount.saveGet('zombie-survival', 'main');
    const primary = JSON.parse(await window.V4Vault.decrypt(localStorage.getItem('fixture-primary')));
    return [data?.level, primary.level];
  });
  assert.deepEqual(found, [level, level]);
}

// Mutate only the synthetic page's isolated test database. No key leaves the browser.
async function modifyKeys(seed, action) {
  return seed.evaluate(async action => {
    const open = indexedDB.open('zsv-vault', 2);
    const db = await new Promise((resolve, reject) => {
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      const tx = db.transaction('keys', 'readwrite');
      const store = tx.objectStore('keys');
      const current = store.get('account-key-v1');
      const previous = store.get('fixture-original');
      const params = store.get('account-key-v1:params');
      let matches;
      params.onsuccess = () => {
        if (action === 'foreign') {
          store.put(current.result, 'fixture-original');
          store.put(btoa('f'.repeat(32)), 'account-key-v1');
        } else if (action === 'unknown-tag') {
          store.put(current.result, 'fixture-original');
          store.put({ tag: 'fixture-unknown' }, 'account-key-v1:params');
        } else if (action === 'restore') {
          store.put(previous.result, 'account-key-v1');
          store.put({ tag: 'account-save-v1' }, 'account-key-v1:params');
        } else if (action === 'preserved') {
          matches = !!previous.result && current.result === previous.result && params.result.tag === 'fixture-unknown';
        }
      };
      return await new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve(matches);
        tx.onabort = () => reject(tx.error);
      });
    } finally { db.close(); }
  }, action);
}

test('两个标签页首次初始化、互读和刷新均沿用同一份主档和账号档密钥', async t => {
  const { context } = await isolated(t);
  const [a, b] = await Promise.all([start(context), start(context)]);
  await save(a, 19);
  await check(b, 19);
  await save(b, 52);
  await check(a, 52);
  await a.reload();
  await a.waitForFunction(() => window.V4AccountVault?.status().keyReady);
  await check(a, 52);
});

test('Worker 与主线程降级模式双向读写，错误的用途请求不会换钥', async t => {
  const { context } = await isolated(t);
  const a = await start(context);
  await save(a, 33);
  await a.close();
  const b = await start(context, true);
  await check(b, 33);
  assert.equal(await b.evaluate(async () => (await window.V4Vault.getKeyRaw({ tag: 'invalid' })) === null), true);
  await save(b, 95);
  await b.close();
  await check(await start(context), 95);
});

test('换错密钥时，预读、直接写入、页面上传和同步都保留原件，恢复密钥后可读', async t => {
  const { context, seed } = await isolated(t);
  const a = await start(context);
  await save(a, 47);
  await a.close();
  await modifyKeys(seed, 'foreign');
  const b = await start(context);
  const prevented = await b.evaluate(async localKey => {
    const account = window.DSHAccount;
    const original = localStorage.getItem(localKey);
    window.V4Vault.hydrate(JSON.stringify({ level: 999 }));
    for (let n = 0; n < 10; n++) await window.V4AccountVault.warmUp('zombie-survival', { level: 999 });
    const write = account.savePut('zombie-survival', 'main', { level: 999 }, { noServer: true });
    const push = await account.pushAll('zombie-survival');
    const sync = await account.syncNow('zombie-survival');
    const primary = JSON.parse(await window.V4Vault.decrypt(localStorage.getItem('fixture-primary')));
    window.V4Account.push();
    return [!write.ok, !push.ok, !sync.ok, original === localStorage.getItem(localKey), primary.level];
  }, localKey);
  assert.deepEqual(prevented, [true, true, true, true, 47]);
  await b.waitForFunction(() => document.body.textContent.includes('已保留原件'));
  await b.close();
  await modifyKeys(seed, 'restore');
  await check(await start(context), 47);
});

test('无法识别的旧密钥参数保留原样，主档仍能独立读取', async t => {
  const { context, seed } = await isolated(t);
  const a = await start(context);
  await save(a, 81);
  await a.close();
  await modifyKeys(seed, 'unknown-tag');
  const b = await start(context, false, false);
  assert.deepEqual(await b.evaluate(async () => {
    const v = window.V4Vault;
    await window.V4AccountVault.warmUp('zombie-survival');
    return [window.V4AccountVault.status().keyReady, !await v.getKeyRaw({ tag: 'account-save-v1' }),
      JSON.parse(await v.decrypt(localStorage.getItem('fixture-primary'))).level];
  }), [false, true, 81]);
  assert.equal(await modifyKeys(seed, 'preserved'), true);
  await b.close();
  await modifyKeys(seed, 'restore');
  await check(await start(context, true), 81);
});

test('升级早期可导出主档密钥后，旧主档可读，账号密钥字节保持一致', async t => {
  const { context, seed } = await isolated(t);
  await seed.evaluate(async () => {
    const legacy = await crypto.subtle.importKey('raw', new Uint8Array(32).fill(17),
      'AES-GCM', true, ['encrypt', 'decrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, legacy,
      new TextEncoder().encode(JSON.stringify({ level: 29 })));
    const encode = data => btoa(String.fromCharCode(...new Uint8Array(data)));
    localStorage.setItem('fixture-primary', 'ZSV1:' + encode(iv) + ':' + encode(encrypted));
    const open = indexedDB.open('zsv-vault', 1);
    await new Promise((resolve, reject) => {
      open.onupgradeneeded = () => open.result.createObjectStore('keys').put(legacy, 'save-key-v1');
      open.onsuccess = () => { open.result.close(); resolve(); };
      open.onerror = () => reject(open.error);
    });
  });
  const a = await start(context);
  assert.deepEqual(await a.evaluate(async () => {
    const vault = window.V4Vault;
    const primary = JSON.parse(await vault.decrypt(localStorage.getItem('fixture-primary')));
    const same = await vault.getKeyRaw({ tag: 'account-save-v1' }) === btoa(String.fromCharCode(17).repeat(32));
    const open = indexedDB.open('zsv-vault');
    const exported = await new Promise((resolve, reject) => {
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const req = open.result.transaction('keys').objectStore('keys').get('save-key-v1');
        req.onsuccess = () => resolve(req.result.extractable);
        req.onerror = () => reject(req.error);
        open.result.close();
      };
    });
    return [primary.level, same, exported];
  }), [29, true, false]);
  await save(a, 62);
  await a.close();
  await check(await start(context, true), 62);
});

async function gameSave(page, day) {
  return page.evaluate(async day => {
    window.S.day = day;
    window.saveGame(true);
    return window.V4Vault.flush();
  }, day);
}

test('主档解不开时，手动保存与自动保存不会覆盖原件，确认回滚仍可恢复', async t => {
  const { context } = await isolated(t);
  const a = await start(context);
  assert.equal(await gameSave(a, 11), true);
  assert.equal(await gameSave(a, 18), true);
  await a.evaluate(() => {
    localStorage.setItem('zombie_survival_save_v2', 'ZSV1:damaged');
  });
  await a.close();
  const b = await start(context);
  await b.waitForFunction(() => window.S.day === 11);
  const result = await b.evaluate(async () => {
    const v = window.V4Vault, key = window.SAVE_KEY;
    const backup = localStorage.getItem(key + '.bak');
    window.autosave();
    const auto = await v.flush();
    window.saveGame();
    const manual = await v.flush();
    return { auto, manual, original: localStorage.getItem(key) === 'ZSV1:damaged',
      keptBackup: backup === localStorage.getItem(key + '.bak') };
  });
  assert.deepEqual(result, { auto: false, manual: false, original: true, keptBackup: true });
  await b.evaluate(() => window.restoreBackup());
  await b.locator('#bak-go').click();
  await b.waitForFunction(() => localStorage.getItem(window.SAVE_KEY) !== 'ZSV1:damaged');
  await b.reload();
  await b.waitForFunction(() => window.V4Vault?.status().ready);
  assert.equal(await b.evaluate(() => window.S.day), 11);
});

test('写入被拒绝不会自动上传或把失败的进度变成上一份备份', async t => {
  const { context } = await isolated(t);
  const a = await start(context);
  assert.equal(await gameSave(a, 17), true);
  await a.evaluate(() => {
    window.V4Account.toggleAuto();
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key === window.SAVE_KEY) throw new DOMException('fixture', 'QuotaExceededError');
      return set.call(this, key, value);
    };
    window.fixtureRestore = () => {
      Storage.prototype.setItem = set;
    };
  });
  assert.equal(await gameSave(a, 24), false);
  const checked = await a.evaluate(async () => {
    window.fixtureRestore();
    // Let the real 8-second debounce expire. No upload, even with storage working again.
    await new Promise(resolve => setTimeout(resolve, 8400));
    return { account: !!window.DSHAccount.saveGet('zombie-survival', 'main'),
      disk: JSON.parse(await window.V4Vault.decrypt(localStorage.getItem(window.SAVE_KEY))).day };
  });
  assert.deepEqual(checked, { account: false, disk: 17 });
  assert.equal(await gameSave(a, 32), true);
  assert.equal(await a.evaluate(async () => JSON.parse(await window.V4Vault.loadBackup()).day), 17);
  await a.evaluate(() => { window.S.day = 87; });
  await a.waitForFunction(() => window.DSHAccount.saveGet('zombie-survival', 'main')?.day === 32,
    null, { timeout: 14000 });
  assert.equal(await a.evaluate(() => window.S.day), 87);
});

test('两个标签页同时保存时只接受一份，失败的页面重新载入后可继续保存', async t => {
  const { context } = await isolated(t);
  const [a, b] = await Promise.all([start(context), start(context)]);
  const attempts = await Promise.all([gameSave(a, 3), gameSave(b, 4)]);
  assert.equal(attempts.filter(Boolean).length, 1);
  const stale = attempts[0] ? b : a;
  await stale.reload();
  await stale.waitForFunction(() => window.V4Vault?.status().ready);
  assert.equal(await stale.evaluate(() => window.S.day), attempts[0] ? 3 : 4);
  assert.equal(await gameSave(stale, 5), true);
});

test('旧版主档明文原地迁移，刷新后仍能继续保存', async t => {
  const { context } = await isolated(t);
  const first = await start(context);
  await first.evaluate(() => {
    window.S.day = 29;
    localStorage.setItem(window.SAVE_KEY, JSON.stringify(window.S));
  });
  await first.close();
  const second = await start(context);
  assert.deepEqual(await second.evaluate(() => [window.S.day,
    localStorage.getItem(window.SAVE_KEY).startsWith('ZSV1:')]), [29, true]);
  assert.equal(await gameSave(second, 30), true);
  const third = await start(context, true);
  assert.equal(await third.evaluate(() => window.S.day), 30);
});

test('另一标签页的新进度不会被旧标签页下一次自动保存覆盖', async t => {
  const { context } = await isolated(t);
  const a = await start(context);
  assert.equal(await gameSave(a, 8), true);
  const b = await start(context);
  assert.equal(await b.evaluate(() => window.S.day), 8);
  assert.equal(await gameSave(a, 18), true);
  assert.equal(await gameSave(b, 9), false);
  const newest = await start(context);
  assert.equal(await newest.evaluate(() => window.S.day), 18);
});

test('开发预览参数不会清空已有主档', async t => {
  const { context } = await isolated(t);
  const page = await start(context);
  assert.equal(await gameSave(page, 12), true);
  await page.goto(gamePage + '?dev=fresh');
  await page.waitForFunction(() => window.V4Vault?.status().ready && window.DEV);
  assert.equal(await page.evaluate(() => window.S.day), 12);
});
