/* 将单文件游戏同步到主站。共享账号库由两个项目单独核对。
   设置 DSH_PAGES_REPO 指向主站工作区，运行 node tools/sync-site.mjs。
   --check 仅比较内容。同步前先 npm run build。

   ⚠️ 发布源必须是**已入库的那份** `docs/index.html`（build 会同时写 dist/ 与 docs/）：
   `dist/` 是工作目录，同仓别的会话一跑 `npm run build` 就被覆盖 —— 这里读 dist 曾经把
   **别人**的产物发上线过（M45）。现在两份不一致时会打印告警 + 两边指纹，方便当场发现。 */
import { bundleAccount, usePortalAccount } from './account-script.mjs';
import { mkdir, stat, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const check = process.argv.includes('--check');
const pages = process.env.DSH_PAGES_REPO;
if (!pages) throw Error('[sync-site] 请用 DSH_PAGES_REPO 明确指定要更新的主站工作区。');
const docsSrc = join(root, 'docs', 'index.html');        // 发布源：已入库的单文件产物
const distSrc = join(root, 'dist', 'index.html');        // 工作目录产物（可能被别的会话覆盖）
const acctSrc = join(root, 'src', 'account');
const gameDst = join(pages, 'games', 'zombie-survival', 'index.html');
const acctDst = join(pages, 'games', 'account.js');
// Protect newer portal integrations from being silently erased by a stale source.
const accountSource = await bundleAccount(root);
for (const api of ['siteSignIn:', 'serverSavePut:']) {
  if (!accountSource.includes(api)) throw new Error('[sync-site] 账号源副本缺少 ' + api + '，拒绝覆盖站点账号库');
}

const fp = async (p) => {
  try { const b = await readFile(p); return { size: b.length, hash: createHash('sha256').update(b).digest('hex').slice(0, 8) }; }
  catch { return null; }
};
const head = (o) => (o ? `${o.size} 字节 / ${o.hash}` : '(缺)');
const docsFp = await fp(docsSrc), distFp = await fp(distSrc);
const gameSrc = docsSrc;
if (!docsFp) {
  console.error('[sync-site] 还没有构建产物，先跑 npm run build');
  process.exit(1);
}
if (docsFp && distFp && docsFp.hash !== distFp.hash) {
  console.warn(`[sync-site] ⚠️ docs/index.html 与 dist/index.html 不一致（本次发 docs 那份）：docs=${head(docsFp)} dist=${head(distFp)}`);
  console.warn('             dist 里的多半是同仓别的会话刚构建的；确认要发的版本后再跑一次 npm run build。');
}
console.log(`[sync-site] 发布源：${gameSrc}（${head(docsFp ? docsFp : distFp)}）`);

try { await stat(join(pages, '.git')); }
catch (e) {
  console.error('[sync-site] 找不到主页仓库：' + pages);
  console.error('  用 DSH_PAGES_REPO=<bobbychina-pages 的路径> node tools/sync-site.mjs 指定。');
  process.exit(1);
}

// Check before any write. An unrelated game update must not replace a newer
// account library used by the whole site, even if both expose the same APIs.
async function existingText(file) {
  try { return await readFile(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function normalize(source) { return source?.replace(/\r\n/g, '\n'); }
const siteAccount = await existingText(acctDst);
if (normalize(siteAccount) !== normalize(accountSource)) {
  throw Error('[sync-site] 共享账号库缺失或两份内容有差异，游戏和账号均未改动。请先核对 ' +
    acctSrc + ' 与 ' + acctDst + '，将保留的改动合并到源码，执行 npm run build:account，再单独同步账号库。');
}

/* 游戏页也要能用"一键绑定"：把大厅的 auth-config.js 注进去。
   单文件产物本身保持自包含（离线也能玩），只是在线这份多引一个配置文件。
   注意别拿 "/games/auth-config.js" 当"是否已注入"的判据——那段路径字符串本来就出现在
   account.js 的报错文案里（bundle 里已经有了），会导致永远判定为"已注入"而跳过。 */
const TAG = '<script src="/games/auth-config.js"></script>';
/* 保留主站兼容脚本（/mac-block.js）：单文件产物是 build 出来的，
   每次同步都会覆盖游戏页，所以这条注入必须写在这儿，否则下一次同步就丢失兼容脚本。
   顺序有讲究：本脚本在解析期同步执行，而游戏自己的脚本是 defer / type=module（解析后才跑），
   所以放在 </head> 前就够了 —— 它一定先于游戏逻辑执行。 */
const MAC_TAG = '<script src="/mac-block.js"></script>';
/* 分享卡与摘要（OG）：单文件产物是构建出来的，这几行只能在同步时注入 —— 否则下次同步就丢。
   和 MAC_TAG 同理，先判重再插，保持幂等。 */
const OG_TAGS = [
  '<meta name="description" content="丧尸末日生存 v4.0 · 余烬：24×24 大世界、宝可梦式回合制战斗、营地/农业/季节/天气，活到第 100 天等救援。">',
  '<meta property="og:type" content="website">',
  '<meta property="og:title" content="丧尸末日生存 v4.0 · 余烬">',
  '<meta property="og:description" content="24×24 大世界 + 回合制战斗，单文件网页游戏，打开就玩。">',
  '<meta property="og:url" content="https://bobbycn.cc/games/zombie-survival/">',
  '<meta property="og:image" content="https://bobbycn.cc/og/home.png">',
  '<meta property="og:image:width" content="1200">',
  '<meta property="og:image:height" content="630">',
  '<meta name="twitter:card" content="summary_large_image">',
  '<meta name="twitter:image" content="https://bobbycn.cc/og/home.png">',
].join('\n');
const html = usePortalAccount(await readFile(gameSrc, 'utf8'), accountSource);
let injected = html.includes(TAG) ? html : html.replace('</head>', TAG + '\n</head>');
if (injected === html && !html.includes(TAG)) {
  console.error('[sync-site] 没找到 </head>，配置没能注入——手工检查一下 ' + gameSrc);
  process.exit(1);
}
if (!injected.includes(MAC_TAG)) injected = injected.replace('</head>', MAC_TAG + '\n</head>');
if (!injected.includes('og/home.png')) injected = injected.replace('</head>', OG_TAGS + '\n</head>');
const { injectSiteAuth } = await import(pathToFileURL(join(pages, 'tools', 'site-shell.mjs')).href);
const output = injectSiteAuth(injected);
const current = await existingText(gameDst);
if (normalize(current) === normalize(output)) {
  console.log('[sync-site] 游戏和共享账号库均已同步。');
} else if (check) {
  console.error('[sync-site] 游戏页面待同步。共享账号库一致。');
  process.exitCode = 1;
} else {
  await mkdir(dirname(gameDst), { recursive: true });
  const staged = gameDst + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(staged, output, { encoding: 'utf8', flag: 'wx' });
    if (await existingText(gameDst) !== current || await existingText(acctDst) !== siteAccount ||
        await bundleAccount(root) !== accountSource || usePortalAccount(await readFile(gameSrc, 'utf8'), accountSource) !== html) {
      throw Error('[sync-site] 目标文件在同步期间已改变，请检查最新内容。');
    }
    await rename(staged, gameDst);
  } finally {
    await unlink(staged).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
  console.log(`[sync-site] 已更新 ${gameDst}，保留共享账号库。`);
}
