// Vite builds the typed Worker into the HTML in memory, without rewriting src/.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');

function runStep(step, args) {
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' });
  if (result.error || result.status !== 0) throw new Error('[build] ' + step + ' 失败，停止构建', { cause: result.error });
}

runStep('tsc', [resolve(root, 'node_modules/typescript/bin/tsc'), '--noEmit']);
const { build } = await import('vite');
await build({ root });
runStep('postbuild', ['tools/postbuild.mjs']);
