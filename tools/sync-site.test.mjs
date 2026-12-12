import { bundleAccount, inlineAccount } from './account-script.mjs';
// Exercise the real sync command against a tiny disposable site.
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'game-sync-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const site = join(root, 'portal');
  for (const path of ['tools', 'docs', 'src/account', 'portal/.git', 'portal/tools', 'portal/games/zombie-survival']) {
    mkdirSync(join(root, path), { recursive: true });
  }
  const tool = join(root, 'tools/sync-site.mjs');
  copyFileSync(new URL('./sync-site.mjs', import.meta.url), tool);
  const helper = new URL('./account-script.mjs', import.meta.url).href;
  writeFileSync(join(root, 'tools/account-script.mjs'), 'export * from ' + JSON.stringify(helper));
  writeFileSync(join(site, 'tools/site-shell.mjs'), 'export function injectSiteAuth(html) { return html; }');
  writeFileSync(join(root, 'src/account/api.js'), 'export const api = {siteSignIn: true, serverSavePut: true};');
  writeFileSync(join(root, 'src/account/account.js'), "import { api } from './api.js'; window.DSHAccount = api;");
  const source = await bundleAccount(root);
  const page = join(root, 'docs/index.html');
  writeFileSync(page, '<head>' + inlineAccount(source) + '</head><body>updated</body>');
  const game = join(site, 'games/zombie-survival/index.html'), account = join(site, 'games/account.js');
  writeFileSync(game, 'previous');
  const run = (...args) => spawnSync(process.execPath, [tool, ...args], {
    cwd: root, encoding: 'utf8', env: { ...process.env, DSH_PAGES_REPO: site },
  });
  return { root, source, game, account, run, page };
}
test('a newer shared library stops the game sync before either file changes', async t => {
  const { run, account, game, source } = await fixture(t);
  const newer = source + '// site update\n';
  writeFileSync(account, newer);
  for (const args of [[], ['--check']]) {
    const result = run(...args);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /共享账号库/);
    assert.equal(readFileSync(game, 'utf8'), 'previous');
    assert.equal(readFileSync(account, 'utf8'), newer);
  }
});
test('check is read-only, a successful sync updates only the game, CRLF is preserved', async t => {
  const { run, account, game, source } = await fixture(t);
  const target = source.replaceAll('\n','\r\n');
  writeFileSync(account, target);
  assert.equal(run('--check').status, 1);
  assert.equal(readFileSync(game, 'utf8'), 'previous');
  const sync = run();
  assert.equal(sync.status, 0, sync.stderr);
  const html = readFileSync(game,'utf8');
  assert.match(html, /updated/);
  assert.ok(html.includes('<script src="/games/account.js"></script>'));
  assert.ok(!html.includes('serverSavePut:'));
  assert.equal(run('--check').status, 0);
  assert.equal(readFileSync(account,'utf8'), target);
});

test('refuse stale offline libraries, duplicate libraries and old bundles before writing', async t => {
  const { run, account, game, source, page } = await fixture(t);
  writeFileSync(account, source);
  for (const snippet of ['', inlineAccount(source+'// changed'), inlineAccount(source).repeat(2)]) {
    writeFileSync(page, '<head>' + snippet + '</head>');
    assert.notEqual(run().status, 0);
    assert.equal(readFileSync(game, 'utf8'), 'previous');
  }
});

test('a change in an imported module invalidates an older page and portal copy', async t => {
  const { root, run, account, game, source } = await fixture(t);
  writeFileSync(account, source);
  const part = join(root, 'src/account/api.js');
  writeFileSync(part, readFileSync(part, 'utf8').replace('siteSignIn: true', 'siteSignIn: false'));
  assert.match(run().stderr, /共享账号库/);
  assert.equal(readFileSync(account, 'utf8'), source);
  writeFileSync(account, await bundleAccount(root));
  assert.match(run().stderr, /离线构建/);
  assert.equal(readFileSync(game, 'utf8'), 'previous');
});

test('unresolved imports cannot silently become browser globals', async t => {
  const { root } = await fixture(t);
  writeFileSync(join(root, 'src/account/account.js'), "import missing from 'no-such-dependency'; window.DSHAccount = missing;");
  await assert.rejects(bundleAccount(root), /no-such-dependency/);
});
