// 各画面（ルート）の描画
import { ctl, conn } from './connect.js';
import { lib } from './library.js';
import { h, icon, fmtDuration, collator, debounce, toast } from './util.js';
import { artEl, isMobileLayout, showMenu, onLongPress } from './ui.js';
import { TrackList } from './tracklist.js';
import { albumMenu, playlistMenu, playList, newPlaylistWith, trackMenu } from './actions.js';
import { go, enc } from './nav.js';

const fmtCount = (n) => n.toLocaleString('ja-JP');

function tracksMeta(tracks) {
  const total = tracks.reduce((s, t) => s + (t.d || 0), 0);
  return `${fmtCount(tracks.length)} 曲 · ${fmtDuration(total)}`;
}

function playButtons(getTracks, { extra = null } = {}) {
  return h('div.actions',
    h('button.btn.primary', { type: 'button', onclick: () => playList(getTracks(), false) }, icon('play'), h('span', '再生')),
    h('button.btn', { type: 'button', onclick: () => playList(getTracks(), true) }, icon('shuffle'), h('span', 'シャッフル')),
    extra,
  );
}

function viewHead(title, { meta = '', actions = null, tools = null } = {}) {
  return h('header.view-head',
    h('div.vh-main', h('h1.vh-title', title), meta ? h('div.vh-meta', meta) : null),
    tools ? h('div.vh-tools', tools) : null,
    actions,
  );
}

function selectControl(label, options, value, onChange) {
  const sel = h('select.select', { 'aria-label': label });
  for (const [v, text] of options) sel.append(h('option', { value: v, selected: v === value }, text));
  sel.addEventListener('change', () => onChange(sel.value));
  return h('label.select-wrap', h('span.select-label', label), sel);
}

function emptyLibrary() {
  const host = conn.isHost;
  return h('div.onboard',
    h('div.onboard-ic', icon('music')),
    h('h2', 'ライブラリに曲がありません'),
    host
      ? h('p', '「設定」から音楽フォルダ（例: E:\\music）を指定すると、曲を読み込みます。')
      : h('p', 'PC 側で音楽フォルダを設定すると、ここに曲が表示されます。'),
    host ? h('button.btn.primary', { type: 'button', onclick: () => go('#/settings') }, icon('folder'), h('span', '音楽フォルダを設定')) : null,
  );
}

// ------------------------------------------------------------ アルバムのグリッド
export function albumGrid(albums, { showArtist = true, limit = 0 } = {}) {
  const grid = h('div.album-grid', { role: 'list' });
  const list = limit ? albums.slice(0, limit) : albums;
  for (const a of list) {
    const cell = h('div.album-cell', { role: 'listitem', tabindex: '0', title: `${a.t}\n${a.a}` });
    const playBtn = h('button.album-play', { type: 'button', 'aria-label': `${a.t} を再生` }, icon('play'));
    const moreBtn = h('button.album-more', { type: 'button', 'aria-label': 'その他の操作' }, icon('more'));
    const art = artEl(a, 'sm', 'album-art');
    art.append(playBtn, moreBtn);
    cell.append(art, h('div.album-title', a.t), showArtist ? h('div.album-artist', a.a) : h('div.album-artist', a.y ? String(a.y) : ''));
    cell.addEventListener('click', (e) => {
      if (e.target.closest('.album-play')) {
        e.stopPropagation();
        ctl.playTracks(a.tracks, 0, { shuffle: false });
        return;
      }
      if (e.target.closest('.album-more')) {
        e.stopPropagation();
        showMenu(albumMenu(a), { anchor: moreBtn, title: a.t, subtitle: a.a, titleArt: artEl(a, 'sm', 'sheet-art') });
        return;
      }
      go(`#/album/${enc(a.id)}`);
    });
    cell.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') go(`#/album/${enc(a.id)}`);
    });
    cell.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      showMenu(albumMenu(a), { x: e.clientX, y: e.clientY, title: a.t, subtitle: a.a, titleArt: artEl(a, 'sm', 'sheet-art') });
    });
    onLongPress(cell, () => showMenu(albumMenu(a), { title: a.t, subtitle: a.a, titleArt: artEl(a, 'sm', 'sheet-art') }));
    grid.append(cell);
  }
  return grid;
}

// ------------------------------------------------------------ アルバム一覧
const ALBUM_SORTS = [
  ['title', 'タイトル'],
  ['artist', 'アーティスト'],
  ['year', 'リリース年'],
  ['added', '追加日'],
];

function sortAlbums(albums, key) {
  const arr = albums.slice();
  switch (key) {
    case 'artist':
      return arr.sort((a, b) => collator.compare(a._ak, b._ak) || (a.y || 0) - (b.y || 0) || collator.compare(a._sk, b._sk));
    case 'year':
      return arr.sort((a, b) => (b.y || 0) - (a.y || 0) || collator.compare(a._sk, b._sk));
    case 'added':
      return arr.sort((a, b) => (b.add || 0) - (a.add || 0));
    default:
      return arr;
  }
}

function albumsView() {
  if (!lib.tracks.length) return { title: 'アルバム', el: emptyLibrary() };
  let sortKey = localStorage.getItem('hmp-album-sort') || 'title';
  const wrap = h('div.view');
  const gridHost = h('div');
  const render = () => gridHost.replaceChildren(albumGrid(sortAlbums(lib.albums, sortKey)));
  wrap.append(
    viewHead('アルバム', {
      meta: `${fmtCount(lib.albums.length)} 枚`,
      tools: selectControl('並べ替え', ALBUM_SORTS, sortKey, (v) => {
        sortKey = v;
        localStorage.setItem('hmp-album-sort', v);
        render();
      }),
    }),
    gridHost,
  );
  render();
  return { title: 'アルバム', el: wrap };
}

function recentView() {
  if (!lib.tracks.length) return { title: '最近追加した項目', el: emptyLibrary() };
  const albums = lib.recentlyAddedAlbums();
  return {
    title: '最近追加した項目',
    el: h('div.view', viewHead('最近追加した項目', { meta: `${fmtCount(albums.length)} 枚` }), albumGrid(albums.slice(0, 120))),
  };
}

// ------------------------------------------------------------ アルバム詳細
function albumView(route) {
  const a = lib.albumById.get(route.arg);
  if (!a) return notFound('アルバムが見つかりません');
  const compilation = a.tracks.some((t) => t.a && t.a !== a.a);
  const columns = ['num', 'fav', 'title', 'time', ...(compilation ? ['artist'] : []), 'plays', 'more'];
  const list = new TrackList({ tracks: a.tracks, numbering: 'track', columns, mobileArt: false, discHeaders: true, virtual: false });
  const metaParts = [a.g, a.y || null].filter(Boolean).join(' · ');
  const moreBtn = h('button.btn.icon-only', { type: 'button', 'aria-label': 'その他の操作' }, icon('more'));
  moreBtn.addEventListener('click', () => showMenu(albumMenu(a).filter((it) => it === '-' || it.label !== 'アルバムを開く'), { anchor: moreBtn, title: a.t, subtitle: a.a }));
  const hero = h('div.album-hero',
    artEl(a, 'md', 'hero-art'),
    h('div.hero-info',
      h('h1.hero-title', a.t),
      h('a.hero-artist', { href: `#/artist/${enc(a.a)}` }, a.a),
      h('div.hero-meta', [metaParts, tracksMeta(a.tracks)].filter(Boolean).join(' · ')),
      playButtons(() => a.tracks, { extra: moreBtn }),
    ),
  );
  const el = h('div.view.album-view', hero, list.el);
  // 同じアーティストの他のアルバム
  const others = (lib.artistByName.get(a.a)?.albums || []).filter((x) => x.id !== a.id);
  if (others.length && a.a !== 'Various Artists') {
    el.append(h('section.section', h('h2.section-title', `${a.a} のその他のアルバム`), albumGrid(others, { showArtist: false, limit: 12 })));
  }
  return { title: a.t, el, destroy: () => list.destroy(), back: true };
}

// ------------------------------------------------------------ アーティスト
function artistAvatar(ar) {
  const album = ar.albums[0];
  const el = artEl(album, 'sm', 'avatar');
  return el;
}

function artistDetail(ar, { compact = false } = {}) {
  const cleanups = [];
  const allTracks = () => [...ar.albums.flatMap((a) => a.tracks), ...ar.extraTracks];
  const total = ar.albums.reduce((s, a) => s + a.tracks.length, 0) + ar.extraTracks.length;
  const el = h('div.artist-detail-inner',
    viewHead(ar.name, { meta: `${fmtCount(ar.albums.length)} 枚のアルバム · ${fmtCount(total)} 曲`, actions: playButtons(allTracks) }),
  );
  if (compact) {
    // PC: iTunes 風にアルバムごとに曲を並べる
    for (const a of ar.albums) {
      const list = new TrackList({ tracks: a.tracks, numbering: 'track', columns: ['num', 'fav', 'title', 'time', 'plays', 'more'], virtual: false, discHeaders: true });
      cleanups.push(() => list.destroy());
      const art = artEl(a, 'sm', 'aa-art');
      art.addEventListener('click', () => go(`#/album/${enc(a.id)}`));
      el.append(
        h('section.artist-album',
          art,
          h('div.aa-body',
            h('div.aa-head',
              h('a.aa-title', { href: `#/album/${enc(a.id)}` }, a.t),
              h('div.aa-meta', [a.g, a.y || null].filter(Boolean).join(' · ')),
            ),
            list.el,
          ),
        ),
      );
    }
  } else {
    el.append(albumGrid(ar.albums, { showArtist: false }));
  }
  if (ar.extraTracks.length) {
    const list = new TrackList({ tracks: ar.extraTracks, columns: ['num', 'fav', 'title', 'time', 'album', 'more'], virtual: false });
    cleanups.push(() => list.destroy());
    el.append(h('section.section', h('h2.section-title', 'その他の参加曲'), list.el));
  }
  return { el, destroy: () => cleanups.forEach((f) => f()) };
}

function artistsView(route) {
  if (!lib.tracks.length) return { title: 'アーティスト', el: emptyLibrary() };
  const mobile = isMobileLayout();
  if (mobile) {
    if (route.arg) return artistPageMobile(route.arg);
    const list = h('div.artist-list.mobile', { role: 'list' });
    for (const ar of lib.artists) {
      list.append(h('a.artist-item', { href: `#/artist/${enc(ar.name)}`, role: 'listitem' }, artistAvatar(ar), h('span.ellip', ar.name), icon('chevron-right', 'ic-sm dim')));
    }
    return { title: 'アーティスト', el: h('div.view', viewHead('アーティスト', { meta: `${fmtCount(lib.artists.length)} 人` }), list) };
  }
  // PC: 左にアーティスト一覧、右に詳細
  const selectedName = route.arg || sessionStorage.getItem('hmp-artist') || lib.artists[0]?.name;
  let detail = null;
  const listEl = h('div.artist-list', { role: 'listbox', 'aria-label': 'アーティスト', dataset: { scrollKey: 'artist-list' } });
  const detailEl = h('div.artist-detail', { dataset: { scrollKey: 'artist-detail' } });
  const filter = h('input.input.small', { type: 'search', placeholder: 'アーティストを絞り込み', 'aria-label': 'アーティストを絞り込み' });
  const items = new Map();
  for (const ar of lib.artists) {
    const item = h('a.artist-item', { href: `#/artist/${enc(ar.name)}`, role: 'option' }, artistAvatar(ar), h('span.ellip', ar.name));
    items.set(ar.name, item);
    listEl.append(item);
  }
  filter.addEventListener('input', debounce(() => {
    const q = filter.value.trim().toLowerCase();
    for (const [name, item] of items) item.hidden = q && !name.toLowerCase().includes(q);
  }, 100));
  const show = (name) => {
    const ar = lib.artistByName.get(name) || lib.artists[0];
    if (!ar) return;
    sessionStorage.setItem('hmp-artist', ar.name);
    for (const [n, item] of items) item.classList.toggle('active', n === ar.name);
    detail?.destroy();
    detail = artistDetail(ar, { compact: true });
    detailEl.replaceChildren(detail.el);
    detailEl.scrollTop = 0;
    const active = items.get(ar.name);
    if (active) {
      const lr = listEl.getBoundingClientRect();
      const ir = active.getBoundingClientRect();
      if (ir.top < lr.top || ir.bottom > lr.bottom) active.scrollIntoView({ block: 'center' });
    }
  };
  const el = h('div.view.fill.artists-split', h('div.artist-pane', h('div.artist-filter', filter), listEl), detailEl);
  requestAnimationFrame(() => show(selectedName));
  return {
    title: 'アーティスト',
    el,
    destroy: () => detail?.destroy(),
    fill: true,
    // 一覧のスクロール位置を保ったままアーティストだけ切り替える
    update: (r) => {
      if ((r.name === 'artist' || r.name === 'artists') && !isMobileLayout()) {
        show(r.arg || sessionStorage.getItem('hmp-artist') || lib.artists[0]?.name);
        return true;
      }
      return false;
    },
  };
}

function artistPageMobile(name) {
  const ar = lib.artistByName.get(name);
  if (!ar) return notFound('アーティストが見つかりません');
  const d = artistDetail(ar, { compact: false });
  return { title: ar.name, el: h('div.view', d.el), destroy: d.destroy, back: true };
}

// ------------------------------------------------------------ 曲
function songsView(route, ctx) {
  if (!lib.tracks.length) return { title: '曲', el: emptyLibrary() };
  let sort = JSON.parse(localStorage.getItem('hmp-song-sort') || 'null') || { key: 'title', dir: 1 };
  const list = new TrackList({
    tracks: lib.sortedTracks(sort.key, sort.dir),
    scroller: ctx.scroller,
    virtual: true,
    sort,
    columns: ['fav', 'title', 'time', 'artist', 'album', 'genre', 'year', 'plays', 'added', 'more'],
    numbering: 'none',
    onSort: (key) => {
      sort = { key, dir: sort.key === key ? -sort.dir : key === 'plays' || key === 'added' ? -1 : 1 };
      localStorage.setItem('hmp-song-sort', JSON.stringify(sort));
      list.setTracks(lib.sortedTracks(sort.key, sort.dir), { sort });
      mobileSort.querySelector('select').value = sort.key;
    },
  });
  const mobileSort = selectControl('並べ替え', [['title', '名前'], ['artist', 'アーティスト'], ['album', 'アルバム'], ['added', '追加日'], ['plays', '再生回数']], sort.key, (v) => {
    sort = { key: v, dir: v === 'plays' || v === 'added' ? -1 : 1 };
    localStorage.setItem('hmp-song-sort', JSON.stringify(sort));
    list.setTracks(lib.sortedTracks(sort.key, sort.dir), { sort });
  });
  mobileSort.classList.add('mobile-only');
  const el = h('div.view.songs-view',
    viewHead('曲', { meta: tracksMeta(lib.tracks), tools: mobileSort, actions: playButtons(() => list.tracks) }),
    list.el,
  );
  return { title: '曲', el, destroy: () => list.destroy(), list };
}

// ------------------------------------------------------------ ジャンル
function genresView(route) {
  if (route.arg) return genreView(route.arg);
  if (!lib.tracks.length) return { title: 'ジャンル', el: emptyLibrary() };
  const grid = h('div.genre-grid', { role: 'list' });
  for (const g of lib.genres) {
    const tile = h('a.genre-tile', { href: `#/genre/${enc(g.name)}`, role: 'listitem' }, h('span.genre-name', g.name), h('span.genre-count', `${fmtCount(g.tracks.length)} 曲`));
    tile.style.setProperty('--art-h', String([...g.name].reduce((s, c) => (s * 31 + c.charCodeAt(0)) | 0, 7) % 360));
    grid.append(tile);
  }
  return { title: 'ジャンル', el: h('div.view', viewHead('ジャンル', { meta: `${lib.genres.length} 種類` }), grid) };
}

function genreView(name) {
  const g = lib.genreByName.get(name);
  if (!g) return notFound('ジャンルが見つかりません');
  const albums = [...g.albums].sort((a, b) => collator.compare(a._sk, b._sk));
  return {
    title: g.name,
    el: h('div.view', viewHead(g.name, { meta: `${fmtCount(albums.length)} 枚 · ${tracksMeta(g.tracks)}`, actions: playButtons(() => g.tracks) }), albumGrid(albums)),
    back: true,
  };
}

// ------------------------------------------------------------ プレイリスト
function playlistItems(pl) {
  return pl.trackIds
    .map((id, i) => {
      const t = lib.trackById.get(id);
      return t ? Object.assign(Object.create(t), { _plIndex: i }) : null;
    })
    .filter(Boolean);
}

function playlistView(route, ctx) {
  const pl = lib.playlist(route.arg);
  if (!pl) return notFound('プレイリストが見つかりません');
  const items = playlistItems(pl);
  const list = new TrackList({
    tracks: items,
    scroller: ctx.scroller,
    playlistId: pl.id,
    reorderable: true,
    columns: ['num', 'fav', 'title', 'time', 'artist', 'album', 'plays', 'more'],
    emptyText: 'このプレイリストは空です。曲を右クリック（スマホは「…」）→「プレイリストに追加」で追加できます。',
  });
  const moreBtn = h('button.btn.icon-only', { type: 'button', 'aria-label': 'プレイリストの操作' }, icon('more'));
  moreBtn.addEventListener('click', () => showMenu(playlistMenu(pl), { anchor: moreBtn, title: pl.name }));
  const meta = h('div.vh-meta', tracksMeta(items));
  const head = h('header.view-head.playlist-head',
    h('div.pl-cover', icon('playlist')),
    h('div.vh-main', h('div.vh-kicker', 'プレイリスト'), h('h1.vh-title', pl.name), meta),
    playButtons(() => list.tracks, { extra: moreBtn }),
  );
  const off = lib.on('playlists', () => {
    const cur = lib.playlist(pl.id);
    if (!cur) return;
    head.querySelector('.vh-title').textContent = cur.name;
    const fresh = playlistItems(cur);
    meta.textContent = tracksMeta(fresh);
    list.setTracks(fresh);
  });
  return { title: pl.name, el: h('div.view', head, list.el), destroy: () => { off(); list.destroy(); }, back: isMobileLayout() };
}

const SMART = {
  fav: { title: 'お気に入り', icon: 'heart', get: () => lib.favorites(), empty: '♡ を押した曲がここに表示されます。' },
  top: { title: 'よく聴く曲', icon: 'trending', get: () => lib.topPlayed(50), empty: '再生回数の多い曲がここに表示されます。' },
  history: { title: '最近再生した曲', icon: 'clock', get: () => lib.recentlyPlayed(50), empty: '最近再生した曲がここに表示されます。' },
};

function smartView(route, ctx) {
  const def = SMART[route.arg];
  if (!def) return notFound('見つかりません');
  const tracks = def.get();
  const list = new TrackList({ tracks, scroller: ctx.scroller, columns: ['num', 'fav', 'title', 'time', 'artist', 'album', 'plays', 'more'], emptyText: def.empty });
  const meta = h('div.vh-meta', tracksMeta(tracks));
  const head = h('header.view-head.playlist-head',
    h('div.pl-cover.smart', icon(def.icon)),
    h('div.vh-main', h('div.vh-kicker', 'スマートプレイリスト'), h('h1.vh-title', def.title), meta),
    playButtons(() => list.tracks),
  );
  const refresh = debounce(() => {
    const fresh = def.get();
    meta.textContent = tracksMeta(fresh);
    list.setTracks(fresh);
  }, 400);
  const off = lib.on('stats', refresh);
  return { title: def.title, el: h('div.view', head, list.el), destroy: () => { off(); list.destroy(); }, back: isMobileLayout() };
}

function playlistsView() {
  const el = h('div.view');
  const render = () => {
    const list = h('div.nav-list', { role: 'list' });
    list.append(h('button.nav-row.accent', { type: 'button', onclick: () => newPlaylistWith([]).then((pl) => pl && go(`#/playlist/${pl.id}`)) }, h('span.nav-ic', icon('plus')), h('span.ellip', '新規プレイリスト')));
    for (const [key, def] of Object.entries(SMART)) {
      list.append(h('a.nav-row', { href: `#/smart/${key}`, role: 'listitem' }, h('span.nav-ic.smart', icon(def.icon)), h('span.ellip', def.title), icon('chevron-right', 'ic-sm dim')));
    }
    for (const pl of lib.playlists) {
      list.append(h('a.nav-row', { href: `#/playlist/${pl.id}`, role: 'listitem' }, h('span.nav-ic', icon('playlist')), h('span.ellip', pl.name), h('span.nav-count', String(pl.trackIds.length)), icon('chevron-right', 'ic-sm dim')));
    }
    el.replaceChildren(viewHead('プレイリスト', { meta: `${lib.playlists.length} 件` }), list);
  };
  render();
  const off = lib.on('playlists', render);
  return { title: 'プレイリスト', el, destroy: off };
}

// ------------------------------------------------------------ スマホのライブラリ（ホーム）
function libraryHome(route, ctx) {
  const cats = [
    ['#/playlists', 'playlist', 'プレイリスト'],
    ['#/artists', 'user', 'アーティスト'],
    ['#/albums', 'disc', 'アルバム'],
    ['#/songs', 'music', '曲'],
    ['#/genres', 'tag', 'ジャンル'],
    ['#/smart/fav', 'heart', 'お気に入り'],
    ['#/spotify', 'spotify', 'Spotify'],
    ['#/lyrics-review', 'lyrics', '歌詞の確認'],
  ];
  const list = h('div.nav-list', { role: 'list' });
  for (const [href, ic, label] of cats) list.append(h('a.nav-row', { href, role: 'listitem' }, h('span.nav-ic', icon(ic)), h('span.ellip', label), icon('chevron-right', 'ic-sm dim')));
  const el = h('div.view', viewHead('ライブラリ', { meta: lib.tracks.length ? `${fmtCount(lib.tracks.length)} 曲 · ${fmtCount(lib.albums.length)} 枚` : '' }), ctx.scanBanner(), list);
  if (lib.tracks.length) {
    el.append(h('section.section', h('div.section-head', h('h2.section-title', '最近追加した項目'), h('a.section-link', { href: '#/recent' }, 'すべて表示')), albumGrid(lib.recentlyAddedAlbums(), { limit: 12 })));
  } else el.append(emptyLibrary());
  return { title: 'ライブラリ', el };
}

// ------------------------------------------------------------ 検索
function searchView(route, ctx) {
  const mobile = isMobileLayout();
  const results = h('div.search-results');
  let list = null;
  const render = (q) => {
    list?.destroy();
    list = null;
    const r = lib.search(q);
    if (!r) {
      results.replaceChildren(h('div.empty.search-hint', icon('search', 'big-ic'), h('p', '曲名・アーティスト名・アルバム名で検索できます'), h('p.dim', 'ひらがな/カタカナ、全角/半角の違いは区別しません')));
      return;
    }
    const frag = [];
    if (!r.tracks.length && !r.albums.length && !r.artists.length) {
      results.replaceChildren(h('div.empty', `「${q}」に一致する項目はありません`));
      return;
    }
    if (r.artists.length) {
      const al = h('div.chip-list');
      for (const ar of r.artists.slice(0, 12)) al.append(h('a.chip', { href: `#/artist/${enc(ar.name)}` }, artistAvatar(ar), h('span.ellip', ar.name)));
      frag.push(h('section.section', h('h2.section-title', `アーティスト（${r.artists.length}）`), al));
    }
    if (r.albums.length) {
      frag.push(h('section.section', h('h2.section-title', `アルバム（${r.albums.length}）`), albumGrid(r.albums, { limit: mobile ? 8 : 12 })));
    }
    if (r.tracks.length) {
      const tracks = r.tracks.slice(0, 500);
      list = new TrackList({ tracks, scroller: ctx.scroller, columns: ['fav', 'title', 'time', 'artist', 'album', 'plays', 'more'], numbering: 'none' });
      frag.push(h('section.section',
        h('div.section-head', h('h2.section-title', `曲（${r.tracks.length}${r.tracks.length > 500 ? '・上位500件を表示' : ''}）`),
          h('button.btn.small', { type: 'button', onclick: () => playList(tracks, false) }, icon('play'), h('span', 'すべて再生'))),
        list.el));
    }
    results.replaceChildren(...frag);
  };
  const q = route.params.get('q') || '';
  const el = h('div.view.search-view');
  if (mobile) {
    const input = h('input.input.search-input', { type: 'search', value: q, placeholder: 'アーティスト、曲、アルバム', 'aria-label': '検索', enterkeyhint: 'search', autocomplete: 'off' });
    const update = debounce(() => {
      replaceHash(`#/search?q=${enc(input.value)}`);
      render(input.value);
    }, 200);
    input.addEventListener('input', update);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') input.blur();
    });
    el.append(viewHead('検索'), h('div.search-box', icon('search', 'search-ic'), input), results);
    if (!q) setTimeout(() => input.focus(), 100);
  } else {
    el.append(viewHead(q ? `「${q}」の検索結果` : '検索'), results);
  }
  render(q);
  return {
    title: '検索',
    el,
    destroy: () => list?.destroy(),
    // PC のツールバーから入力されたとき、画面を作り直さずに結果だけ更新する
    updateQuery: (nq) => {
      el.querySelector('.vh-title').textContent = nq ? `「${nq}」の検索結果` : '検索';
      render(nq);
    },
  };
}

function notFound(msg) {
  return { title: '', el: h('div.view', h('div.empty', msg, h('p', h('a', { href: '#/albums' }, 'アルバム一覧へ')))) };
}

export const VIEWS = {
  library: libraryHome,
  albums: albumsView,
  album: albumView,
  artists: artistsView,
  artist: artistsView,
  songs: songsView,
  genres: genresView,
  genre: genresView,
  recent: recentView,
  playlists: playlistsView,
  playlist: playlistView,
  smart: smartView,
  search: searchView,
};

export const TAB_ROOTS = new Set(['library', 'artists', 'albums', 'playlists', 'search', 'songs', 'genres', 'recent']);

export { SMART, trackMenu, toast };
