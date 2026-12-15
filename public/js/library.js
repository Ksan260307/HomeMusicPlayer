// クライアント側のライブラリデータ（曲・アルバム・アーティスト・ジャンル・プレイリスト・統計）
import { api } from './api.js';
import { Emitter, collator, sortKey, normalize } from './util.js';

const probe = document.createElement('audio');

class LibraryStore extends Emitter {
  constructor() {
    super();
    this.version = null;
    this.loaded = false;
    this.tracks = [];
    this.trackById = new Map();
    this.albums = [];
    this.albumById = new Map();
    this.artists = [];
    this.artistByName = new Map();
    this.genres = [];
    this.genreByName = new Map();
    this.playlists = [];
    this.stats = {};
    this.playableByMime = new Map();
    this._sortCache = new Map();
  }

  async load() {
    const [lib, playlists, stats] = await Promise.all([api.get('/api/library'), api.get('/api/playlists'), api.get('/api/stats')]);
    this.setLibrary(lib);
    this.playlists = playlists || [];
    this.stats = stats || {};
    this.loaded = true;
    this.emit('change');
  }

  async reload() {
    const lib = await api.get('/api/library');
    this.setLibrary(lib);
    this.emit('change');
  }

  setLibrary(lib) {
    this.version = lib.version;
    this._sortCache.clear();
    const albumById = new Map();
    for (const a of lib.albums) {
      a._sk = sortKey(a.t);
      a._ak = sortKey(a.a);
      a._s = normalize(`${a.t} ${a.a}`);
      albumById.set(a.id, a);
    }
    const trackById = new Map();
    for (const t of lib.tracks) {
      const al = albumById.get(t.al);
      t.album = al;
      t.artist = t.a || al?.a || '不明なアーティスト';
      t._s = normalize(`${t.t} ${t.artist} ${al?.t || ''} ${al?.a || ''}`);
      trackById.set(t.id, t);
    }
    for (const a of lib.albums) a.tracks = a.tr.map((id) => trackById.get(id)).filter(Boolean);

    // アーティスト（アルバムアーティスト基準。コンピレーション参加曲は「その他の曲」）
    const artistByName = new Map();
    const getArtist = (name) => {
      let ar = artistByName.get(name);
      if (!ar) {
        ar = { name, albums: [], extraTracks: [], _sk: sortKey(name), _s: normalize(name) };
        artistByName.set(name, ar);
      }
      return ar;
    };
    for (const a of lib.albums) getArtist(a.a).albums.push(a);
    for (const t of lib.tracks) {
      if (t.a && t.album && t.a !== t.album.a && artistByName.has(t.a)) artistByName.get(t.a).extraTracks.push(t);
    }
    const artists = [...artistByName.values()].sort((x, y) => collator.compare(x._sk, y._sk));
    for (const ar of artists) ar.albums.sort((x, y) => (x.y || 9999) - (y.y || 9999) || collator.compare(x._sk, y._sk));

    // ジャンル
    const genreByName = new Map();
    for (const t of lib.tracks) {
      if (!t.g) continue;
      let g = genreByName.get(t.g);
      if (!g) {
        g = { name: t.g, tracks: [], albums: new Set() };
        genreByName.set(t.g, g);
      }
      g.tracks.push(t);
      if (t.album) g.albums.add(t.album);
    }
    const genres = [...genreByName.values()].sort((x, y) => collator.compare(x.name, y.name));

    this.tracks = lib.tracks;
    this.trackById = trackById;
    this.albums = lib.albums.sort((x, y) => collator.compare(x._sk, y._sk) || collator.compare(x._ak, y._ak));
    this.albumById = albumById;
    this.artists = artists;
    this.artistByName = artistByName;
    this.genres = genres;
    this.genreByName = genreByName;
  }

  // ---- 再生可否（ブラウザが対応していない形式を判定）
  canPlay(t) {
    if (!t) return false;
    let ok = this.playableByMime.get(t.m);
    if (ok === undefined) {
      ok = !!probe.canPlayType(t.m) || !!probe.canPlayType(t.m.split(';')[0]);
      if (t.m.includes('alac')) ok = !!probe.canPlayType(t.m);
      this.playableByMime.set(t.m, ok);
    }
    return ok;
  }

  // ---- 並べ替え済みの曲一覧（キャッシュ）
  sortedTracks(key = 'title', dir = 1, list = this.tracks, cacheKey = 'all') {
    const ck = `${cacheKey}|${key}|${dir}|${this.version}|${key === 'plays' || key === 'fav' ? JSON.stringify(this._statsVersion || 0) : ''}`;
    if (this._sortCache.has(ck)) return this._sortCache.get(ck);
    const cmpTitle = (a, b) => collator.compare(a.t, b.t);
    const cmpAlbumOrder = (a, b) =>
      collator.compare(a.album?._sk || '', b.album?._sk || '') || (a.dn || 0) - (b.dn || 0) || (a.tn || 999) - (b.tn || 999);
    const cmps = {
      title: cmpTitle,
      artist: (a, b) => collator.compare(sortKey(a.artist), sortKey(b.artist)) || cmpAlbumOrder(a, b),
      album: (a, b) => cmpAlbumOrder(a, b),
      time: (a, b) => (a.d || 0) - (b.d || 0),
      genre: (a, b) => collator.compare(a.g || '￿', b.g || '￿') || cmpTitle(a, b),
      year: (a, b) => (a.y || 0) - (b.y || 0) || cmpAlbumOrder(a, b),
      added: (a, b) => (a.add || 0) - (b.add || 0),
      plays: (a, b) => this.playCount(a.id) - this.playCount(b.id) || cmpTitle(a, b),
      fav: (a, b) => (this.isFav(a.id) ? 1 : 0) - (this.isFav(b.id) ? 1 : 0) || cmpTitle(a, b),
    };
    const cmp = cmps[key] || cmpTitle;
    const out = list.slice().sort((a, b) => dir * cmp(a, b));
    if (this._sortCache.size > 30) this._sortCache.clear();
    this._sortCache.set(ck, out);
    return out;
  }

  // ---- 検索
  search(q) {
    const tokens = (q || '').split(/[\s　]+/).map(normalize).filter(Boolean);
    if (!tokens.length) return null;
    const match = (s) => tokens.every((tk) => s.includes(tk));
    return {
      artists: this.artists.filter((a) => match(a._s)),
      albums: this.albums.filter((a) => match(a._s)),
      tracks: this.tracks.filter((t) => match(t._s)),
    };
  }

  // ---- 統計
  playCount(id) {
    return this.stats[id]?.pc || 0;
  }
  isFav(id) {
    return !!this.stats[id]?.fav;
  }
  lastPlayed(id) {
    return this.stats[id]?.lp || 0;
  }
  setStat(id, s) {
    this.stats[id] = s;
    this._statsVersion = (this._statsVersion || 0) + 1;
    this.emit('stats', id);
  }
  async toggleFav(id) {
    const s = await api.post('/api/stats/fav', { id, fav: !this.isFav(id) });
    this.setStat(id, s);
    return !!s.fav;
  }
  recordPlay(id) {
    api.post('/api/stats/played', { id }).then((s) => this.setStat(id, s)).catch(() => {});
  }

  favorites() {
    return this.tracks.filter((t) => this.isFav(t.id));
  }
  topPlayed(n = 50) {
    return this.tracks
      .filter((t) => this.playCount(t.id) > 0)
      .sort((a, b) => this.playCount(b.id) - this.playCount(a.id) || this.lastPlayed(b.id) - this.lastPlayed(a.id))
      .slice(0, n);
  }
  recentlyPlayed(n = 50) {
    return this.tracks
      .filter((t) => this.lastPlayed(t.id) > 0)
      .sort((a, b) => this.lastPlayed(b.id) - this.lastPlayed(a.id))
      .slice(0, n);
  }
  recentlyAddedAlbums() {
    return this.albums.slice().sort((a, b) => (b.add || 0) - (a.add || 0));
  }

  // ---- プレイリスト
  setPlaylists(list) {
    this.playlists = list || [];
    this.emit('playlists');
  }
  playlist(id) {
    return this.playlists.find((p) => p.id === id);
  }
  playlistTracks(id) {
    const pl = this.playlist(id);
    return pl ? pl.trackIds.map((tid) => this.trackById.get(tid)).filter(Boolean) : [];
  }
  async createPlaylist(name, trackIds = []) {
    const pl = await api.post('/api/playlists', { name, trackIds });
    if (!this.playlist(pl.id)) this.playlists.push(pl);
    this.emit('playlists');
    return pl;
  }
  async addToPlaylist(id, trackIds) {
    const pl = await api.put(`/api/playlists/${id}`, { add: trackIds });
    this.replacePlaylist(pl);
    return pl;
  }
  async setPlaylistTracks(id, trackIds) {
    const pl = await api.put(`/api/playlists/${id}`, { trackIds });
    this.replacePlaylist(pl);
    return pl;
  }
  async renamePlaylist(id, name) {
    const pl = await api.put(`/api/playlists/${id}`, { name });
    this.replacePlaylist(pl);
    return pl;
  }
  async deletePlaylist(id) {
    await api.del(`/api/playlists/${id}`);
    this.playlists = this.playlists.filter((p) => p.id !== id);
    this.emit('playlists');
  }
  replacePlaylist(pl) {
    const i = this.playlists.findIndex((p) => p.id === pl.id);
    if (i >= 0) this.playlists[i] = pl;
    else this.playlists.push(pl);
    this.emit('playlists');
  }
}

export const lib = new LibraryStore();
