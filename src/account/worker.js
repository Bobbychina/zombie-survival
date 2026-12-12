import { activeSession, sameSession } from './storage.js';
import { changed, siteText, staleAccount, syncError } from './messages.js';

// 旧游戏厅 Worker 的配置、探测与请求。站点 OAuth 使用另外的 SDK。
/** 带超时的 fetch：中继/后端不可达时**不能让 UI 一直转**。
    实测（2026-09-14）：校园网把 `*.workers.dev` 整个解析到黑洞，fetch 会挂 20s+ 才失败，
    用户看到的就是"点了没反应"。所有外部请求一律走这个。 */
async function fetchTimeout(url, opts, ms) {
  var ctl = typeof AbortController === 'function' ? new AbortController() : null;
  var timer = setTimeout(function () { if (ctl) ctl.abort(); }, ms || 9000);
  try {
    return await fetch(url, Object.assign({}, opts || {}, ctl ? { signal: ctl.signal } : {}));
  } finally { clearTimeout(timer); }
}
function cfg() {
  var c = window.DSH_AUTH_CONFIG || {};
  return {
    api: String(c.api || '').replace(/\/+$/, ''),          // 云账号后端（Cloudflare Worker）；留空 = 纯本机账号
    /* 中继（Cloudflare Pages）：`*.workers.dev` 在部分网络被整段 DNS 黑洞，直连必然超时，
       中继那一跳在 Cloudflare 内网。默认沿用 leaderboard 用的 github.relay，也认顶层 relay。 */
    relay: String(c.relay || (c.github && c.github.relay) || '').replace(/\/+$/, ''),
    github: Object.assign({ clientId: '', scope: 'gist read:user' }, c.github || {}),
    microsoft: Object.assign({ clientId: '', tenant: 'common', scope: 'openid profile offline_access User.Read Files.ReadWrite.AppFolder' }, c.microsoft || {}),
    redirect: c.redirect || (location.origin + '/games/oauth-callback.html'),
  };
}
var apiOk = null;                                        // /api/health 的缓存结果
/** 配置里写的直连地址（展示用：告诉用户"云后端配了没有"） */
function configuredBase() { return cfg().api; }
/** 后端候选：中继优先（被黑洞的网络只有它能通），直连兜底。成功的那个记下来，后续不再重走失败的路。 */
var goodBase = '';
function bases() {
  if (goodBase) return [goodBase];
  var out = [], r = cfg().relay, a = cfg().api;
  if (r) out.push(r);
  if (a && out.indexOf(a) < 0) out.push(a);
  return out;
}
/** 当前实际用来发请求的地址；没有可用后端时返回 '' */
function apiBase() { return goodBase || bases()[0] || ''; }
/** 探测候选链，返回第一个 /api/health 通的地址（结果缓存；探测失败也缓存，不再骚扰） */
async function resolveBase(force) {
  if (!force && goodBase) return goodBase;
  if (!force && apiOk === false) return '';
  var list = bases();
  for (var i = 0; i < list.length; i++) {
    try {
      var r = await fetchTimeout(list[i] + '/api/health', { cache: 'no-store' }, 5000);
      var b = await r.json();
      /* kv 没绑定 = 后端还没配好：对访客当作"没有云后端"处理，自动退回本机模式，
         而不是让每个注册的人都撞一次 503（运维提示留在控制台给站长看）。 */
      if (r.ok && b && b.ok && b.kv !== false) {
        goodBase = list[i];
        apiOk = true;
        if (b.pepper === 'default') console.warn(siteText("arcade.copy.601ed6817498","[account] 云后端还没设 DSH_PEPPER（口令二次哈希/令牌加密都在用默认值），建议尽快补上"));
        return goodBase;
      }
      if (r.ok && b && b.ok && b.kv === false) {
        console.warn(siteText("arcade.copy.5a254f371d03","[account] 云后端已部署但没绑 KV（Settings → Bindings → DSH_KV），暂时按本机模式运行"));
      }
    } catch (e) { /* 这个候选不通，试下一个 */ }
  }
  apiOk = false;
  return '';
}
/** 云后端可用吗（只探一次，失败也不再骚扰）。带 5s 超时：不可达时不能把"注册"按钮卡住 */
async function apiAvailable() {
  if (!bases().length) return false;
  return !!(await resolveBase());
}
/** 调云后端：统一错误话术，网络失败单独标出来（便于 UI 说"离线"） */
async function api(path, opt) {
  opt = opt || {};
  var tok = serverToken();
  var base = await resolveBase();
  if (opt.owner && !opt.owner.current()) return staleAccount();
  if (opt.guard) opt.guard();
  if (!base) return { ok: false, err: siteText("arcade.copy.0ba273802c36","连不上云后端（离线？）"), offline: true };
  try {
    var r = await fetchTimeout(base + path, {
      method: opt.method || 'GET',
      headers: Object.assign({ Accept: 'application/json' },
        opt.body ? { 'Content-Type': 'application/json' } : {},
        (opt.token || tok) ? { Authorization: 'Bearer ' + (opt.token || tok) } : {}),
      body: opt.body ? JSON.stringify(opt.body) : undefined,
    }, 10000);
    var text = await r.text();
    var data = null; try { data = text ? JSON.parse(text) : null; } catch (e) { data = { raw: text }; }
    if (!r.ok) return { ok: false, status: r.status, err: window.I18N ? window.I18N.error(data,r.status) : (data && (data.message || data.error)) || ('HTTP ' + r.status), data: data, offline: false };
    return { ok: true, status: r.status, data: data };
  } catch (e) {
    return { ok: false, err: siteText("arcade.copy.0ba273802c36","连不上云后端（离线？）"), offline: true };
  }
}
// Keep login, derivation, provider consent and the eventual write in one session.
// Check again after discovery, before sending a request, and after the response.
export function beginOperation() {
  const session = activeSession();
  const current = () => sameSession(session);
  const owner = { current };
  async function request(path, options) {
    if (!current()) return staleAccount();
    const response = await api(path, { ...options, owner });
    return current() ? response : staleAccount();
  }
  return { current, request, session };
}

function serverToken() {
  return String(activeSession()?.token || '');
}

// A 200 HTML page, a network error and an explicit refusal must all preserve local data.
export async function confirmedPost(path, body, stillCurrent) {
  try {
    const response = await api(path, {
      method: 'POST', body,
      guard() { if (!stillCurrent()) throw Error(staleAccount().err); },
    });
    if (!response.ok || response.data?.ok !== true) {
      return { ok: false, err: response.err || siteText('games.account.unconfirmed', '服务器未确认操作，已保留本机记录。') };
    }
    return response;
  } catch (error) {
    return { ok: false, err: error.message || syncError() };
  }
}

const serverMode = () => !!serverToken();

function checked(response) {
  if (!response.ok) {
    var error = Error(response.status === 409 ? changed() : response.err || syncError());
    error.status = response.status;
    throw error;
  }
  return response.data;
}

export { api, apiAvailable, apiBase, cfg, checked, configuredBase, fetchTimeout, serverMode, serverToken };
