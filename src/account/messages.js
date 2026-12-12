// 站点提供词典，独立游戏保留中文提示。
function siteText(key, fallback) { return window.I18N ? window.I18N.t(key) : fallback; }

function changed() { return siteText("games.saves.changed","账号、存储位置或存档版本已变化，请重新查看列表。"); }
function syncError() { return siteText("cloud.copy.336e8460fd28","同步失败"); }

export { changed, siteText, syncError };

export function staleAccount() {
  return { ok: false, err: siteText('games.account.changed', '账号或关联记录已变化，请重新打开账号面板。') };
}

export function localFailure(err, remote) {
  return { ok: false, err: remote
    ? siteText('games.account.remoteOnly', '服务器已处理请求，但本机记录未清除。请检查账号和存档。') : err };
}
