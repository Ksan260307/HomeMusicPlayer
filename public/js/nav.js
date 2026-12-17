// ハッシュルーティングの小さなヘルパー
export function go(hash) {
  if (location.hash !== hash) location.hash = hash;
}

export function parseRoute() {
  const raw = location.hash.replace(/^#/, '') || '';
  const [pathPart, query = ''] = raw.split('?');
  const parts = pathPart.split('/').filter(Boolean).map((p) => decodeURIComponent(p));
  return { name: parts[0] || '', arg: parts[1] || '', rest: parts.slice(1), params: new URLSearchParams(query), raw };
}

export const enc = encodeURIComponent;

// ------------------------------------------------------------ 画面の「戻る / 進む」
// ブラウザは履歴の位置を教えてくれないので、各履歴に通し番号 (history.state.idx) を付けて
// 「戻れるか・進めるか」を自分で管理する。アプリ風ウィンドウには戻る/進むボタンがないため。
const MAX_KEY = 'hmp-nav-max';
let cur = 0;
let max = 0;
// 直前の画面遷移の種類: load（読み込み・再読み込み） / push（新しい画面） / traverse（戻る・進む）
let lastNav = 'load';
const listeners = new Set();

function notify() {
  try {
    sessionStorage.setItem(MAX_KEY, String(max));
  } catch {
    /* 無視 */
  }
  listeners.forEach((fn) => fn());
}

function stamp() {
  history.replaceState({ idx: cur }, '');
}

function sync() {
  const idx = history.state?.idx;
  if (typeof idx === 'number') {
    if (idx !== cur) {
      cur = idx;
      lastNav = 'traverse';
    }
    if (cur > max) max = cur;
  } else {
    // 番号のない履歴 = いま新しく積まれた画面
    cur += 1;
    max = cur;
    lastNav = 'push';
    stamp();
  }
  notify();
}

(function initHistory() {
  const idx = history.state?.idx;
  if (typeof idx === 'number') {
    cur = idx;
    max = Math.max(idx, Number(sessionStorage.getItem(MAX_KEY)) || 0);
  } else {
    cur = 0;
    max = 0;
    stamp();
  }
  // ハッシュの変更では popstate と hashchange の両方が来るが、sync は何度呼んでも同じ結果になる
  window.addEventListener('popstate', sync);
  window.addEventListener('hashchange', sync);
})();

/** いまの履歴の番号と、そこへ来た方法 */
export const navInfo = () => ({ index: cur, type: lastNav });

export const canGoBack = () => cur > 0;
export const canGoForward = () => cur < max;

export function onNavChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** 履歴を増やさずに URL を置き換える（履歴の番号は保つ） */
export function replaceHash(url) {
  history.replaceState({ idx: cur }, '', url);
}

/** 履歴を 1 つ積む（hashchange は発生しない） */
export function pushHash(url) {
  cur += 1;
  max = cur;
  lastNav = 'push';
  history.pushState({ idx: cur }, '', url);
  notify();
}

/** 戻れないとき（直接開いた画面など）は fallback へ移動する */
export function goBack(fallback) {
  if (canGoBack()) history.back();
  else if (fallback) go(fallback);
}
