import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, openSync, closeSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

function fixture(t, tscExit, postExit, viteFails = false) {
  const root = mkdtempSync(join(tmpdir(), 'zombie-build-audit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['tools', 'src/v4', 'node_modules/typescript/bin', 'node_modules/vite']) mkdirSync(join(root, dir), { recursive: true });
  copyFileSync(new URL('./build.mjs', import.meta.url), join(root, 'tools/build.mjs'));
  const placeholder = "export { default as VaultWorker } from './vault-worker.ts?worker&inline';\n";
  writeFileSync(join(root, 'src/v4/vault-worker-src.ts'), placeholder);
  writeFileSync(join(root, 'src/v4/vault-worker.ts'), 'const typed: number = 1;');
  writeFileSync(join(root, 'node_modules/typescript/bin/tsc'), `process.exit(${tscExit});`);
  writeFileSync(join(root, 'node_modules/vite/package.json'), JSON.stringify({ type: 'module', exports: './index.js' }));
  writeFileSync(join(root, 'node_modules/vite/index.js'), [
    "import { copyFileSync } from 'node:fs';",
    "export async function build() { copyFileSync('src/v4/vault-worker-src.ts', 'at-build.ts');",
    viteFails ? "throw Error('worker build failed');" : "",
    "}",
  ].join('\n'));
  writeFileSync(join(root, 'tools/postbuild.mjs'), `process.exit(${postExit});`);
  const fd = openSync(join(root, 'build.log'), 'w');
  let result;
  try { result = spawnSync(process.execPath, ['tools/build.mjs'], { cwd: root, stdio: ['ignore', fd, fd] }); }
  finally { closeSync(fd); }
  return { root, result, placeholder };
}
test('typecheck failure stops before Vite and preserves the source', t => {
  const f = fixture(t, 1, 0);
  assert.notEqual(f.result.status, 0);
  assert.match(readFileSync(join(f.root, 'build.log'), 'utf8'), /tsc 失败/);
  assert.equal(existsSync(join(f.root, 'at-build.ts')), false);
  assert.equal(readFileSync(join(f.root, 'src/v4/vault-worker-src.ts'), 'utf8'), f.placeholder);
});
test('postbuild failure is reported without modifying the module at any stage', t => {
  const f = fixture(t, 0, 1);
  assert.notEqual(f.result.status, 0);
  assert.match(readFileSync(join(f.root, 'build.log'), 'utf8'), /postbuild 失败/);
  assert.equal(readFileSync(join(f.root, 'at-build.ts'), 'utf8'), f.placeholder);
  assert.equal(readFileSync(join(f.root, 'src/v4/vault-worker-src.ts'), 'utf8'), f.placeholder);
});
test('a failed Vite Worker build leaves the original module untouched', t => {
  const f = fixture(t, 0, 0, true);
  assert.notEqual(f.result.status, 0);
  assert.match(readFileSync(join(f.root, 'build.log'), 'utf8'), /worker build failed/);
  assert.equal(readFileSync(join(f.root, 'src/v4/vault-worker-src.ts'), 'utf8'), f.placeholder);
});
