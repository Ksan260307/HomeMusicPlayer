// 設定の読み書き（data/config.json）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PUBLIC_DIR = path.join(ROOT, 'public');
export const DATA_DIR = process.env.HMP_DATA_DIR
  ? path.resolve(process.env.HMP_DATA_DIR)
  : path.join(ROOT, 'data');

const CONFIG_FILE = path.join(DATA_DIR, 'config.json');

const DEFAULTS = {
  musicFolders: [],
  port: 8686,
  // LAN 内の他の端末からのアクセスにトークン（QRコードに含まれる）を必須にする
  requireToken: true,
  token: null,
  serverName: os.hostname(),
  // 歌詞: 使う取得元と、AI 解析の設定
  lyrics: {
    // 歌ネットは自動取得をボット対策で止めているため既定では使わない
    sources: { lrclib: true, vocadb: true, utanet: false, jlyric: true },
    aiAuto: true, // 再生中・次に再生する曲を自動で AI 解析する
    writeLrc: false, // 曲と同じフォルダに .lrc ファイルも保存する
    instArtists: [], // この歌手の曲は歌詞を探さずインストとして扱う（ギタリスト・ピアニストなど）
  },
  // Spotify 連携（Client ID は Spotify の開発者ページで作成）
  spotify: { clientId: '' },
};

fs.mkdirSync(DATA_DIR, { recursive: true });

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--music' && argv[i + 1]) out.music = argv[++i];
    else if (a.startsWith('--music=')) out.music = a.slice(8);
    else if (a === '--port' && argv[i + 1]) out.port = Number(argv[++i]);
    else if (a.startsWith('--port=')) out.port = Number(a.slice(7));
    else if (a === '--no-open') out.noOpen = true;
  }
  return out;
}

export const args = parseArgs(process.argv.slice(2));

class Config {
  constructor() {
    const saved = readJson(CONFIG_FILE) || {};
    this.data = { ...DEFAULTS, ...saved };
    let dirty = !fs.existsSync(CONFIG_FILE);
    if (!this.data.token) {
      this.data.token = crypto.randomBytes(18).toString('base64url');
      dirty = true;
    }
    const envMusic = process.env.HMP_MUSIC;
    const cliMusic = args.music || envMusic;
    if (cliMusic) {
      const p = path.resolve(cliMusic);
      if (!this.data.musicFolders.includes(p)) {
        this.data.musicFolders = [p, ...this.data.musicFolders.filter((f) => f !== p)];
        dirty = true;
      }
    }
    if (args.port) this.data.port = args.port;
    else if (process.env.HMP_PORT) this.data.port = Number(process.env.HMP_PORT);
    if (dirty) this.save();
  }

  get(key) {
    return this.data[key];
  }

  update(patch) {
    const next = { ...this.data };
    if (Array.isArray(patch.musicFolders)) {
      next.musicFolders = [...new Set(patch.musicFolders.map((p) => String(p).trim()).filter(Boolean).map((p) => path.resolve(p)))];
    }
    if (typeof patch.requireToken === 'boolean') next.requireToken = patch.requireToken;
    if (typeof patch.serverName === 'string' && patch.serverName.trim()) next.serverName = patch.serverName.trim().slice(0, 60);
    if (patch.lyrics && typeof patch.lyrics === 'object') {
      const cur = { ...DEFAULTS.lyrics, ...next.lyrics };
      const sources = { ...DEFAULTS.lyrics.sources, ...cur.sources };
      for (const k of Object.keys(DEFAULTS.lyrics.sources)) if (typeof patch.lyrics.sources?.[k] === 'boolean') sources[k] = patch.lyrics.sources[k];
      next.lyrics = {
        ...cur,
        sources,
        aiAuto: typeof patch.lyrics.aiAuto === 'boolean' ? patch.lyrics.aiAuto : cur.aiAuto,
        writeLrc: typeof patch.lyrics.writeLrc === 'boolean' ? patch.lyrics.writeLrc : cur.writeLrc,
        instArtists: Array.isArray(patch.lyrics.instArtists)
          ? [...new Set(patch.lyrics.instArtists.map((a) => String(a).trim().slice(0, 100)).filter(Boolean))].slice(0, 300)
          : cur.instArtists,
      };
    }
    if (patch.spotify && typeof patch.spotify === 'object' && typeof patch.spotify.clientId === 'string') {
      next.spotify = { ...DEFAULTS.spotify, ...next.spotify, clientId: patch.spotify.clientId.trim().replace(/[^0-9a-f]/gi, '').slice(0, 64) };
    }
    this.data = next;
    this.save();
    return this.data;
  }

  regenerateToken() {
    this.data.token = crypto.randomBytes(18).toString('base64url');
    this.save();
    return this.data.token;
  }

  save() {
    writeJsonAtomic(CONFIG_FILE, this.data);
  }

  // クライアントへ返してよい形
  publicView() {
    return {
      musicFolders: this.data.musicFolders,
      port: this.data.port,
      requireToken: this.data.requireToken,
      serverName: this.data.serverName,
      lyrics: this.lyrics,
      spotify: { clientId: this.data.spotify?.clientId || '' },
    };
  }

  get lyrics() {
    const l = { ...DEFAULTS.lyrics, ...this.data.lyrics };
    return { ...l, sources: { ...DEFAULTS.lyrics.sources, ...l.sources } };
  }
}

export const config = new Config();
