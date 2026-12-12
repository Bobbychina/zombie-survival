import { beginOperation, cfg, fetchTimeout, serverMode } from './worker.js';
import { siteText, staleAccount } from './messages.js';

// GitHub 设备码登录和中继通道。
var relayOk = null;                                      // 中继可达性缓存（设备码要用）

const GH_TOKEN_URL = 'https://github.com/login/oauth/access_token';
/** 配了中继（Cloudflare Worker，见 tools/oauth-relay-worker.js）就把这两个端点改成走中继 */
function ghUrl(url) {
  var relay = String((cfg().github.relay) || '').replace(/\/+$/, '');
  if (!relay) return url;
  var map = {};
  map[GH_TOKEN_URL] = relay + '/oauth/access_token';
  map['https://github.com/login/device/code'] = relay + '/login/device/code';
  return map[url] || url;
}
function ghCandidates(url, relayAlive) {
  var direct = url, viaRelay = ghUrl(url);
  if (viaRelay === direct) return [direct];
  /* 中继已知不可达就别先撞它（会让每次请求白等一个超时） */
  return relayAlive === false ? [direct] : [viaRelay, direct];
}
/** 中继可达性：探一次并缓存（OPTIONS 不打业务接口，4s 超时） */
async function relayAlive(relay) {
  if (relayOk !== null) return relayOk;
  try {
    var r = await fetchTimeout(relay + '/login/device/code', { method: 'OPTIONS', cache: 'no-store' }, 4000);
    relayOk = r.status >= 200 && r.status < 500;          // 有响应就算活着（内容对不对由业务请求管）
  } catch (e) { relayOk = false; }
  return relayOk;
}
async function relayProbeUsed() {
  var relay = String((cfg().github.relay) || '').replace(/\/+$/, '');
  return relay ? relayAlive(relay) : false;
}
async function ghPost(url, body, mode) {
  var headers = { Accept: 'application/json' };
  var payload;
  if (mode === 'form') {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    payload = new URLSearchParams(body).toString();
  } else {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  var r = await fetchTimeout(url, { method: 'POST', headers: headers, body: payload }, 9000);
  var text = await r.text();    var json = null;
  try { json = JSON.parse(text); } catch (e) { json = { raw: String(text).slice(0, 120) }; }
  return { status: r.status, ok: r.ok, json: json };
}
function why(e) {
  if (!e) return siteText("account.unknown","未知");
  if (e.name === 'TypeError') return siteText("arcade.copy.bd8cdd5cd5f8","CORS/网络被挡(TypeError)");
  return (e.name || 'Error') + ': ' + (e.message || '');
}
/** M23：GitHub 设备码流程（绑定与登录共用；finish(token, extra) 决定把令牌交给谁）。
 *  云模式：整条流程在 Worker 里跑，前端只拿到 9 位码；本机模式：先 form 再 json 直连。 */
async function githubDeviceFlow(Account, onCode, finish) {
  const operation = beginOperation();
  var c = cfg().github;
  if (!c.clientId) return { ok: false, err: siteText("arcade.copy.6ef462914b84","还没配 GitHub client_id（见 /games/auth-config.js）") };

  if (serverMode()) {
    var start = await operation.request('/api/gh/device/start', { method: 'POST', body: { client_id: c.clientId } });
    if (!start.ok) return { ok: false, err: siteText("arcade.copy.47854837e994","拿设备码失败：") + start.err };
    if (onCode) onCode({ user_code: start.data.user_code, verification_uri: start.data.verification_uri, expires_in: start.data.expires_in });
    var deadline = Date.now() + Math.min(start.data.expires_in || 900, 900) * 1000;
    var wait = Math.max(3, start.data.interval || 5) * 1000;
    while (Date.now() < deadline) {
      await new Promise(function (s) { setTimeout(s, wait); });
      var p = await operation.request('/api/gh/device/poll', { method: 'POST' });
      if (p.ok && p.data && p.data.ok) return Account._bindServerGithub(p.data);
      if (!p.ok) return { ok: false, err: siteText("arcade.copy.9446a3b3202b","设备码失败：") + p.err };
      if (p.ok && p.data && !p.data.pending) return { ok: false, err: siteText("arcade.copy.11a1cb187fa5","设备码没被授权") };
    }
    return { ok: false, err: siteText("arcade.copy.333b8e830274","设备码超时（重新发起即可）") };
  }

  /* M23.1：设备码在浏览器里**必须**经过中继（GitHub 的换 token 接口不给跨域头）。
     中继不可达时不要白等：先快速探一下，直接给一条能走的路（令牌码），而不是让 UI 转圈。 */
  var relay = String(cfg().github.relay || '').replace(/\/+$/, '');
  if (relay && !(await relayAlive(relay))) {
    return {
      ok: false,
      err: siteText("arcade.copy.0a875e2ef352","设备码这条路要经过中继（") + relay + siteText("arcade.copy.951191f35f75","），但当前网络连不上它（可能是网络/DNS 屏蔽或中继没部署）——改用「🔑 令牌码」只要 3 步；换个网络再点设备码也行"),
      tried: [siteText("arcade.copy.d1e88fb074e9","relay 可达性检查失败")],
    };
  }

  var dc = await ghTokenWithFallback({ client_id: c.clientId, scope: c.scope }, 'https://github.com/login/device/code');
  var r = dc.data || {};
  if (!r.device_code) return { ok: false, err: siteText("arcade.copy.47854837e994","拿设备码失败：") + (r.error || siteText("arcade.copy.ffa8c6f0b661","网络/CORS 受限")) + siteText("arcade.copy.c82c6517dd3f","（尝试记录：") + dc.tried.join(' ｜ ') + '）', tried: dc.tried };
  if (onCode) onCode({ user_code: r.user_code, verification_uri: r.verification_uri, expires_in: r.expires_in });
  var dl2 = Date.now() + Math.min(r.expires_in || 900, 900) * 1000;
  while (Date.now() < dl2) {
    await new Promise(function (s) { setTimeout(s, (r.interval || 5) * 1000); });
    var t = await ghTokenWithFallback({
      client_id: c.clientId, device_code: r.device_code,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    });
    var tj = t.data || {};
    if (!operation.current()) return staleAccount();
    if (tj.access_token) return finish(tj.access_token, ghTokenExtra(tj));
    if (tj.error && tj.error !== 'authorization_pending' && tj.error !== 'slow_down') {
      return { ok: false, err: siteText("arcade.copy.9446a3b3202b","设备码失败：") + (tj.error_description || tj.error) + '（' + t.tried.join(' ｜ ') + '）' };
    }
    if (!t.data) return { ok: false, err: siteText("arcade.copy.32a4efa9579c","设备码轮询被挡：") + t.tried.join(' ｜ ') };
  }
  return { ok: false, err: siteText("arcade.copy.333b8e830274","设备码超时（重新发起即可）") };
}

/** 依次用 form / json（并在配了中继时先走中继）POST；返回 {data, tried, mode} */
async function ghTokenWithFallback(body, url) {
  var tried = [];
  var targets = ghCandidates(url || GH_TOKEN_URL, await relayProbeUsed());
  var modes = ['form', 'json'];
  for (var t = 0; t < targets.length; t++) {
    var label = targets.length > 1 && t === 0 ? 'relay' : 'direct';
    for (var i = 0; i < modes.length; i++) {
      try {
        var res = await ghPost(targets[t], body, modes[i]);
        if (res.json && (res.json.access_token || res.json.error || res.json.device_code)) {
          tried.push(label + '/' + modes[i] + ' → HTTP ' + res.status + (res.json.error ? ' (' + res.json.error + ')' : ' ✓'));
          return { data: res.json, tried: tried, mode: label + '/' + modes[i], status: res.status };
        }
        tried.push(label + '/' + modes[i] + ' → HTTP ' + res.status + siteText("arcade.copy.9c997f1e6ec9"," 响应无法解析"));
      } catch (e) {
        tried.push(label + '/' + modes[i] + ' → ' + why(e));
      }
    }
  }
  return { data: null, tried: tried };
}
/** 用假 code 空跑一遍，看浏览器到底能不能读到 GitHub 的响应（用户点一下就出结论） */
async function probeGitHubChannel() {
  var c = cfg().github;
  var rows = [];
  var cases = [
    { name: siteText("arcade.copy.9ce7b4213d7c","form 换 token（不触发预检）"), run: function () { return ghPost(ghUrl(GH_TOKEN_URL), { client_id: c.clientId, code: 'diagnostic', code_verifier: 'v'.repeat(43), redirect_uri: cfg().redirect }, 'form'); } },
    { name: siteText("arcade.copy.68b42679451b","json 换 token（触发预检）"), run: function () { return ghPost(ghUrl(GH_TOKEN_URL), { client_id: c.clientId, code: 'diagnostic', code_verifier: 'v'.repeat(43), redirect_uri: cfg().redirect }, 'json'); } },
    { name: siteText("arcade.copy.e38e8acf01e2","form 申请设备码"), run: function () { return ghPost(ghUrl('https://github.com/login/device/code'), { client_id: c.clientId, scope: c.scope }, 'form'); } },
    { name: siteText("arcade.copy.fb987b93f260","读取 api.github.com/user"), run: function () { return fetch('https://api.github.com/user', { headers: { Accept: 'application/vnd.github+json' } }).then(function (r) { return { status: r.status, ok: r.ok, json: { note: siteText("arcade.copy.6c32fe99c243","匿名请求（401 也算跨域正常）") } }; }); } },
  ];
  for (var i = 0; i < cases.length; i++) {
    try {
      var r = await cases[i].run();
      rows.push({ name: cases[i].name, ok: true, status: r.status, body: JSON.stringify(r.json).slice(0, 160) });
    } catch (e) {
      rows.push({ name: cases[i].name, ok: false, status: 0, body: why(e) });
    }
  }
  return rows;
}

/** GitHub 的 token 响应在「Expire user access tokens」开启时会多带 refresh_token / expires_in，
    这里把过期时间换算成本地时间戳存下来；没开就是空对象（长期令牌）。 */
function ghTokenExtra(t) {
  if (!t || !t.refresh_token) return {};
  return { refresh: t.refresh_token, exp: Date.now() + (t.expires_in || 28800) * 1000 - 60000 };
}

export { ghTokenExtra, ghTokenWithFallback, githubDeviceFlow, probeGitHubChannel };
