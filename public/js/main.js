// アプリの起動・レイアウト・ルーティング
import { api } from './api.js';
import { lib } from './library.js';
import { player } from './player.js';
import { conn, ctl } from './connect.js';
import { h, icon, iconButton, debounce, toast } from './util.js';
import { closeMenu, showMenu } from './ui.js';
import { VIEWS, SMART } from './views.js';
import { settingsView, connectView, applyAppearance } from './settings.js';
import { buildToolbar, buildMiniPlayer, buildFullPlayer, QueueView, buildAutoplayOverlay, openDevicePicker } from './playerbar.js';
import { parseRoute, go, enc, replaceHash, goBack, navInfo } from './nav.js';
import { captureScroll, rememberScroll, savedScroll, applyScroll, scrollToTop, stopRestoring } from './scrollmem.js';
import { newPlaylistWith, playlistMenu, deviceIcon, targetLabel } from './actions.js';
import { dragState } from './tracklist.js';
import { LyricsPanel } from './lyrics.js';
import { lyricsEditView, lyricsReviewView } from './lyricsviews.js';
import { spotifyView } from './spotify.js';

applyAppearance();
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyAppearance);

// スマホ表示にする条件: 幅が狭い、または横向きのスマホ（高さが低いタッチ端末）
const layoutMQ = matchMedia('(max-width: 700px), (max-height: 500px) and (pointer: coarse)');
const layoutName = () => (layoutMQ.matches ? 'mobile' : 'desktop');
document.documentElement.dataset.layout = layoutName();

const app = document.getElementById('app');
const main = h('main#main', { tabindex: '-1' });
let current = null;
let searchReturn = null;

// ------------------------------------------------------------ スキャン状況の表示
function scanBanner() {
  const el = h('div.scan-banner', { hidden: true }, h('div.scan-text'), h('div.progress', h('i')));
  const update = (p) => {
    el.hidden = !p;
    if (!p) return;
    el.querySelector('.scan-text').textContent = p.phase === 'listing'
      ? `音楽ファイルを確認中… ${p.done.toLocaleString('ja-JP')}`
      : `ライブラリを読み込み中… ${p.done.toLocaleString('ja-JP')} / ${p.total.toLocaleString('ja-JP')}`;
    el.querySelector('.progress i').style.width = `${p.total ? (p.done / p.total) * 100 : 3}%`;
  };
  conn.on('scan', update);
  return el;
}

// ------------------------------------------------------------ サイドバー（PC）
function buildSidebar() {
  const nav = h('nav#sidebar', { 'aria-label': 'ライブラリ' });
  const libLinks = [
    ['#/recent', 'clock', '最近追加した項目'],
    ['#/artists', 'user', 'アーティスト'],
    ['#/albums', 'disc', 'アルバム'],
    ['#/songs', 'music', '曲'],
    ['#/genres', 'tag', 'ジャンル'],
  ];
  const libSection = h('div.sb-section', h('div.sb-head', 'ライブラリ'), ...libLinks.map(([href, ic, label]) => h('a.sb-item', { href }, icon(ic), h('span.ellip', label))));
  const moreSection = h('div.sb-section', h('div.sb-head', 'その他'),
    h('a.sb-item', { href: '#/spotify' }, icon('spotify'), h('span.ellip', 'Spotify')),
    h('a.sb-item', { href: '#/lyrics-review' }, icon('lyrics'), h('span.ellip', '歌詞の確認')));
  const plList = h('div.sb-playlists');
  const addBtn = iconButton('plus', '新規プレイリスト', () => newPlaylistWith([]).then((pl) => pl && go(`#/playlist/${pl.id}`)), 'sb-add');
  makeDropTarget(addBtn, (ids) => newPlaylistWith(ids.map((id) => lib.trackById.get(id)).filter(Boolean)));
  const plSection = h('div.sb-section', h('div.sb-head', h('span', 'プレイリスト'), addBtn), plList);
  const footer = h('div.sb-footer', scanBanner(),
    h('div.sb-foot-row',
      h('a.sb-item.small', { href: '#/settings' }, icon('settings'), h('span', '設定')),
      h('a.sb-item.small', { href: '#/connect' }, icon('qr'), h('span', 'スマホで開く'))));
  nav.append(h('div.sb-scroll', libSection, plSection, moreSection), footer);

  const renderPlaylists = () => {
    plList.replaceChildren();
    for (const [key, def] of Object.entries(SMART)) {
      plList.append(h('a.sb-item', { href: `#/smart/${key}` }, icon(def.icon), h('span.ellip', def.title)));
    }
    for (const pl of lib.playlists) {
      const item = h('a.sb-item', { href: `#/playlist/${pl.id}`, title: pl.name }, icon('playlist'), h('span.ellip', pl.name));
      item.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        showMenu(playlistMenu(pl), { x: e.clientX, y: e.clientY });
      });
      makeDropTarget(item, async (ids) => {
        await lib.addToPlaylist(pl.id, ids);
        toast(`「${pl.name}」に ${ids.length} 曲追加しました`);
      });
      plList.append(item);
    }
    highlightNav();
  };
  lib.on('playlists', renderPlaylists);
  renderPlaylists();
  return nav;
}

function makeDropTarget(el, onDrop) {
  el.addEventListener('dragover', (e) => {
    if (!dragState.ids && ![...e.dataTransfer.types].includes('application/x-hmp-tracks')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    el.classList.add('drop-target');
  });
  el.addEventListener('dragleave', () => el.classList.remove('drop-target'));
  el.addEventListener('drop', (e) => {
    el.classList.remove('drop-target');
    let ids = dragState.ids;
    try {
      ids = ids || JSON.parse(e.dataTransfer.getData('application/x-hmp-tracks'));
    } catch {
      /* 無視 */
    }
    if (!ids?.length) return;
    e.preventDefault();
    onDrop(ids);
  });
}

// ------------------------------------------------------------ スマホ: 上部バーとタブバー
function buildTopbar() {
  // 直接開いた画面など戻り先がないときは、その画面が属するタブの一覧へ
  const back = iconButton('chevron-left', '戻る', () => {
    const name = parseRoute().name;
    const tab = TABS.find((t) => t[4].includes(name));
    goBack(tab ? tab[1] : '#/library');
  }, 'tp-back');
  const title = h('div.tp-title');
  const device = iconButton('speaker', '再生するデバイス', (e) => openDevicePicker(e.currentTarget), 'tp-btn tp-device');
  const settings = iconButton('settings', '設定', () => go('#/settings'), 'tp-btn');
  const el = h('header#topbar', back, title, h('div.tp-right', device, settings));
  const updateDevice = () => {
    device.classList.toggle('on', !ctl.isLocal);
    device.querySelector('use').setAttribute('href', `#i-${ctl.isLocal ? 'speaker' : deviceIcon(ctl.targetDevice)}`);
    device.title = ctl.isLocal ? '再生するデバイス' : `${targetLabel()} を操作中`;
  };
  ctl.on('target', updateDevice);
  conn.on('devices', updateDevice);
  updateDevice();
  return {
    el,
    set(t, showBack) {
      title.textContent = t || '';
      back.hidden = !showBack;
      el.classList.toggle('has-back', !!showBack);
    },
  };
}

const TABS = [
  ['library', '#/library', 'library', 'ライブラリ', ['library', 'songs', 'genres', 'genre', 'recent', 'settings', 'connect', 'lyrics', 'lyrics-review', 'spotify']],
  ['artists', '#/artists', 'user', 'アーティスト', ['artists', 'artist']],
  ['albums', '#/albums', 'disc', 'アルバム', ['albums', 'album']],
  ['playlists', '#/playlists', 'playlist', 'プレイリスト', ['playlists', 'playlist', 'smart']],
  ['search', '#/search', 'search', '検索', ['search']],
];

function buildTabbar() {
  const el = h('nav#tabbar', { 'aria-label': 'メニュー' });
  for (const [key, href, ic, label] of TABS) {
    el.append(h('a.tab', { href, dataset: { tab: key } }, icon(ic), h('span', label)));
  }
  return el;
}

// ------------------------------------------------------------ 画面の組み立て
const fullPlayer = buildFullPlayer();
const topbar = buildTopbar();
const sidebar = buildSidebar();
const sidebarBackdrop = h('div#sidebar-backdrop', { onclick: () => toggleSidebar(false) });
let queueView = null;
const queuePanel = h('aside#queue-panel', { 'aria-label': '再生キュー', hidden: true });
const toolbar = buildToolbar({
  onSearch: debounce((q) => onToolbarSearch(q), 150),
  onToggleQueue: () => toggleQueue(undefined, 'queue'),
  onToggleLyrics: () => toggleQueue(undefined, 'lyrics'),
  onToggleSidebar: () => toggleSidebar(),
});
const connBanner = h('div#conn-banner', { hidden: true }, icon('refresh', 'ic-sm spin'), h('span', 'サーバーに再接続しています…'));
conn.on('connection', (ok) => {
  connBanner.hidden = ok || !conn.everConnected;
});

app.append(
  toolbar.el,
  topbar.el,
  sidebar,
  sidebarBackdrop,
  main,
  queuePanel,
  buildMiniPlayer({ onOpen: () => fullPlayer.open() }),
  buildTabbar(),
  fullPlayer.el,
  buildAutoplayOverlay(),
  connBanner,
);

// 右側のパネル: 「次に再生」と「歌詞」を切り替えて表示する
let lyricsPanel = null;
let panelTab = localStorage.getItem('hmp-panel-tab') === 'lyrics' ? 'lyrics' : 'queue';
const panelTabs = h('div.qp-tabs', { role: 'tablist' });
const panelBody = h('div.qp-body');

function setPanelTab(tab) {
  panelTab = tab;
  localStorage.setItem('hmp-panel-tab', tab);
  for (const b of panelTabs.children) {
    const on = b.dataset.tab === tab;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', String(on));
  }
  if (tab === 'queue' && !queueView) queueView = new QueueView();
  if (tab === 'lyrics' && !lyricsPanel) lyricsPanel = new LyricsPanel();
  panelBody.replaceChildren(tab === 'queue' ? queueView.el : lyricsPanel.el);
  lyricsPanel?.setVisible(tab === 'lyrics' && !queuePanel.hidden);
  toolbar.queueBtn.classList.toggle('on', !queuePanel.hidden && tab === 'queue');
  toolbar.lyricsBtn.classList.toggle('on', !queuePanel.hidden && tab === 'lyrics');
}

function toggleQueue(force, tab = panelTab) {
  const show = force ?? (queuePanel.hidden || tab !== panelTab);
  queuePanel.hidden = !show;
  localStorage.setItem('hmp-queue-open', show ? '1' : '0');
  if (!panelTabs.childElementCount) {
    for (const [key, label] of [['queue', '次に再生'], ['lyrics', '歌詞']]) {
      panelTabs.append(h('button.qp-tab', { type: 'button', role: 'tab', dataset: { tab: key }, onclick: () => setPanelTab(key) }, label));
    }
    queuePanel.append(h('div.qp-head', panelTabs, iconButton('x', '閉じる', () => toggleQueue(false))), panelBody);
  }
  setPanelTab(tab);
}

function toggleSidebar(force) {
  const show = force ?? !document.body.classList.contains('sidebar-open');
  document.body.classList.toggle('sidebar-open', show);
}

function onToolbarSearch(q) {
  q = q.trim();
  if (current?.routeName === 'search' && current.updateQuery) {
    if (!q && searchReturn) {
      const back = searchReturn;
      searchReturn = null;
      go(back);
      return;
    }
    replaceHash(q ? `#/search?q=${enc(q)}` : '#/search');
    current.updateQuery(q);
  } else if (q) {
    searchReturn = location.hash || '#/albums';
    go(`#/search?q=${enc(q)}`);
  }
}

// ------------------------------------------------------------ ルーティング
const ctx = { scroller: main, scanBanner };

function highlightNav() {
  const route = parseRoute();
  const hash = `#/${route.name}${route.arg ? `/${enc(route.arg)}` : ''}`;
  for (const a of document.querySelectorAll('#sidebar .sb-item')) {
    const href = a.getAttribute('href');
    const on = href === hash || (route.name === 'artist' && href === '#/artists') || (route.name === 'genre' && href === '#/genres');
    a.classList.toggle('active', on);
    if (on) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  for (const [key, , , , names] of TABS) {
    const tab = document.querySelector(`.tab[data-tab="${key}"]`);
    tab?.classList.toggle('active', names.includes(route.name));
  }
}

function render({ force = false } = {}) {
  const route = parseRoute();
  const mobile = layoutName() === 'mobile';
  if (route.name === 'nowplaying') {
    if (mobile && ctl.track) fullPlayer.open();
    else replaceHash(mobile ? '#/library' : '#/albums');
    if (current) return;
  } else if (fullPlayer.isOpen()) fullPlayer.close(true);

  if (!route.name || route.name === 'nowplaying') {
    replaceHash(mobile ? '#/library' : '#/albums');
    return render({ force: true });
  }
  if (!mobile && route.name === 'library') {
    replaceHash('#/albums');
    return render({ force: true });
  }
  if (!mobile && route.name === 'playlists') {
    replaceHash('#/albums');
    return render({ force: true });
  }
  closeMenu();
  toggleSidebar(false);
  const nav = navInfo();
  const here = { index: nav.index, route };
  // 同じ履歴に戻っただけ（フル画面プレイヤーを閉じたときなど）なら作り直さない
  if (!force && current && current.raw === route.raw && current.nav.index === nav.index) {
    highlightNav();
    return;
  }
  // 画面を作り直さずに中身だけ切り替えられる画面（PC のアーティストなど）
  if (!force && current?.update) {
    const snap = captureScroll(main);
    if (current.update(route)) {
      rememberScroll(main, current.nav, snap);
      current.raw = route.raw;
      current.routeName = route.name;
      current.nav = here;
      const s = nav.type !== 'push' ? savedScroll(here, 'restore') : null;
      if (s) applyScroll(main, s);
      else stopRestoring();
      highlightNav();
      return;
    }
  }
  // 戻る・進む・再読み込み、または同じ履歴の作り直しなら元の位置へ。新しく開いた画面は一覧なら前回の位置、詳細なら先頭
  const how = nav.type !== 'push' || current?.nav.index === nav.index ? 'restore' : 'push';
  if (current) {
    rememberScroll(main, current.nav);
    current.destroy?.();
  }
  let viewFn = VIEWS[route.name];
  if (route.name === 'settings') viewFn = settingsView;
  if (route.name === 'connect') viewFn = connectView;
  if (route.name === 'lyrics') viewFn = lyricsEditView;
  if (route.name === 'lyrics-review') viewFn = lyricsReviewView;
  if (route.name === 'spotify') viewFn = spotifyView;
  if (!viewFn) {
    replaceHash(mobile ? '#/library' : '#/albums');
    return render({ force: true });
  }
  if (!lib.loaded) {
    main.replaceChildren(h('div.loading', h('div.spinner'), h('p', 'ライブラリを読み込んでいます…')));
    return;
  }
  current = viewFn(route, ctx);
  current.routeName = route.name;
  current.raw = route.raw;
  current.nav = here;
  main.replaceChildren(current.el);
  main.classList.toggle('fill', !!current.fill);
  applyScroll(main, savedScroll(here, how));
  topbar.el.classList.toggle('scrolled', main.scrollTop > 40);
  const isRoot = ['library', 'artists', 'albums', 'playlists', 'search'].includes(route.name);
  topbar.set(current.title, !isRoot);
  if (route.name !== 'search' && toolbar.searchInput.value && document.activeElement !== toolbar.searchInput) {
    toolbar.searchInput.value = '';
  }
  if (route.name === 'search' && route.params.get('q') && !toolbar.searchInput.value) toolbar.searchInput.value = route.params.get('q');
  highlightNav();
}

window.addEventListener('hashchange', () => render());

// スマホ: スクロールしたら上部バーに小さいタイトルを出す（iOS 風）
main.addEventListener('scroll', () => {
  topbar.el.classList.toggle('scrolled', main.scrollTop > 40);
}, { passive: true });

layoutMQ.addEventListener('change', () => {
  document.documentElement.dataset.layout = layoutName();
  if (layoutName() === 'desktop') fullPlayer.close(true);
  render({ force: true });
});

// ライブラリが更新されたら現在の画面を作り直す（同じ履歴の作り直しなのでスクロール位置は維持される）
lib.on('change', () => {
  if (!current) return;
  render({ force: true });
});

// 再読み込み・アプリを閉じるときもスクロール位置を残す（iPhone は pagehide が来ないことがあるので visibilitychange も）
const saveCurrentScroll = () => current?.nav && rememberScroll(main, current.nav);
window.addEventListener('pagehide', saveCurrentScroll);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') saveCurrentScroll();
});

// いま開いているタブ・サイドバー項目をもう一度押したら先頭へ
document.addEventListener('click', (e) => {
  const a = e.target.closest?.('a.tab, a.sb-item');
  if (a && !e.ctrlKey && !e.metaKey && !e.shiftKey && a.getAttribute('href') === location.hash) {
    e.preventDefault();
    scrollToTop(main);
  }
});

// ------------------------------------------------------------ キーボードショートカット
document.addEventListener('keydown', (e) => {
  const t = e.target;
  const typing = t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable;
  if (((e.ctrlKey || e.metaKey) && (e.key === 'f' || e.key === 'F')) || (e.key === '/' && !typing)) {
    e.preventDefault();
    if (layoutName() === 'desktop') {
      toolbar.searchInput.focus();
      toolbar.searchInput.select();
    } else go('#/search');
    return;
  }
  if (typing || document.querySelector('.modal-backdrop')) return;
  if (e.key === ' ' || e.code === 'Space') {
    e.preventDefault();
    ctl.toggle();
  } else if ((e.ctrlKey || e.metaKey) && e.key === 'ArrowRight') {
    e.preventDefault();
    ctl.next();
  } else if ((e.ctrlKey || e.metaKey) && e.key === 'ArrowLeft') {
    e.preventDefault();
    ctl.prev();
  } else if ((e.ctrlKey || e.metaKey) && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
    e.preventDefault();
    const v = (ctl.state.volume ?? 1) + (e.key === 'ArrowUp' ? 0.05 : -0.05);
    ctl.setVolume(Math.min(1, Math.max(0, v)));
  }
});

// 曲が再生できなかったとき
player.on('trackError', (t) => toast(`「${t.t}」を再生できませんでした`));

// ------------------------------------------------------------ 起動
async function start() {
  main.replaceChildren(h('div.loading', h('div.spinner'), h('p', 'ライブラリを読み込んでいます…')));
  conn.connect();
  try {
    await lib.load();
  } catch (e) {
    main.replaceChildren(h('div.empty', h('p', 'サーバーに接続できません'), h('p.dim', e.message), h('button.btn', { type: 'button', onclick: () => location.reload() }, '再読み込み')));
    return;
  }
  player.applyRestore();
  if (localStorage.getItem('hmp-queue-open') === '1' && layoutName() === 'desktop') toggleQueue(true);
  try {
    const st = await api.get('/api/status');
    if (st.isHost && !st.config.musicFolders.length) {
      replaceHash('#/settings');
      toast('はじめに音楽フォルダを設定してください');
    }
    if (st.progress) conn.emit('scan', st.progress);
  } catch {
    /* 無視 */
  }
  render({ force: true });
}

start();

// デバッグ用
window.hmp = { lib, player, conn, ctl };
