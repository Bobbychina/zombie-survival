// Both the offline file and the portal run the same classic script.
import { dirname, resolve } from 'node:path';
import { rollup } from 'rollup';

export async function bundleAccount(root) {
  const bundle = await rollup({
    input: resolve(root, 'src/account/account.js'),
    onwarn(warning) { throw new Error(warning.message); },
  });
  try {
    const { output } = await bundle.generate({
      format: 'iife',
      banner: '// Generated from zombieSurvival/src/account/. Edit those modules and run npm run build:account.',
    });
    const [script] = output;
    if (output.length !== 1 || script.type !== 'chunk' || script.imports.length || script.dynamicImports.length) {
      throw Error('账号库必须能在离线页面独立运行。');
    }
    return script.code.replace(/\r\n/g, '\n');
  } finally {
    await bundle.close();
  }
}

export function inlineAccount(source) {
  // The source contains script tags in usage comments.
  const safe = source.replace(/\r\n/g, '\n').replace(/<\/script/gi, match => '<\\/' + match.slice(2));
  return '<script data-zsv-account>\n' + safe + '\n</script>';
}

export function accountPlugin() {
  return {
    name: 'standalone-account',
    transformIndexHtml: {
      order: 'post',
      async handler(html, context) {
        const script = inlineAccount(await bundleAccount(dirname(context.filename)));
        if (!html.includes('</head>')) throw Error('Missing head in game template');
        return html.replace('</head>', () => script + '\n</head>');
      },
    },
  };
}

export function usePortalAccount(html, source) {
  const clean = html.replace(/\r\n/g, '\n');
  const inline = inlineAccount(source);
  if (clean.split('<script data-zsv-account>').length !== 2 || !clean.includes(inline) ||
      /<script\b[^>]*src=["']\/games\/account\.js/i.test(clean.replace(inline, ''))) {
    throw Error('离线构建缺少唯一且匹配的账号库，请先重新构建游戏。');
  }
  return clean.replace(inline, '<script src="/games/account.js"></script>');
}
