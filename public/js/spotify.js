// Spotify 連携の画面（#/spotify）と再生
//  - PC: ブラウザ内のプレーヤー（Web Playback SDK）で再生できる（Premium のみ）
//  - スマホ: スマホの Spotify アプリを「Spotify Connect」で操作して再生する（Premium のみ）
//  - Premium でない・切れた場合: 曲を押すと Spotify アプリ / Web で開く
import { api } from './api.js';
import { conn, ctl } from './connect.js';
import { h, fill, icon, iconButton, toast, fmtTime, fmtDuration, Emitter } from './util.js';
import { modal, isMobileLayout } from './ui.js';
import { enc, replaceHash } from './nav.js';

// ------------------------------------------------------------ 状態
class SpotifyState extends Emitter {
  constructor() {
    super();
    this.status = null;
    this.player = null;
    this.sdk = null; // { player, deviceId, ready, state }
    conn.on('spotify', (st) => {
      this.status = st;
      this.emit('status', st);
    });
  }

  async refresh() {
    this.status = await api.get('/api/spotify/status');
    this.emit('status', this.status);
    return this.status;
  }

  get premium() {
    return this.status?.premium;
  }

  async pollPlayer() {
    try {
      const r = await api.get('/api/spotify/player');
      this.player = r.player;
    } catch {
      this.player = null;
    }
    this.emit('player', this.player);
    return this.player;
  }
}
export const sp = new SpotifyState();

const DEVICE_KEY = 'hmp-sp-device';

// ------------------------------------------------------------ PC のブラウザで再生（Web Playback SDK）
function loadSdk() {
  if (sp.sdk || !conn.isHost || !sp.status?.connected || sp.premium === false) return;
  sp.sdk = { player: null, deviceId: null, ready: false, state: null };
  window.onSpotifyWebPlaybackSDKReady = () => {
    const player = new window.Spotify.Player({
      name: 'Home Music Player（PC）',
      volume: 0.8,
      getOAuthToken: (cb) => api.get('/api/spotify/token').then((r) => cb(r.accessToken)).catch(() => {}),
    });
    sp.sdk.player = player;
    player.addListener('ready', ({ device_id: id }) => {
      sp.sdk.deviceId = id;
      sp.sdk.ready = true;
      sp.emit('sdk');
    });
    player.addListener('not_ready', () => {
      sp.sdk.ready = false;
      sp.emit('sdk');
    });
    player.addListener('account_error', () => {
      // Premium でないアカウント
      api.post('/api/spotify/premium-check', { premium: false }).catch(() => {});
      sp.sdk.ready = false;
      sp.emit('sdk');
    });
    player.addListener('authentication_error', ({ message }) => toast(`Spotify: ${message}`));
    player.addListener('playback_error', ({ message }) => toast(`Spotify の再生エラー: ${message}`));
    player.addListener('player_state_changed', (state) => {
      sp.sdk.state = state;
      sp.emit('sdkState', state);
    });
    player.connect();
  };
  const s = document.createElement('script');
  s.src = 'https://sdk.scdn.co/spotify-player.js';
  s.async = true;
  document.head.append(s);
}

// このアプリの曲を再生し始めたら、PC の Spotify は止める（二重に鳴らさない）
ctl.on('state', () => {
  if (ctl.state.playing && sp.sdk?.state && !sp.sdk.state.paused) sp.sdk.player?.pause();
});

// ------------------------------------------------------------ 再生
function openInSpotify(url) {
  if (url) window.open(url, '_blank', 'noopener');
}

async function chooseDevice({ force = false } = {}) {
  let devices = [];
  try {
    devices = (await api.get('/api/spotify/devices')).devices;
  } catch (e) {
    toast(e.message);
    return null;
  }
  const saved = localStorage.getItem(DEVICE_KEY);
  if (!force) {
    const savedDev = devices.find((d) => d.id === saved);
    if (savedDev) return savedDev.id;
    if (conn.isHost && sp.sdk?.ready) return sp.sdk.deviceId;
    const active = devices.find((d) => d.active);
    if (active) return active.id;
    if (devices.length === 1) return devices[0].id;
  }
  return new Promise((resolve) => {
    const list = h('div.sp-devices');
    const m = modal({
      title: '再生する Spotify の端末',
      body: h('div', list),
      actions: [{ label: 'キャンセル', onClick: () => resolve(null) }],
      onClose: () => resolve(null),
    });
    const render = () => {
      fill(list);
      if (!devices.length) {
        list.append(h('div.sp-nodev',
          h('p', '使える端末が見つかりません。'),
          h('p.dim.small', isMobileLayout() ? 'このスマホの Spotify アプリを開いてから、もう一度お試しください。' : 'スマホや PC の Spotify アプリを開いてから、もう一度お試しください。'),
          h('div.ly-msg-btns',
            h('a.btn.small', { href: 'https://open.spotify.com/', target: '_blank', rel: 'noopener' }, icon('spotify', 'ic-sm'), h('span', 'Spotify を開く')),
            h('button.btn.small', { type: 'button', onclick: async () => {
              devices = (await api.get('/api/spotify/devices').catch(() => ({ devices: [] }))).devices;
              render();
            } }, icon('refresh', 'ic-sm'), h('span', '再読み込み')))));
      }
      for (const d of devices) {
        list.append(h('button.sp-device', { type: 'button', class: d.active ? 'on' : '', disabled: d.restricted, onclick: () => {
          localStorage.setItem(DEVICE_KEY, d.id);
          m.close();
          resolve(d.id);
        } }, icon(d.type === 'Smartphone' ? 'smartphone' : d.type === 'Computer' ? 'monitor' : 'speaker'), h('span.ellip', d.name), d.active ? h('span.badge.ok', '再生中') : null));
      }
    };
    render();
  });
}

export async function playSpotify({ uris, contextUri, offset, url }) {
  if (sp.premium === false) {
    openInSpotify(url);
    return;
  }
  if (ctl.state.playing) ctl.pause();
  const deviceId = await chooseDevice();
  if (!deviceId) return;
  try {
    await api.post('/api/spotify/play', { deviceId, uris, contextUri, offset, transfer: true });
    setTimeout(() => sp.pollPlayer(), 900);
  } catch (e) {
    if (/Premium/.test(e.message)) {
      toast('Spotify Premium が必要です。Spotify アプリで開きます', { duration: 5000 });
      openInSpotify(url);
    } else if (/端末/.test(e.message)) {
      localStorage.removeItem(DEVICE_KEY);
      const id = await chooseDevice({ force: true });
      if (id) playSpotify({ uris, contextUri, offset, url });
    } else toast(e.message);
  }
}

async function control(action, value) {
  try {
    await api.post('/api/spotify/control', { action, value });
    setTimeout(() => sp.pollPlayer(), 500);
  } catch (e) {
    toast(e.message);
  }
}

// ------------------------------------------------------------ 部品
const artistNames = (list) => (list || []).map((a) => a.name).join(', ');

function spImg(url, cls = '') {
  return url ? h('img.sp-img', { src: url, alt: '', loading: 'lazy', class: cls, referrerpolicy: 'no-referrer' }) : h('div.sp-img.ph', { class: cls }, icon('music'));
}

function trackRows(tracks, { contextUri = null, showAlbum = true } = {}) {
  const list = h('div.sp-tracks', { role: 'list' });
  tracks.forEach((t, i) => {
    const play = () => {
      if (contextUri) playSpotify({ contextUri, offset: t.uri, url: t.url });
      else playSpotify({ uris: tracks.slice(i, i + 50).map((x) => x.uri), url: t.url });
    };
    list.append(h('div.sp-track', { role: 'listitem', tabindex: '0', class: t.playable ? '' : 'unplayable', ondblclick: play, onkeydown: (e) => e.key === 'Enter' && play() },
      h('button.sp-track-art', { type: 'button', 'aria-label': `${t.name} を再生`, onclick: play }, showAlbum ? spImg(t.album?.image) : h('span.sp-num', String(t.trackNumber || i + 1)), h('span.sp-track-play', icon('play'))),
      h('div.sp-track-meta', h('div.ellip.sp-track-name', t.explicit ? h('span.sp-e', 'E') : null, t.name), h('div.ellip.dim.small', artistNames(t.artists), showAlbum && t.album ? ` — ${t.album.name}` : '')),
      h('span.dim.small.sp-dur', fmtTime(t.duration)),
      iconButton('external', 'Spotify で開く', () => openInSpotify(t.url), 'sp-ext')));
  });
  return list;
}

function cardGrid(items, kind) {
  const grid = h('div.sp-grid');
  for (const it of items) {
    grid.append(h('a.sp-card', { href: `#/spotify/${kind}/${enc(it.id)}` },
      spImg(it.image, kind === 'artist' ? 'round' : ''),
      h('div.ellip.sp-card-title', it.name),
      h('div.ellip.dim.small', kind === 'album' ? `${it.year || ''} ${artistNames(it.artists)}` : kind === 'playlist' ? it.owner : 'アーティスト')));
  }
  return grid;
}

function section(title, ...children) {
  return h('section.section', h('div.section-head', h('h2.section-title', title)), ...children);
}

// ------------------------------------------------------------ 再生中の表示（Spotify）
function nowPlayingBar() {
  const el = h('div.sp-now', { hidden: true });
  const render = (p) => {
    const sdkState = sp.sdk?.state;
    let tr = p?.track;
    let playing = p?.isPlaying;
    let devName = p?.device?.name;
    let pos = p?.progress || 0;
    if (sdkState?.track_window?.current_track && (!p || p.device?.id === sp.sdk.deviceId)) {
      const c = sdkState.track_window.current_track;
      tr = { name: c.name, artists: c.artists, album: { image: c.album?.images?.[0]?.url }, duration: (c.duration_ms || 0) / 1000 };
      playing = !sdkState.paused;
      devName = 'この PC（ブラウザ）';
      pos = sdkState.position / 1000;
    }
    el.hidden = !tr;
    if (!tr) return;
    fill(el, 
      spImg(tr.album?.image, 'sp-now-art'),
      h('div.sp-now-meta', h('div.ellip', h('strong', tr.name)), h('div.ellip.dim.small', `${artistNames(tr.artists)} · ${devName || ''} · ${fmtTime(pos)} / ${fmtTime(tr.duration)}`)),
      h('div.sp-now-ctl',
        iconButton('prev', '前の曲', () => control('prev')),
        iconButton(playing ? 'pause' : 'play', playing ? '一時停止' : '再生', () => control(playing ? 'pause' : 'resume'), 'sp-now-play'),
        iconButton('next', '次の曲', () => control('next')),
        iconButton('speaker', '再生する端末', async () => {
          const id = await chooseDevice({ force: true });
          if (id) control('transfer', id);
        })));
  };
  return { el, render };
}

// ------------------------------------------------------------ 画面
export function spotifyView(route) {
  const sub = route.arg; // '' | album | playlist | artist | saved
  const subId = route.rest?.[1] || '';
  const body = h('div.sp-body');
  const banner = h('div.sp-banner', { hidden: true });
  const now = nowPlayingBar();
  const el = h('div.view.spotify-view', banner, now.el, body);
  let pollTimer = null;
  let destroyed = false;

  const showError = (e) => fill(body, h('div.empty', h('p', e.message || String(e))));

  const renderBanner = () => {
    const st = sp.status;
    banner.hidden = true;
    if (!st?.connected) return;
    if (st.premium === false) {
      banner.hidden = false;
      banner.className = 'sp-banner warn';
      fill(banner, icon('info', 'ic-sm'), h('span', 'Spotify Premium が確認できないため、このアプリからの再生操作はできません。曲を押すと Spotify アプリ（または Web 版）で開きます。検索や一覧の表示はそのまま使えます。'),
        h('button.btn.small', { type: 'button', onclick: async () => {
          await api.post('/api/spotify/premium-check', { premium: true }).catch(() => {});
          await sp.refresh();
          toast('もう一度再生を試せます（Premium を更新した場合）');
        } }, '再確認'));
    }
  };

  const setupGuide = () => {
    const st = sp.status;
    const host = conn.isHost;
    const steps = h('ol.sp-steps',
      h('li', h('a', { href: 'https://developer.spotify.com/dashboard', target: '_blank', rel: 'noopener' }, 'Spotify for Developers のダッシュボード'), ' に Spotify アカウントでログインし、「Create app」でアプリを作ります（名前は自由。Premium のアカウントが必要です）。'),
      h('li', '「Redirect URIs」に次の URL を登録します: ', h('code.sp-code', st?.redirectUri || 'http://127.0.0.1:8686/api/spotify/callback')),
      h('li', '「Which API/SDKs are you planning to use?」で ', h('strong', 'Web API'), ' と ', h('strong', 'Web Playback SDK'), ' を選んで保存します。'),
      h('li', '作ったアプリの「Client ID」を、下の欄（または設定画面）に貼り付けます。Client Secret は不要です。'),
      h('li', '家族など自分以外のアカウントで使う場合は、アプリの「User Management」にそのアカウントを追加します（最大 5 人）。'));
    const input = h('input.input', { type: 'text', placeholder: 'Client ID（32 文字の英数字）', 'aria-label': 'Spotify の Client ID', spellcheck: false });
    return h('div.sp-setup',
      h('div.sp-hero', icon('spotify', 'sp-logo'), h('h1', 'Spotify と連携'), h('p.dim', 'Spotify の曲を検索して、この PC やスマホの Spotify アプリで再生できます。')),
      steps,
      host ? h('div.sp-setup-row', input, h('button.btn.primary', { type: 'button', onclick: async () => {
        try {
          await api.put('/api/config', { spotify: { clientId: input.value } });
          await sp.refresh();
          render();
        } catch (e) {
          toast(e.message);
        }
      } }, '保存')) : h('p.dim', 'Client ID の設定はサーバーの PC から行えます。'));
  };

  const connectCard = () => h('div.sp-setup',
    h('div.sp-hero', icon('spotify', 'sp-logo'), h('h1', 'Spotify に接続'),
      conn.isHost
        ? h('p.dim', 'Spotify のログイン画面が開きます。許可すると、この画面に戻ります。')
        : h('p.dim', '接続はサーバーの PC で行ってください。接続すると、このスマホからも検索・再生ができます。')),
    conn.isHost ? h('a.btn.primary.sp-login', { href: `/api/spotify/login?return=${enc('/#/spotify')}` }, icon('spotify', 'ic-sm'), h('span', 'Spotify でログイン')) : null,
    sp.status?.lastError ? h('p.small.err', sp.status.lastError) : null);

  const home = async () => {
    const search = h('input.input.sp-search', { type: 'search', placeholder: 'Spotify で曲・アルバム・アーティストを検索', 'aria-label': 'Spotify を検索', value: route.params.get('q') || '' });
    const results = h('div.sp-results');
    fill(body, 
      h('header.view-head', h('div.vh-main', h('h1.vh-title', icon('spotify', 'sp-title-ic'), 'Spotify'), h('div.vh-meta', sp.status?.user ? `${sp.status.user.name} でログイン中` : '')),
        conn.isHost ? h('button.btn.small', { type: 'button', onclick: async () => {
          await api.post('/api/spotify/logout');
          await sp.refresh();
          render();
        } }, 'ログアウト') : null),
      search, results);
    let timer = null;
    let tracksOffset = 0;
    const doSearch = async (q, more = false) => {
      if (!q.trim()) {
        replaceHash('#/spotify');
        return showHome(results);
      }
      replaceHash(`#/spotify?q=${enc(q)}`);
      if (!more) {
        tracksOffset = 0;
        fill(results, h('div.loading', h('div.spinner')));
      }
      try {
        if (more) {
          tracksOffset += 10;
          const r = await api.get(`/api/spotify/search?type=track&offset=${tracksOffset}&q=${enc(q)}`);
          const list = results.querySelector('.sp-tracks');
          list?.replaceWith(trackRows([...(results._tracks || []), ...r.tracks]));
          results._tracks = [...(results._tracks || []), ...r.tracks];
          if (!r.more.tracks) results.querySelector('.sp-more')?.remove();
          return;
        }
        const r = await api.get(`/api/spotify/search?q=${enc(q)}`);
        if (search.value !== q) return;
        results._tracks = r.tracks;
        fill(results, 
          r.tracks.length ? section('曲', trackRows(r.tracks), r.more.tracks ? h('button.btn.small.sp-more', { type: 'button', onclick: () => doSearch(q, true) }, 'さらに表示') : null) : null,
          r.artists.length ? section('アーティスト', cardGrid(r.artists, 'artist')) : null,
          r.albums.length ? section('アルバム', cardGrid(r.albums, 'album')) : null,
          r.playlists.length ? section('プレイリスト', cardGrid(r.playlists, 'playlist')) : null,
          !r.tracks.length && !r.albums.length && !r.artists.length ? h('div.empty', h('p', '見つかりませんでした')) : null);
      } catch (e) {
        fill(results, h('div.empty', h('p', e.message)));
      }
    };
    search.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(() => doSearch(search.value), 400);
    });
    if (search.value) doSearch(search.value);
    else showHome(results);
  };

  const showHome = async (host) => {
    fill(host, h('div.loading', h('div.spinner')));
    try {
      const r = await api.get('/api/spotify/playlists');
      fill(host, 
        section('ライブラリ', h('a.nav-row.sp-saved', { href: '#/spotify/saved' }, h('span.nav-ic', icon('heart')), h('span', 'お気に入りの曲'), icon('chevron-right', 'ic-sm dim'))),
        section('プレイリスト', r.items.length ? cardGrid(r.items, 'playlist') : h('p.dim', 'プレイリストはありません')));
    } catch (e) {
      fill(host, h('div.empty', h('p', e.message)));
    }
  };

  const detail = async () => {
    fill(body, h('div.loading', h('div.spinner')));
    try {
      if (sub === 'album') {
        const r = await api.get(`/api/spotify/album/${enc(subId)}`);
        const a = r.album;
        fill(body, 
          h('header.sp-detail-head', spImg(a.image, 'sp-detail-art'),
            h('div.sp-detail-meta', h('div.dim.small', a.type === 'single' ? 'シングル' : 'アルバム'), h('h1', a.name),
              h('div', (a.artists || []).map((x, i) => [i ? ', ' : '', h('a', { href: `#/spotify/artist/${enc(x.id)}` }, x.name)])),
              h('div.dim.small', `${a.year} · ${r.tracks.length} 曲 · ${fmtDuration(r.tracks.reduce((s, t) => s + t.duration, 0))}`),
              h('div.actions', h('button.btn.primary', { type: 'button', onclick: () => playSpotify({ contextUri: a.uri, url: a.url }) }, icon('play'), h('span', '再生')),
                h('a.btn', { href: a.url, target: '_blank', rel: 'noopener' }, icon('external', 'ic-sm'), h('span', 'Spotify で開く'))))),
          trackRows(r.tracks, { contextUri: a.uri, showAlbum: false }));
      } else if (sub === 'playlist') {
        const r = await api.get(`/api/spotify/playlist/${enc(subId)}`);
        const p = r.playlist;
        fill(body, 
          h('header.sp-detail-head', spImg(p.image, 'sp-detail-art'),
            h('div.sp-detail-meta', h('div.dim.small', 'プレイリスト'), h('h1', p.name), h('div.dim', p.owner), h('div.dim.small', `${r.tracks.length} 曲`),
              h('div.actions', h('button.btn.primary', { type: 'button', onclick: () => playSpotify({ contextUri: p.uri, url: p.url }) }, icon('play'), h('span', '再生')),
                h('a.btn', { href: p.url, target: '_blank', rel: 'noopener' }, icon('external', 'ic-sm'), h('span', 'Spotify で開く'))))),
          trackRows(r.tracks, { contextUri: p.uri }));
      } else if (sub === 'artist') {
        const r = await api.get(`/api/spotify/artist/${enc(subId)}`);
        const a = r.artist;
        fill(body, 
          h('header.sp-detail-head', spImg(a.image, 'sp-detail-art round'),
            h('div.sp-detail-meta', h('div.dim.small', 'アーティスト'), h('h1', a.name),
              h('div.actions', h('button.btn.primary', { type: 'button', onclick: () => playSpotify({ contextUri: a.uri, url: a.url }) }, icon('play'), h('span', '再生')),
                h('a.btn', { href: a.url, target: '_blank', rel: 'noopener' }, icon('external', 'ic-sm'), h('span', 'Spotify で開く'))))),
          section('アルバム・シングル', cardGrid(r.albums, 'album')));
      } else if (sub === 'saved') {
        const r = await api.get('/api/spotify/saved');
        let tracks = r.tracks;
        const listHost = h('div', trackRows(tracks));
        let next = r.next;
        const moreBtn = h('button.btn.small.sp-more', { type: 'button', hidden: next == null, onclick: async () => {
          const m = await api.get(`/api/spotify/saved?offset=${next}`);
          tracks = [...tracks, ...m.tracks];
          next = m.next;
          fill(listHost, trackRows(tracks));
          moreBtn.hidden = next == null;
        } }, 'さらに表示');
        fill(body, h('header.view-head', h('div.vh-main', h('h1.vh-title', 'お気に入りの曲'), h('div.vh-meta', `${r.total} 曲`))), listHost, moreBtn);
      }
    } catch (e) {
      showError(e);
    }
  };

  const render = () => {
    if (destroyed) return;
    renderBanner();
    const st = sp.status;
    if (!st) {
      fill(body, h('div.loading', h('div.spinner')));
      return;
    }
    if (!st.configured) return fill(body, setupGuide());
    if (!st.connected) return fill(body, connectCard());
    loadSdk();
    if (sub) detail();
    else home();
  };

  const err = route.params.get('spotifyError');
  if (err) toast(err, { duration: 6000 });
  const offs = [
    sp.on('status', () => {
      renderBanner();
      if (!sp.status?.connected || !sp.status?.configured) render();
    }),
    sp.on('player', (p) => now.render(p)),
    sp.on('sdkState', () => now.render(sp.player)),
  ];
  sp.refresh().then(() => {
    render();
    if (sp.status?.connected) {
      sp.pollPlayer();
      pollTimer = setInterval(() => document.visibilityState === 'visible' && sp.pollPlayer(), 5000);
    }
  }).catch(showError);
  return {
    title: 'Spotify',
    el,
    destroy: () => {
      destroyed = true;
      clearInterval(pollTimer);
      offs.forEach((f) => f());
    },
  };
}

