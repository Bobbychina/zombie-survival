// Produce the reviewed portal input separately. The offline build remains one file.
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { bundleAccount } from './account-script.mjs';

const root = resolve(import.meta.dirname, '..');
const source = await bundleAccount(root);
const target = resolve(root, '.runtime/account.js');
const temp = target + '.' + randomUUID() + '.tmp';
await mkdir(resolve(root, '.runtime'), { recursive: true });
try {
  await writeFile(temp, source, { flag: 'wx' });
  await rename(temp, target);
} finally {
  await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
}
console.log('[build:account]', target);
