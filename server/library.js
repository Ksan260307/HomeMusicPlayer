// 音楽ライブラリのスキャン・キャッシュ・検索用インデックス
import fs from 'node:fs/promises';
import fss from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { parseFile } from 'music-metadata';
import { DATA_DIR, writeJsonAtomic } from './config.js';
import { log } from './log.js';

const CACHE_FILE = path.join(DATA_DIR, 'library.json');
const CACHE_VERSION = 3;

export const AUDIO_EXT = new Set([
  '.mp3', '.m4a', '.m4b', '.mp4', '.aac', '.flac', '.ogg', '.oga', '.opus',
  '.wav', '.webm', '.wma', '.aif', '.aiff',
]);

const isWin = process.platform === 'win32';
const normPath = (p) => (isWin ? path.normalize(p).toLowerCase() : path.normalize(p));
const hashId = (s) => crypto.createHash('sha1').update(s).digest('base64url').slice(0, 12);

// ---- 文字化け補正（Shift_JIS で書かれたのに ISO-8859-1 として読まれたタグ） ----
const sjisDecoder = new TextDecoder('shift_jis', { fatal: true });
const JP_RE = /[぀-ヿ㐀-鿿！-ﾟ]/;
const CP1252_REVERSE = new Map([
  [0x20ac, 0x80], [0x201a, 0x82], [0x0192, 0x83], [0x201e, 0x84], [0x2026, 0x85], [0x2020, 0x86],
  [0x2021, 0x87], [0x02c6, 0x88], [0x2030, 0x89], [0x0160, 0x8a], [0x2039, 0x8b], [0x0152, 0x8c],
  [0x017d, 0x8e], [0x2018, 0x91], [0x2019, 0x92], [0x201c, 0x93], [0x201d, 0x94], [0x2022, 0x95],
  [0x2013, 0x96], [0x2014, 0x97], [0x02dc, 0x98], [0x2122, 0x99], [0x0161, 0x9a], [0x203a, 0x9b],
  [0x0153, 0x9c], [0x017e, 0x9e], [0x0178, 0x9f],
]);

export function fixText(s) {
  if (typeof s !== 'string') return s;
  s = s.replace(/\u0000/g, '').trim();
  if (!s || !/[\u0080-ÿ]/.test(s)) return s;
  const bytes = [];
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (c <= 0xff) bytes.push(c);
    else if (CP1252_REVERSE.has(c)) bytes.push(CP1252_REVERSE.get(c));
    else return s; // 本当の Unicode 文字が混じっている → そのまま
  }
  try {
    const dec = sjisDecoder.decode(Uint8Array.from(bytes));
    if (JP_RE.test(dec)) return dec.trim();
  } catch {
    /* Shift_JIS として不正 → 元の文字列 */
  }
  return s;
}

function mimeFor(ext, codec, container) {
  const c = (codec || '').toLowerCase();
  const ct = (container || '').toLowerCase();
  switch (ext) {
    case '.mp3':
      return 'audio/mpeg';
    case '.m4a':
    case '.m4b':
    case '.mp4':
      if (c.includes('alac')) return 'audio/mp4; codecs="alac"';
      if (c.includes('flac')) return 'audio/mp4; codecs="flac"';
      return 'audio/mp4; codecs="mp4a.40.2"';
    case '.aac':
      return ct.includes('adts') ? 'audio/aac' : 'audio/aac';
    case '.flac':
      return 'audio/flac';
    case '.ogg':
    case '.oga':
      return c.includes('opus') ? 'audio/ogg; codecs="opus"' : 'audio/ogg; codecs="vorbis"';
    case '.opus':
      return 'audio/ogg; codecs="opus"';
    case '.wav':
      return 'audio/wav';
    case '.webm':
      return 'audio/webm';
    case '.wma':
      return 'audio/x-ms-wma';
    case '.aif':
    case '.aiff':
      return 'audio/aiff';
    default:
      return 'application/octet-stream';
  }
}

const first = (v) => (Array.isArray(v) ? v[0] : v);

function cleanGenre(g) {
  g = fixText(first(g) || '');
  // ID3v1 数値ジャンル "(17)" などの残骸を除去
  return g.replace(/^\(\d+\)/, '').trim();
}

const DISC_DIR_RE = /^(disc|disk|cd)[\s._-]*\d+$/i;

/**
 * ファイル名の変更・移動の前後で同じ曲を対応づける（歌詞・再生回数などを引き継ぐため）
 *   曲はファイルの場所で見分けているので、名前を変えると別の曲として読み込まれる。
 *   消えた曲と新しく見つかった曲を、次の順で 1 対 1 に決まるものだけ組にする。
 *   1) 同じフォルダで、先頭のトラック番号を除いたファイル名が同じ（番号の付け直し）
 *   2) 同じアルバムのフォルダ（Disc 1 などは親）で、同じファイル名（Disc フォルダの作成・解消）
 *   3) 曲名・歌手・アルバムのタグと長さが同じ（フォルダごとの名前の変更・移動）
 */
export function pairMoves(gone, fresh) {
  const stem = (t) => path.basename(t.path, path.extname(t.path)).replace(/^\d{1,3}(?:-\d{1,3})?[\s._-]+/, '').trim().toLowerCase();
  const keys = [
    { key: (t) => `${normPath(path.dirname(t.path))}\u0000${stem(t)}`, tol: 2 },
    { key: (t) => `${normPath(t.dir)}\u0000${stem(t)}`, tol: 2 },
    { key: (t) => (t.t && t.d ? `${t.t.toLowerCase()}\u0000${(t.a || '').toLowerCase()}\u0000${(t.al || '').toLowerCase()}` : null), tol: 1 },
  ];
  const pairs = [];
  const used = new Set();
  const group = (list, key) => {
    const m = new Map();
    for (const t of list) {
      if (used.has(t.id)) continue;
      const k = key(t);
      if (!k) continue;
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(t);
    }
    return m;
  };
  for (const { key, tol } of keys) {
    const before = group(gone, key);
    const after = group(fresh, key);
    for (const [k, as] of before) {
      const bs = after.get(k);
      if (as.length !== 1 || bs?.length !== 1) continue;
      const [a, b] = [as[0], bs[0]];
      if (a.d && b.d && Math.abs(a.d - b.d) > tol) continue;
      pairs.push({ from: a, to: b });
      used.add(a.id);
      used.add(b.id);
    }
  }
  return pairs;
}

async function pLimit(items, limit, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
}

class Library extends EventEmitter {
  constructor() {
    super();
    this.folders = [];
    this.tracks = new Map(); // id -> track(内部用・パス付き)
    this.albums = new Map(); // albumId -> album
    this.version = 0;
    this.scanning = false;
    this.pendingScan = false;
    this.progress = null;
    this.watchers = [];
    this.watchTimer = null;
    this.ownWrites = new Map(); // このアプリが .lrc を書いたフォルダ → いつまで変更の通知を無視するか
    this._payload = null;
  }

  async init(folders) {
    this.folders = folders.map((f) => path.resolve(f));
    try {
      const raw = JSON.parse(await fs.readFile(CACHE_FILE, 'utf8'));
      if (raw.v === CACHE_VERSION && Array.isArray(raw.tracks)) {
        for (const t of raw.tracks) this.tracks.set(t.id, t);
        this.version = raw.version || Date.now();
        log(`ライブラリキャッシュ読み込み: ${this.tracks.size} 曲`);
      }
    } catch {
      /* キャッシュ無し */
    }
    this.buildIndexes();
    this.watch();
  }

  setFolders(folders) {
    this.folders = folders.map((f) => path.resolve(f));
    this.watch();
    return this.scan();
  }

  /** パスから曲を探す（フォルダ監視で、曲ファイルが本当に変わったかを確かめるため） */
  findByPath(p) {
    if (!this.pathIndex || this.pathIndex.tracks !== this.tracks) {
      const map = new Map();
      for (const t of this.tracks.values()) map.set(normPath(t.path), t);
      this.pathIndex = { tracks: this.tracks, map };
    }
    return this.pathIndex.map.get(normPath(p));
  }

  /** このアプリが音楽フォルダにファイル（.lrc）を書いたときは、そのフォルダの変更で読み直さない */
  noteOwnWrite(dir) {
    const now = Date.now();
    if (this.ownWrites.size > 500) for (const [k, until] of this.ownWrites) if (until < now) this.ownWrites.delete(k);
    this.ownWrites.set(path.resolve(dir).toLowerCase(), now + 10000);
  }

  // ---- フォルダ監視（追加・削除を自動で反映） ----
  watch() {
    for (const w of this.watchers) w.close();
    this.watchers = [];
    for (const folder of this.folders) {
      try {
        const w = fss.watch(folder, { recursive: true }, (_ev, name) => {
          if (!name) return;
          const ext = path.extname(String(name)).toLowerCase();
          if (ext && !AUDIO_EXT.has(ext) && !/\.(jpe?g|png)$/i.test(ext)) return;
          const full = path.resolve(folder, String(name));
          if ((this.ownWrites.get(full.toLowerCase()) || 0) > Date.now()) return;
          const rescan = () => {
            clearTimeout(this.watchTimer);
            this.watchTimer = setTimeout(() => this.scan().catch((e) => log('scan error', e)), 8000);
          };
          // 曲ファイルの「変更」は、再生や AI 解析で読んだだけ（最終アクセス日時の更新）のことが多い。
          // 更新日時と大きさが変わっていなければ読み直さない
          if (_ev === 'change' && AUDIO_EXT.has(ext)) {
            const known = this.findByPath(full);
            if (known) {
              fss.stat(full, (err, st) => {
                if (err || known.mt !== Math.round(st.mtimeMs) || known.sz !== st.size) rescan();
              });
              return;
            }
          }
          rescan();
        });
        w.on('error', () => {});
        this.watchers.push(w);
      } catch (e) {
        log(`フォルダ監視を開始できません: ${folder} (${e.code || e.message})`);
      }
    }
  }

  setProgress(p) {
    this.progress = p;
    const now = Date.now();
    if (!p || p.done === p.total || !this._lastProgress || now - this._lastProgress > 250) {
      this._lastProgress = now;
      this.emit('progress', p);
    }
  }

  async scan() {
    if (this.scanning) {
      this.pendingScan = true;
      return;
    }
    this.scanning = true;
    const started = Date.now();
    try {
      this.setProgress({ phase: 'listing', done: 0, total: 0 });
      const files = [];
      const missingFolders = [];
      for (const folder of this.folders) {
        if (!fss.existsSync(folder)) {
          missingFolders.push(folder);
          continue;
        }
        await this.walk(folder, folder, files);
        this.setProgress({ phase: 'listing', done: files.length, total: 0 });
      }

      // stat を取って変更があるものだけ解析
      const byPath = new Map();
      for (const t of this.tracks.values()) byPath.set(normPath(t.path), t);
      const next = new Map();
      const toParse = [];
      await pLimit(files, 32, async (f) => {
        try {
          const st = await fs.stat(f.path);
          const old = byPath.get(normPath(f.path));
          if (old && old.mt === Math.round(st.mtimeMs) && old.sz === st.size) {
            next.set(old.id, { ...old, root: f.root });
          } else {
            toParse.push({ ...f, st, old });
          }
        } catch {
          /* 消えたファイル */
        }
      });

      let done = 0;
      const total = toParse.length;
      this.setProgress({ phase: 'reading', done, total });
      await pLimit(toParse, 6, async (f) => {
        const t = await this.readTrack(f);
        if (t) next.set(t.id, t);
        done++;
        this.setProgress({ phase: 'reading', done, total });
      });

      const removed = [...this.tracks.keys()].filter((id) => !next.has(id)).length;
      const changed = total > 0 || removed > 0 || next.size !== this.tracks.size;
      // 未接続のフォルダ（外付けドライブ抜き等）の曲は残しておく
      if (missingFolders.length) {
        for (const t of this.tracks.values()) {
          if (missingFolders.some((m) => normPath(t.path).startsWith(normPath(m)))) next.set(t.id, t);
        }
      }
      // 消えた曲・新しく見つかった曲と、そのうち名前の変更・移動だったもの
      const gone = [...this.tracks.values()].filter((t) => !next.has(t.id));
      const fresh = [...next.values()].filter((t) => !this.tracks.has(t.id));
      const moves = gone.length && fresh.length ? pairMoves(gone, fresh) : [];
      this.tracks = next;
      this.pathIndex = null;
      if (changed) {
        this.version = Date.now();
        this.buildIndexes();
        await this.saveCache();
      }
      const movedNote = moves.length ? `, 名前の変更・移動 ${moves.length}` : '';
      log(`スキャン完了: ${next.size} 曲 (解析 ${total}, 削除 ${removed}${movedNote}) ${((Date.now() - started) / 1000).toFixed(1)}秒`);
      this.setProgress(null);
      if (gone.length || fresh.length) this.emit('changes', { moves, gone, fresh });
      this.emit('scanned', { changed, version: this.version, missingFolders });
    } finally {
      this.scanning = false;
      if (this.pendingScan) {
        this.pendingScan = false;
        setTimeout(() => this.scan().catch((e) => log('scan error', e)), 100);
      }
    }
  }

  async walk(root, dir, out) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name.startsWith('$') || e.name === 'System Volume Information') continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await this.walk(root, full, out);
      else if (e.isFile() && AUDIO_EXT.has(path.extname(e.name).toLowerCase())) out.push({ path: full, root });
    }
  }

  async readTrack({ path: file, root, st, old }) {
    const ext = path.extname(file).toLowerCase();
    let common = {};
    let format = {};
    try {
      const meta = await parseFile(file, { duration: false, skipCovers: true });
      common = meta.common || {};
      format = meta.format || {};
    } catch (e) {
      // タグが読めなくてもファイル名で登録する
    }
    const dir = path.dirname(file);
    const albumDir = DISC_DIR_RE.test(path.basename(dir)) ? path.dirname(dir) : dir;
    const fileTitle = path.basename(file, ext).replace(/^\d{1,3}[\s._-]+/, '').trim();
    const folderName = path.basename(albumDir);
    const title = fixText(common.title) || fileTitle || path.basename(file);
    const artist = fixText(common.artist) || fixText(first(common.artists)) || '';
    const albumArtist = fixText(common.albumartist) || '';
    const album = fixText(common.album) || (normPath(albumDir) === normPath(root) ? '' : folderName);
    const id = hashId(normPath(file));
    let added = old?.add;
    if (!added) added = Math.round(st.birthtimeMs && st.birthtimeMs > 0 ? Math.min(st.birthtimeMs, st.mtimeMs) : st.mtimeMs);
    return {
      id,
      path: file,
      root,
      dir: albumDir,
      t: title,
      a: artist,
      aa: albumArtist,
      al: album,
      tn: common.track?.no || 0,
      dn: common.disk?.no || 0,
      y: common.year || 0,
      g: cleanGenre(common.genre),
      cp: !!common.compilation,
      d: format.duration ? Math.round(format.duration * 10) / 10 : 0,
      br: format.bitrate ? Math.round(format.bitrate / 1000) : 0,
      c: format.codec || '',
      m: mimeFor(ext, format.codec, format.container),
      sz: st.size,
      mt: Math.round(st.mtimeMs),
      add: added,
    };
  }

  buildIndexes() {
    const albums = new Map();
    for (const t of this.tracks.values()) {
      const key = `${normPath(t.dir)}\u0000${(t.al || '').toLowerCase()}`;
      const albumId = hashId(key);
      t.alId = albumId;
      let a = albums.get(albumId);
      if (!a) {
        a = { id: albumId, title: t.al || '不明なアルバム', trackIds: [], aaSet: new Set(), artistSet: new Set(), years: [], genres: new Map(), duration: 0, add: t.add, cp: false, dir: t.dir };
        albums.set(albumId, a);
      }
      a.trackIds.push(t.id);
      if (t.aa) a.aaSet.add(t.aa);
      if (t.a) a.artistSet.add(t.a);
      if (t.y) a.years.push(t.y);
      if (t.g) a.genres.set(t.g, (a.genres.get(t.g) || 0) + 1);
      a.duration += t.d || 0;
      if (t.add < a.add) a.add = t.add;
      if (t.cp) a.cp = true;
    }
    for (const a of albums.values()) {
      let artist;
      if (a.aaSet.size) artist = [...a.aaSet][0];
      else if (a.artistSet.size === 1) artist = [...a.artistSet][0];
      else if (a.artistSet.size > 1) {
        // 大半が同じアーティストならそのアーティスト、それ以外はコンピレーション
        const counts = new Map();
        for (const id of a.trackIds) {
          const ar = this.tracks.get(id).a;
          counts.set(ar, (counts.get(ar) || 0) + 1);
        }
        const [topArtist, n] = [...counts.entries()].sort((x, y) => y[1] - x[1])[0];
        artist = n / a.trackIds.length >= 0.75 ? topArtist : 'Various Artists';
      } else artist = '';
      a.artist = artist || '不明なアーティスト';
      a.year = a.years.length ? Math.max(...a.years) : 0;
      a.genre = a.genres.size ? [...a.genres.entries()].sort((x, y) => y[1] - x[1])[0][0] : '';
      a.trackIds.sort((x, y) => {
        const tx = this.tracks.get(x);
        const ty = this.tracks.get(y);
        return (tx.dn || 0) - (ty.dn || 0) || (tx.tn || 9999) - (ty.tn || 9999) || tx.path.localeCompare(ty.path, 'ja');
      });
      delete a.aaSet;
      delete a.artistSet;
      delete a.years;
      delete a.genres;
    }
    this.albums = albums;
    this._payload = null;
  }

  async saveCache() {
    const tracks = [...this.tracks.values()].map(({ root, alId, ...rest }) => rest);
    writeJsonAtomic(CACHE_FILE, { v: CACHE_VERSION, version: this.version, tracks });
  }

  // クライアントへ送るライブラリ（パスは含めない）
  payload() {
    if (this._payload) return this._payload;
    const tracks = [];
    for (const t of this.tracks.values()) {
      const o = { id: t.id, t: t.t, al: t.alId, d: t.d };
      if (t.a) o.a = t.a;
      if (t.tn) o.tn = t.tn;
      if (t.dn) o.dn = t.dn;
      if (t.y) o.y = t.y;
      if (t.g) o.g = t.g;
      if (t.br) o.br = t.br;
      o.m = t.m;
      o.add = t.add;
      tracks.push(o);
    }
    const albums = [...this.albums.values()].map((a) => ({
      id: a.id,
      t: a.title,
      a: a.artist,
      y: a.year,
      g: a.genre,
      d: Math.round(a.duration),
      add: a.add,
      tr: a.trackIds,
    }));
    this._payload = { version: this.version, tracks, albums };
    return this._payload;
  }

  getTrack(id) {
    return this.tracks.get(id);
  }

  getAlbum(id) {
    return this.albums.get(id);
  }

  trackInfo(id) {
    const t = this.tracks.get(id);
    if (!t) return null;
    return {
      id: t.id,
      title: t.t,
      artist: t.a,
      albumArtist: t.aa,
      album: t.al,
      track: t.tn,
      disc: t.dn,
      year: t.y,
      genre: t.g,
      duration: t.d,
      bitrate: t.br,
      codec: t.c,
      mime: t.m,
      size: t.sz,
      path: t.path,
      added: t.add,
      modified: t.mt,
    };
  }
}

export const library = new Library();
