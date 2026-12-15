// プレイリスト・再生回数・お気に入りの保存
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { DATA_DIR, writeJsonAtomic } from './config.js';

const PLAYLIST_FILE = path.join(DATA_DIR, 'playlists.json');
const STATS_FILE = path.join(DATA_DIR, 'stats.json');

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

class Store extends EventEmitter {
  constructor() {
    super();
    this.playlists = readJson(PLAYLIST_FILE, []);
    // stats: { [trackId]: { pc: 再生回数, lp: 最終再生(ms), fav: 1 } }
    this.stats = readJson(STATS_FILE, {});
    this.statsTimer = null;
  }

  savePlaylists() {
    writeJsonAtomic(PLAYLIST_FILE, this.playlists);
    this.emit('playlists', this.playlists);
  }

  saveStatsSoon() {
    clearTimeout(this.statsTimer);
    this.statsTimer = setTimeout(() => writeJsonAtomic(STATS_FILE, this.stats), 2000);
  }

  flush() {
    clearTimeout(this.statsTimer);
    writeJsonAtomic(STATS_FILE, this.stats);
  }

  createPlaylist(name, trackIds = []) {
    const now = Date.now();
    const pl = {
      id: crypto.randomBytes(6).toString('base64url'),
      name: String(name || '新規プレイリスト').slice(0, 100),
      trackIds: trackIds.filter((x) => typeof x === 'string'),
      createdAt: now,
      updatedAt: now,
    };
    this.playlists.push(pl);
    this.savePlaylists();
    return pl;
  }

  updatePlaylist(id, patch) {
    const pl = this.playlists.find((p) => p.id === id);
    if (!pl) return null;
    if (typeof patch.name === 'string' && patch.name.trim()) pl.name = patch.name.trim().slice(0, 100);
    if (Array.isArray(patch.trackIds)) pl.trackIds = patch.trackIds.filter((x) => typeof x === 'string');
    if (Array.isArray(patch.add)) pl.trackIds.push(...patch.add.filter((x) => typeof x === 'string'));
    pl.updatedAt = Date.now();
    this.savePlaylists();
    return pl;
  }

  deletePlaylist(id) {
    const before = this.playlists.length;
    this.playlists = this.playlists.filter((p) => p.id !== id);
    if (this.playlists.length !== before) this.savePlaylists();
    return before !== this.playlists.length;
  }

  played(trackId) {
    const s = this.stats[trackId] || (this.stats[trackId] = {});
    s.pc = (s.pc || 0) + 1;
    s.lp = Date.now();
    this.saveStatsSoon();
    this.emit('stat', trackId, s);
    return s;
  }

  setFavorite(trackId, fav) {
    const s = this.stats[trackId] || (this.stats[trackId] = {});
    if (fav) s.fav = 1;
    else delete s.fav;
    this.saveStatsSoon();
    this.emit('stat', trackId, s);
    return s;
  }
}

export const store = new Store();
