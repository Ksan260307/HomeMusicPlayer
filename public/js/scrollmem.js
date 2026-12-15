// スクロール位置の記憶
//  - 戻る / 進む / 再読み込み: その履歴を見ていたときの位置に戻す（履歴の番号ごと、タブ内で保持）
//  - サイドバーやタブから一覧画面（アルバム・曲・アーティストなど）を開いたとき: 前回の位置に戻す（アプリを閉じても保持）
//  - アルバムなどの詳細画面を新しく開いたとき: 先頭から
// main 以外に独自のスクロール領域を持つ画面は、その要素に data-scroll-key を付けておくと一緒に記憶される。
const ENTRY_KEY = 'hmp-scroll';
const TOP_KEY = 'hmp-scroll-top';
const MAX_ENTRIES = 150;

const load = (storage, key) => {
  try {
    return new Map(JSON.parse(storage.getItem(key) || '[]'));
  } catch {
    return new Map();
  }
};
const entries = load(sessionStorage, ENTRY_KEY);
const tops = load(localStorage, TOP_KEY);

function persist() {
  for (const [map] of [[entries], [tops]]) {
    while (map.size > MAX_ENTRIES) map.delete(map.keys().next().value);
  }
  try {
    sessionStorage.setItem(ENTRY_KEY, JSON.stringify([...entries]));
    localStorage.setItem(TOP_KEY, JSON.stringify([...tops]));
  } catch {
    /* 容量不足などは無視 */
  }
}

/** 一覧系の画面（サイドバー・タブから開く画面）かどうか。検索は語句ごとに結果が違うので対象外 */
function topKey(route) {
  if (route.name === 'search') return null;
  if (!route.arg || route.name === 'smart' || route.name === 'playlist') return `${route.name}/${route.arg}`;
  return null;
}

export function captureScroll(main) {
  const inner = {};
  for (const el of main.querySelectorAll('[data-scroll-key]')) inner[el.dataset.scrollKey] = Math.round(el.scrollTop);
  return { main: Math.round(main.scrollTop), inner };
}

/** 画面を離れるときに呼ぶ */
export function rememberScroll(main, { index, route }, snap = captureScroll(main)) {
  const value = { name: route.name, ...snap };
  entries.delete(index);
  entries.set(index, value);
  const tk = topKey(route);
  if (tk) {
    tops.delete(tk);
    tops.set(tk, snap);
  }
  persist();
}

/**
 * 新しく表示した画面で、戻すべき位置を決める。
 * how: 'restore'（戻る・進む・再読み込み・同じ画面の作り直し） / 'push'（新しく開いた）
 */
export function savedScroll({ index, route }, how) {
  if (how === 'restore') {
    const e = entries.get(index);
    if (e && e.name === route.name) return e;
  }
  const tk = topKey(route);
  return tk ? tops.get(tk) || null : null;
}

let applyToken = 0;

/** 合わせ直しの途中で別の画面へ移ったときに止める */
export function stopRestoring() {
  applyToken++;
}

/**
 * 位置を戻す。画面によっては中身を数フレーム遅れて組み立てる（高さが足りず途中で止まる）ので、
 * 目標の位置に届くまで最大 1.5 秒ほど合わせ直す。利用者が自分でスクロールし始めたらやめる。
 */
export function applyScroll(main, snap) {
  const token = ++applyToken;
  if (!snap) {
    main.scrollTop = 0;
    return;
  }
  let userMoved = false;
  const onUser = () => {
    userMoved = true;
  };
  const userEvents = ['wheel', 'touchstart', 'pointerdown', 'keydown'];
  userEvents.forEach((ev) => main.addEventListener(ev, onUser, { passive: true, once: true }));
  const cleanup = () => userEvents.forEach((ev) => main.removeEventListener(ev, onUser));
  const deadline = performance.now() + 1500;
  const tick = () => {
    if (token !== applyToken || userMoved) return cleanup();
    let pending = false;
    const set = (el, v) => {
      if (v == null || Math.abs(el.scrollTop - v) <= 1) return;
      el.scrollTop = v;
      if (Math.abs(el.scrollTop - v) > 1) pending = true; // まだ中身が足りない
    };
    set(main, snap.main || 0);
    for (const el of main.querySelectorAll('[data-scroll-key]')) set(el, snap.inner?.[el.dataset.scrollKey]);
    // 遅れて組み立てる画面が位置を 0 に戻すこともあるので、届いた後も数フレームは見張る
    if ((pending || performance.now() < deadline - 1200) && performance.now() < deadline) requestAnimationFrame(tick);
    else cleanup();
  };
  tick();
}

/** 表示中の一覧の先頭へ（いま開いているタブ・サイドバー項目をもう一度押したとき） */
export function scrollToTop(main) {
  main.scrollTo({ top: 0, behavior: 'smooth' });
  for (const el of main.querySelectorAll('[data-scroll-key]')) el.scrollTo({ top: 0, behavior: 'smooth' });
}
