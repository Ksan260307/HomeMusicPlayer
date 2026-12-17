// Spotify 連携（Web API）
//   - ログインは PKCE 方式（Client Secret 不要）。トークンは data/spotify.json に保存し、外へは出さない
//   - 検索・プレイリスト・アルバムの閲覧はサーバーが代わりに Spotify へ問い合わせる
//   - 再生は「Spotify Connect」で、PC のブラウザ（Web Playback SDK）やスマホの Spotify アプリを操作する
//   - 2026 年の仕様変更で /me から契約種別が消えたため、Premium かどうかは再生時の応答で判断する
//     （Premium が切れると再生系が 403 PREMIUM_REQUIRED になる。閲覧系まで止まる場合もある）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { DATA_DIR, config, writeJsonAtomic } from './config.js';
import { isAllowedHost } from './net.js';
import { log } from './log.js';

const FILE = path.join(DATA_DIR, 'spotify.json');
const API = 'https://api.spotify.com/v1';
const ACCOUNTS = 'https://accounts.spotify.com';
const SCOPES = [
  'streaming', // PC での再生（Web Playback SDK）
  'user-read-private',
  'user-read-playback-state',
  'user-modify-playback-state',
  'user-read-currently-playing',
  'playlist-read-private',
  'playlist-read-collaborative',
  'user-library-read',
];
export const REDIRECT_PATH = '/api/spotify/callback';

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

class SpotifyService extends EventEmitter {
  constructor() {
    super();
    this.data = {}; // { accessToken, refreshToken, expiresAt, scope, user: {id, name}, premium: true|false|null, premiumCheckedAt }
    this.pending = new Map(); // state → { verifier, returnTo, at }
    this.refreshing = null;
    this.lastError = null;
  }

  init() {
    try {
      this.data = JSON.parse(fs.readFileSync(FILE, 'utf8')) || {};
    } catch {
      this.data = {};
    }
  }

  save() {
    writeJsonAtomic(FILE, this.data);
  }

  get clientId() {
    return config.get('spotify')?.clientId || '';
  }

  get connected() {
    return !!this.data.refreshToken && !!this.clientId;
  }

  state() {
    return {
      configured: !!this.clientId,
      connected: this.connected,
      user: this.data.user || null,
      premium: this.data.premium ?? null, // null = まだ分からない
      premiumCheckedAt: this.data.premiumCheckedAt || null,
      lastError: this.lastError,
      redirectUri: `http://127.0.0.1:${config.get('port')}${REDIRECT_PATH}`,
    };
  }

  emitState() {
    this.emit('state', this.state());
  }

  setPremium(value, reason) {
    if (this.data.premium === value) return;
    this.data.premium = value;
    this.data.premiumCheckedAt = Date.now();
    if (reason) log('Spotify:', reason);
    this.save();
    this.emitState();
  }

  // ---------------------------------------------------------------- ログイン
  loginUrl(returnTo) {
    if (!this.clientId) throw Object.assign(new Error('Spotify の Client ID が設定されていません'), { status: 409 });
    const verifier = b64url(crypto.randomBytes(48));
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    const state = b64url(crypto.randomBytes(16));
    for (const [k, v] of this.pending) if (Date.now() - v.at > 15 * 60 * 1000) this.pending.delete(k);
    this.pending.set(state, { verifier, returnTo, at: Date.now() });
    const q = new URLSearchParams({
      client_id: this.clientId,
      response_type: 'code',
      redirect_uri: this.state().redirectUri,
      code_challenge_method: 'S256',
      code_challenge: challenge,
      state,
      scope: SCOPES.join(' '),
    });
    return `${ACCOUNTS}/authorize?${q}`;
  }

  async callback(params) {
    const st = this.pending.get(params.get('state') || '');
    if (!st) throw Object.assign(new Error('ログインの有効期限が切れました。もう一度お試しください'), { status: 400 });
    this.pending.delete(params.get('state'));
    if (params.get('error')) throw Object.assign(new Error(`Spotify でのログインが中止されました（${params.get('error')}）`), { status: 400, returnTo: st.returnTo });
    const tok = await this.tokenRequest({
      grant_type: 'authorization_code',
      code: params.get('code') || '',
      redirect_uri: this.state().redirectUri,
      code_verifier: st.verifier,
    });
    this.data = { ...this.data, premium: null };
    this.applyToken(tok);
    try {
      const me = await this.api('GET', '/me');
      this.data.user = { id: me.id, name: me.display_name || me.id };
      // 旧仕様（product が返る場合）にも対応
      if (me.product) this.data.premium = me.product === 'premium';
    } catch (e) {
      this.lastError = e.message;
    }
    this.save();
    this.emitState();
    return st.returnTo;
  }

  logout() {
    this.data = {};
    this.lastError = null;
    try {
      fs.rmSync(FILE, { force: true });
    } catch {
      /* 無視 */
    }
    this.emitState();
  }

  async tokenRequest(body) {
    const res = await fetch(`${ACCOUNTS}/api/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: this.clientId, ...body }),
      signal: AbortSignal.timeout(15000),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(`Spotify の認証に失敗しました（${json.error_description || json.error || res.status}）`);
      err.status = res.status === 400 ? 401 : 502;
      err.oauth = json.error;
      throw err;
    }
    return json;
  }

  applyToken(tok) {
    this.data.accessToken = tok.access_token;
    if (tok.refresh_token) this.data.refreshToken = tok.refresh_token;
    this.data.expiresAt = Date.now() + (tok.expires_in || 3600) * 1000;
    this.data.scope = tok.scope || this.data.scope;
    this.save();
  }

  async accessToken() {
    if (!this.connected) throw Object.assign(new Error('Spotify に接続していません'), { status: 409 });
    if (this.data.accessToken && Date.now() < this.data.expiresAt - 60000) return this.data.accessToken;
    if (!this.refreshing) {
      this.refreshing = this.tokenRequest({ grant_type: 'refresh_token', refresh_token: this.data.refreshToken })
        .then((tok) => this.applyToken(tok))
        .catch((e) => {
          if (e.oauth === 'invalid_grant') {
            // 連携が取り消された・期限切れ → 接続し直してもらう
            log('Spotify: 再ログインが必要です', e.message);
            this.data = { user: this.data.user };
            this.save();
            this.emitState();
          }
          throw e;
        })
        .finally(() => {
          this.refreshing = null;
        });
    }
    await this.refreshing;
    return this.data.accessToken;
  }

  /** Web API の呼び出し。Premium 切れなどの状態もここで拾う */
  async api(method, pathname, { query, body, retry = true } = {}) {
    const token = await this.accessToken();
    const url = `${API}${pathname}${query ? `?${new URLSearchParams(Object.entries(query).filter(([, v]) => v != null && v !== ''))}` : ''}`;
    const res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
    if (res.status === 401 && retry) {
      this.data.expiresAt = 0;
      return this.api(method, pathname, { query, body, retry: false });
    }
    if (res.status === 429 && retry) {
      const wait = Math.min(10, Number(res.headers.get('retry-after')) || 2);
      await new Promise((r) => setTimeout(r, wait * 1000));
      return this.api(method, pathname, { query, body, retry: false });
    }
    if (res.status === 204 || res.status === 202) return null;
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      const reason = json?.error?.reason || '';
      const msg = json?.error?.message || `HTTP ${res.status}`;
      if (res.status === 403 && (reason === 'PREMIUM_REQUIRED' || /premium/i.test(msg))) {
        this.setPremium(false, `Premium が必要な操作が拒否されました (${pathname})`);
        throw Object.assign(new Error('Spotify Premium が必要です。Premium が切れている場合、再生は Spotify アプリで直接行ってください'), { status: 403, premiumRequired: true });
      }
      if (res.status === 404 && reason === 'NO_ACTIVE_DEVICE') {
        throw Object.assign(new Error('再生できる端末がありません。スマホや PC で Spotify アプリを開いてください'), { status: 409, noDevice: true });
      }
      if (res.status === 403 && /user may not be registered|not registered/i.test(msg)) {
        throw Object.assign(new Error('この Spotify アカウントはアプリの利用者に登録されていません（開発者ページの User Management で追加してください）'), { status: 403 });
      }
      this.lastError = `${pathname}: ${msg}`;
      throw Object.assign(new Error(`Spotify: ${msg}`), { status: res.status >= 500 ? 502 : res.status });
    }
    // 再生の操作が通った = Premium
    if (pathname.startsWith('/me/player') && method !== 'GET') this.setPremium(true);
    return json;
  }

  // ---------------------------------------------------------------- 画面用に形をそろえる
  static img(images, size = 300) {
    if (!images?.length) return null;
    const sorted = [...images].sort((a, b) => (a.width || 0) - (b.width || 0));
    return (sorted.find((i) => (i.width || 0) >= size) || sorted[sorted.length - 1]).url;
  }

  static track(t, album) {
    if (!t || t.type === 'episode') return null;
    const al = t.album || album || {};
    return {
      id: t.id,
      uri: t.uri,
      name: t.name,
      artists: (t.artists || []).map((a) => ({ id: a.id, name: a.name })),
      album: al.id ? { id: al.id, name: al.name, image: SpotifyService.img(al.images, 64), imageLg: SpotifyService.img(al.images, 300) } : null,
      duration: (t.duration_ms || 0) / 1000,
      explicit: !!t.explicit,
      playable: t.is_playable !== false,
      url: t.external_urls?.spotify || `https://open.spotify.com/track/${t.id}`,
      trackNumber: t.track_number,
      discNumber: t.disc_number,
    };
  }

  static album(a) {
    return {
      id: a.id,
      uri: a.uri,
      name: a.name,
      artists: (a.artists || []).map((x) => ({ id: x.id, name: x.name })),
      image: SpotifyService.img(a.images, 300),
      year: (a.release_date || '').slice(0, 4),
      total: a.total_tracks,
      type: a.album_type,
      url: a.external_urls?.spotify,
    };
  }

  static playlist(p) {
    return {
      id: p.id,
      uri: p.uri,
      name: p.name,
      owner: p.owner?.display_name || p.owner?.id || '',
      image: SpotifyService.img(p.images, 300),
      total: p.items?.total ?? p.tracks?.total ?? null,
      url: p.external_urls?.spotify,
    };
  }

  static artist(a) {
    return { id: a.id, uri: a.uri, name: a.name, image: SpotifyService.img(a.images, 300), url: a.external_urls?.spotify };
  }

  static player(p) {
    if (!p) return null;
    return {
      isPlaying: !!p.is_playing,
      progress: (p.progress_ms || 0) / 1000,
      shuffle: !!p.shuffle_state,
      repeat: p.repeat_state,
      device: p.device ? { id: p.device.id, name: p.device.name, type: p.device.type, volume: p.device.volume_percent } : null,
      track: SpotifyService.track(p.item),
      at: Date.now(),
    };
  }

  // ---------------------------------------------------------------- ルーティング
  async handle(req, res, url, info, { sendJson, readBody, httpError, hostOnly }) {
    const p = url.pathname.slice('/api/spotify'.length);
    const method = req.method;
    const S = SpotifyService;
    const ok = (obj) => sendJson(req, res, 200, obj);
    let m;

    if (p === '/status' && method === 'GET') return ok(this.state());

    if (p === '/login' && method === 'GET') {
      hostOnly();
      // ログイン後に戻る場所（このサーバーのページだけ許可）
      let returnTo = '/#/spotify';
      const r = url.searchParams.get('return');
      if (r && /^\/[^/\\]/.test(r)) returnTo = r;
      const origin = isAllowedHost(req.headers.host) ? `http://${req.headers.host}` : '';
      res.writeHead(302, { Location: this.loginUrl(origin + returnTo), 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (p === '/callback' && method === 'GET') {
      let back = '/#/spotify';
      try {
        back = (await this.callback(url.searchParams)) || back;
      } catch (e) {
        const to = e.returnTo || back;
        res.writeHead(302, { Location: `${to}${to.includes('?') ? '&' : '?'}spotifyError=${encodeURIComponent(e.message)}`, 'Cache-Control': 'no-store' });
        return res.end();
      }
      res.writeHead(302, { Location: back, 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (p === '/logout' && method === 'POST') {
      hostOnly();
      this.logout();
      return ok(this.state());
    }
    if (p === '/premium-check' && method === 'POST') {
      // SDK から「Premium ではない」と通知されたとき
      const { premium } = await readBody(req);
      if (typeof premium === 'boolean') this.setPremium(premium, premium ? null : '再生プレーヤーがアカウントを拒否しました（Premium ではない可能性）');
      return ok(this.state());
    }
    // PC のブラウザで再生するための一時トークン（Web Playback SDK 用）
    if (p === '/token' && method === 'GET') {
      hostOnly();
      return ok({ accessToken: await this.accessToken(), expiresAt: this.data.expiresAt });
    }

    if (!this.connected) throw httpError(409, 'Spotify に接続していません');

    if (p === '/search' && method === 'GET') {
      const q = (url.searchParams.get('q') || '').trim();
      if (!q) return ok({ tracks: [], albums: [], artists: [], playlists: [] });
      const type = url.searchParams.get('type') || 'track,album,artist,playlist';
      const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
      // 2026 年の仕様変更で 1 回に取れるのは最大 10 件
      const r = await this.api('GET', '/search', { query: { q, type, limit: 10, offset, market: 'from_token' } });
      return ok({
        tracks: (r.tracks?.items || []).filter(Boolean).map((t) => S.track(t)).filter(Boolean),
        albums: (r.albums?.items || []).filter(Boolean).map(S.album),
        artists: (r.artists?.items || []).filter(Boolean).map(S.artist),
        playlists: (r.playlists?.items || []).filter(Boolean).map(S.playlist),
        more: { tracks: !!r.tracks?.next, albums: !!r.albums?.next, artists: !!r.artists?.next, playlists: !!r.playlists?.next },
      });
    }
    if (p === '/playlists' && method === 'GET') {
      const items = [];
      for (let off = 0; off < 500; off += 50) {
        const r = await this.api('GET', '/me/playlists', { query: { limit: 50, offset: off } });
        items.push(...(r.items || []).filter(Boolean).map(S.playlist));
        if (!r.next) break;
      }
      return ok({ items });
    }
    if ((m = /^\/playlist\/(\w+)$/.exec(p)) && method === 'GET') {
      const pl = await this.api('GET', `/playlists/${m[1]}`, { query: { market: 'from_token' } });
      const tracks = [];
      for (let off = 0; off < 1000; off += 100) {
        const r = await this.api('GET', `/playlists/${m[1]}/items`, { query: { limit: 100, offset: off, market: 'from_token' } });
        tracks.push(...(r.items || []).map((it) => S.track(it.item || it.track)).filter(Boolean));
        if (!r.next) break;
      }
      return ok({ playlist: S.playlist(pl), tracks });
    }
    if (p === '/saved' && method === 'GET') {
      const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
      const r = await this.api('GET', '/me/tracks', { query: { limit: 50, offset, market: 'from_token' } });
      return ok({ tracks: (r.items || []).map((it) => S.track(it.track || it.item)).filter(Boolean), total: r.total, next: r.next ? offset + 50 : null });
    }
    if ((m = /^\/album\/(\w+)$/.exec(p)) && method === 'GET') {
      const al = await this.api('GET', `/albums/${m[1]}`, { query: { market: 'from_token' } });
      const tracks = (al.tracks?.items || []).map((t) => S.track(t, al)).filter(Boolean);
      let next = al.tracks?.next ? 50 : null;
      while (next != null && next < 500) {
        const r = await this.api('GET', `/albums/${m[1]}/tracks`, { query: { limit: 50, offset: next, market: 'from_token' } });
        tracks.push(...(r.items || []).map((t) => S.track(t, al)).filter(Boolean));
        next = r.next ? next + 50 : null;
      }
      return ok({ album: S.album(al), tracks });
    }
    if ((m = /^\/artist\/(\w+)$/.exec(p)) && method === 'GET') {
      const [ar, albums] = await Promise.all([
        this.api('GET', `/artists/${m[1]}`),
        this.api('GET', `/artists/${m[1]}/albums`, { query: { include_groups: 'album,single', limit: 50, market: 'from_token' } }),
      ]);
      return ok({ artist: S.artist(ar), albums: (albums.items || []).map(S.album) });
    }

    // ---------------- 再生（Spotify Connect）
    if (p === '/devices' && method === 'GET') {
      const r = await this.api('GET', '/me/player/devices');
      return ok({ devices: (r?.devices || []).map((d) => ({ id: d.id, name: d.name, type: d.type, active: d.is_active, restricted: d.is_restricted, volume: d.volume_percent })) });
    }
    if (p === '/player' && method === 'GET') {
      return ok({ player: S.player(await this.api('GET', '/me/player', { query: { market: 'from_token' } })), premium: this.data.premium ?? null });
    }
    if (p === '/play' && method === 'POST') {
      const body = await readBody(req);
      const payload = {};
      if (body.contextUri) payload.context_uri = String(body.contextUri);
      if (Array.isArray(body.uris)) payload.uris = body.uris.slice(0, 100).map(String);
      if (body.offset != null) payload.offset = typeof body.offset === 'number' ? { position: body.offset } : { uri: String(body.offset) };
      if (body.positionMs) payload.position_ms = Math.max(0, Number(body.positionMs) || 0);
      const query = body.deviceId ? { device_id: String(body.deviceId) } : undefined;
      if (body.deviceId && body.transfer) await this.api('PUT', '/me/player', { body: { device_ids: [String(body.deviceId)], play: false } }).catch(() => {});
      await this.api('PUT', '/me/player/play', { query, body: Object.keys(payload).length ? payload : undefined });
      return ok({ ok: true });
    }
    if (p === '/control' && method === 'POST') {
      const { action, value, deviceId } = await readBody(req);
      const q = deviceId ? { device_id: String(deviceId) } : {};
      const calls = {
        pause: () => this.api('PUT', '/me/player/pause', { query: q }),
        resume: () => this.api('PUT', '/me/player/play', { query: q }),
        next: () => this.api('POST', '/me/player/next', { query: q }),
        prev: () => this.api('POST', '/me/player/previous', { query: q }),
        seek: () => this.api('PUT', '/me/player/seek', { query: { ...q, position_ms: Math.max(0, Math.round(Number(value) * 1000) || 0) } }),
        volume: () => this.api('PUT', '/me/player/volume', { query: { ...q, volume_percent: Math.max(0, Math.min(100, Math.round(Number(value)) || 0)) } }),
        shuffle: () => this.api('PUT', '/me/player/shuffle', { query: { ...q, state: value ? 'true' : 'false' } }),
        repeat: () => this.api('PUT', '/me/player/repeat', { query: { ...q, state: ['off', 'context', 'track'].includes(value) ? value : 'off' } }),
        transfer: () => this.api('PUT', '/me/player', { body: { device_ids: [String(value)], play: true } }),
        queue: () => this.api('POST', '/me/player/queue', { query: { ...q, uri: String(value) } }),
      };
      if (!calls[action]) throw httpError(400, 'unknown action');
      await calls[action]();
      return ok({ ok: true });
    }
    throw httpError(404, 'not found');
  }
}

export const spotify = new SpotifyService();
