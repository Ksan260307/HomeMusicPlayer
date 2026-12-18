// HomeMusicPlayer サーバー本体
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import QRCode from 'qrcode';
import { config, PUBLIC_DIR } from './config.js';
import { library } from './library.js';
import { getArtwork } from './artwork.js';
import { store } from './store.js';
import { hub } from './hub.js';
import { lanAddresses, isLoopback, isAllowedHost } from './net.js';
import { log } from './log.js';
import { lyrics } from './lyrics/service.js';
import { ai, PRIORITY } from './ai.js';
import { spotify } from './spotify.js';
import { keepAwakeShutdown } from './keepawake.js';

const APP_ID = 'HomeMusicPlayer';
const COOKIE = 'hmp_k';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2',
};
const COMPRESSIBLE = /^(text\/|application\/(json|manifest)|image\/svg)/;

// ---------------------------------------------------------------- helpers
function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function sendJson(req, res, status, obj, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(obj));
  sendBody(req, res, status, body, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store', ...extraHeaders });
}

function sendBody(req, res, status, body, headers) {
  const ae = req.headers['accept-encoding'] || '';
  if (body.length > 1024 && /\bgzip\b/.test(ae) && COMPRESSIBLE.test(headers['Content-Type'] || '')) {
    body = zlib.gzipSync(body, { level: 6 });
    headers['Content-Encoding'] = 'gzip';
    headers.Vary = 'Accept-Encoding';
  }
  headers['Content-Length'] = body.length;
  res.writeHead(status, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('too large'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('bad json'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

const httpError = (status, message) => Object.assign(new Error(message), { status });

// ---------------------------------------------------------------- 認証
function clientInfo(req) {
  const remote = req.socket.remoteAddress || '';
  const isHost = isLoopback(remote);
  return { remote, isHost };
}

function isAuthorized(req, info) {
  if (info.isHost || !config.get('requireToken')) return true;
  const c = parseCookies(req.headers.cookie)[COOKIE];
  return !!c && safeEqual(c, config.get('token'));
}

const LOCKED_PAGE = `<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Home Music Player</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,-apple-system,"Hiragino Sans","Yu Gothic UI",sans-serif;background:#f5f5f7;color:#1d1d1f;padding:24px;box-sizing:border-box}
@media (prefers-color-scheme:dark){body{background:#1c1c1e;color:#f5f5f7}}
.c{max-width:420px;text-align:center}.i{font-size:56px}h1{font-size:20px;margin:12px 0}p{line-height:1.7;opacity:.8}</style></head>
<body><div class="c"><div class="i">🎵</div><h1>接続の許可が必要です</h1>
<p>PC のミュージックプレイヤーで「スマホで開く」を押し、表示された QR コードをこの端末のカメラで読み取ってください。</p></div></body></html>`;

// ---------------------------------------------------------------- 静的ファイル
const staticCache = new Map();
async function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) throw httpError(403, 'forbidden');
  let st;
  try {
    st = await fsp.stat(file);
    if (!st.isFile()) throw new Error();
  } catch {
    throw httpError(404, 'not found');
  }
  const etag = `W/"${st.size.toString(16)}-${Math.round(st.mtimeMs).toString(16)}"`;
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const headers = { 'Content-Type': type, ETag: etag, 'Cache-Control': 'no-cache' };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  let entry = staticCache.get(file);
  if (!entry || entry.etag !== etag) {
    entry = { etag, body: await fsp.readFile(file) };
    staticCache.set(file, entry);
  }
  sendBody(req, res, 200, entry.body, headers);
}

// ---------------------------------------------------------------- 音声ストリーミング（Range 対応）
async function streamTrack(req, res, id) {
  const t = library.getTrack(id);
  if (!t) throw httpError(404, 'track not found');
  let st;
  try {
    st = await fsp.stat(t.path);
  } catch {
    throw httpError(404, 'file missing');
  }
  const size = st.size;
  const type = t.m.split(';')[0];
  const headers = {
    'Content-Type': type,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=3600',
    'Last-Modified': st.mtime.toUTCString(),
  };
  const range = req.headers.range;
  let start = 0;
  let end = size - 1;
  let status = 200;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (m) {
      if (m[1] === '' && m[2] !== '') {
        start = Math.max(0, size - Number(m[2]));
      } else {
        start = Number(m[1] || 0);
        if (m[2] !== '') end = Math.min(Number(m[2]), size - 1);
      }
      if (start > end || start >= size) {
        res.writeHead(416, { 'Content-Range': `bytes */${size}` });
        return res.end();
      }
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    }
  }
  headers['Content-Length'] = end - start + 1;
  res.writeHead(status, headers);
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(t.path, { start, end });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

// ---------------------------------------------------------------- フォルダ選択（PC からのみ）
async function listDir(p) {
  if (!p) {
    const roots = [];
    if (process.platform === 'win32') {
      for (let c = 65; c <= 90; c++) {
        const d = `${String.fromCharCode(c)}:\\`;
        try {
          fs.accessSync(d);
          roots.push({ name: d, path: d });
        } catch {
          /* 無いドライブ */
        }
      }
    } else roots.push({ name: '/', path: '/' });
    const music = path.join(os.homedir(), 'Music');
    return { path: '', parent: null, dirs: roots, shortcuts: [{ name: 'ホーム', path: os.homedir() }, { name: 'ミュージック', path: music }] };
  }
  const abs = path.resolve(p);
  const entries = await fsp.readdir(abs, { withFileTypes: true });
  const dirs = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('$') && !e.name.startsWith('.') && e.name !== 'System Volume Information')
    .map((e) => ({ name: e.name, path: path.join(abs, e.name) }))
    .sort((a, b) => a.name.localeCompare(b.name, 'ja', { numeric: true }));
  const parent = path.dirname(abs);
  return { path: abs, parent: parent === abs ? '' : parent, dirs };
}

// ---------------------------------------------------------------- 接続用 URL / QR
async function connectInfo(ctl) {
  const port = config.get('port');
  const token = config.get('token');
  const out = [];
  for (const a of lanAddresses()) {
    const params = new URLSearchParams();
    if (config.get('requireToken')) params.set('k', token);
    if (ctl) params.set('ctl', ctl);
    const qs = params.toString();
    const url = `http://${a.address}:${port}/${qs ? `?${qs}` : ''}`;
    const svg = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#000000', light: '#ffffff' } });
    out.push({ address: a.address, iface: a.name, url, display: `http://${a.address}:${port}/`, svg });
  }
  return out;
}

function welcomeExtra() {
  return { serverName: config.get('serverName'), libraryVersion: library.version, scan: library.progress };
}

// ---------------------------------------------------------------- ルーティング
let libraryGzip = { version: -1, body: null, gz: null };

async function handleApi(req, res, url, info) {
  const p = url.pathname;
  const method = req.method;
  const hostOnly = () => {
    if (!info.isHost) throw httpError(403, 'この操作はサーバーの PC からのみ行えます');
  };
  // CSRF 対策: 変更系リクエストには独自ヘッダーを要求（クロスオリジンからは送れない）
  if (method !== 'GET' && method !== 'HEAD' && req.headers['x-hmp'] !== '1') throw httpError(403, 'missing header');

  let m;
  if (p === '/api/library' && method === 'GET') {
    const payload = library.payload();
    const etag = `"lib-${payload.version}"`;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag });
      return res.end();
    }
    if (libraryGzip.version !== payload.version) {
      const body = Buffer.from(JSON.stringify(payload));
      libraryGzip = { version: payload.version, body, gz: zlib.gzipSync(body, { level: 6 }) };
    }
    const gzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    const body = gzip ? libraryGzip.gz : libraryGzip.body;
    const headers = { 'Content-Type': MIME['.json'], ETag: etag, 'Cache-Control': 'no-cache', 'Content-Length': body.length, Vary: 'Accept-Encoding' };
    if (gzip) headers['Content-Encoding'] = 'gzip';
    res.writeHead(200, headers);
    return res.end(body);
  }
  if (p === '/api/status' && method === 'GET') {
    return sendJson(req, res, 200, {
      version: library.version,
      tracks: library.tracks.size,
      albums: library.albums.size,
      scanning: library.scanning,
      progress: library.progress,
      isHost: info.isHost,
      config: config.publicView(),
      hostname: os.hostname(),
    });
  }
  if (p === '/api/rescan' && method === 'POST') {
    library.scan().catch((e) => log('scan error', e));
    return sendJson(req, res, 202, { ok: true });
  }
  if ((m = /^\/api\/art\/([\w-]+)$/.exec(p)) && method === 'GET') {
    const art = await getArtwork(m[1], url.searchParams.get('s') || 'sm');
    if (!art) {
      res.writeHead(404, { 'Cache-Control': 'private, max-age=600' });
      return res.end();
    }
    const st = await fsp.stat(art.file);
    const etag = `"${st.size}-${Math.round(st.mtimeMs)}"`;
    const headers = { 'Content-Type': art.mime, 'Cache-Control': 'private, max-age=604800', ETag: etag };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers);
      return res.end();
    }
    headers['Content-Length'] = st.size;
    res.writeHead(200, headers);
    if (method === 'HEAD') return res.end();
    return fs.createReadStream(art.file).pipe(res);
  }
  if ((m = /^\/api\/stream\/([\w-]+)$/.exec(p)) && (method === 'GET' || method === 'HEAD')) {
    return streamTrack(req, res, m[1]);
  }
  if ((m = /^\/api\/track\/([\w-]+)$/.exec(p)) && method === 'GET') {
    const t = library.trackInfo(m[1]);
    if (!t) throw httpError(404, 'not found');
    if (!info.isHost) delete t.path;
    t.stats = store.stats[m[1]] || {};
    return sendJson(req, res, 200, t);
  }
  // プレイリスト
  if (p === '/api/playlists' && method === 'GET') return sendJson(req, res, 200, store.playlists);
  if (p === '/api/playlists' && method === 'POST') {
    const body = await readBody(req);
    return sendJson(req, res, 201, store.createPlaylist(body.name, Array.isArray(body.trackIds) ? body.trackIds : []));
  }
  if ((m = /^\/api\/playlists\/([\w-]+)$/.exec(p))) {
    if (method === 'PUT') {
      const pl = store.updatePlaylist(m[1], await readBody(req));
      if (!pl) throw httpError(404, 'not found');
      return sendJson(req, res, 200, pl);
    }
    if (method === 'DELETE') {
      if (!store.deletePlaylist(m[1])) throw httpError(404, 'not found');
      return sendJson(req, res, 200, { ok: true });
    }
  }
  // 再生回数・お気に入り
  if (p === '/api/stats' && method === 'GET') return sendJson(req, res, 200, store.stats);
  if (p === '/api/stats/played' && method === 'POST') {
    const { id } = await readBody(req);
    if (!library.getTrack(id)) throw httpError(404, 'not found');
    return sendJson(req, res, 200, store.played(id));
  }
  if (p === '/api/stats/fav' && method === 'POST') {
    const { id, fav } = await readBody(req);
    if (!library.getTrack(id)) throw httpError(404, 'not found');
    return sendJson(req, res, 200, store.setFavorite(id, !!fav));
  }
  // 接続情報（QR）
  if (p === '/api/connect' && method === 'GET') {
    const ctl = (url.searchParams.get('ctl') || '').replace(/[^\w-]/g, '').slice(0, 40);
    return sendJson(req, res, 200, { port: config.get('port'), requireToken: config.get('requireToken'), urls: await connectInfo(ctl) });
  }
  // 設定（PC のみ変更可）
  if (p === '/api/config' && method === 'GET') return sendJson(req, res, 200, { ...config.publicView(), isHost: info.isHost });
  if (p === '/api/config' && method === 'PUT') {
    hostOnly();
    const body = await readBody(req);
    const before = JSON.stringify(config.get('musicFolders'));
    if (Array.isArray(body.musicFolders)) {
      for (const f of body.musicFolders) {
        if (!fs.existsSync(path.resolve(String(f)))) throw httpError(400, `フォルダが見つかりません: ${f}`);
      }
    }
    const spBefore = config.get('spotify')?.clientId || '';
    const lrcBefore = config.lyrics.writeLrc;
    const instBefore = config.lyrics.instArtists;
    config.update(body);
    // .lrc の書き出しをオンにしたら、今ある歌詞をまとめて書き出す
    if (config.lyrics.writeLrc && !lrcBefore) lyrics.exportLrcAll();
    // 「インストとして扱う歌手」を変えたら、今ある曲にも当てはめる
    if (JSON.stringify(config.lyrics.instArtists) !== JSON.stringify(instBefore)) lyrics.applyInstArtists(instBefore);
    // Client ID を変えたら、以前のアプリでのログインは使えないので消す
    if ((config.get('spotify')?.clientId || '') !== spBefore) spotify.logout();
    if (JSON.stringify(config.get('musicFolders')) !== before) {
      library.setFolders(config.get('musicFolders')).catch((e) => log('scan error', e));
    }
    return sendJson(req, res, 200, { ...config.publicView(), isHost: true });
  }
  if (p === '/api/fs' && method === 'GET') {
    hostOnly();
    try {
      return sendJson(req, res, 200, await listDir(url.searchParams.get('path') || ''));
    } catch (e) {
      throw httpError(400, `フォルダを開けません (${e.code || e.message})`);
    }
  }
  if (p === '/api/token/regenerate' && method === 'POST') {
    hostOnly();
    config.regenerateToken();
    return sendJson(req, res, 200, { ok: true });
  }
  // ---------------------------------------------------------------- 歌詞
  if (p === '/api/lyrics' && method === 'GET') {
    const filter = url.searchParams.get('filter');
    return sendJson(req, res, 200, { counts: lyrics.counts(), jobs: lyrics.jobs(), items: filter ? lyrics.list(filter) : [] });
  }
  if (p === '/api/lyrics/batch' && method === 'POST') {
    hostOnly();
    const { action } = await readBody(req);
    if (action === 'start') lyrics.startBatch();
    else if (action === 'stop') lyrics.stopBatch();
    else if (action === 'ai-start') lyrics.startAiBatch();
    else if (action === 'ai-stop') lyrics.stopAiBatch();
    else throw httpError(400, 'unknown action');
    return sendJson(req, res, 200, lyrics.jobs());
  }
  if ((m = /^\/api\/lyrics\/([\w-]+)$/.exec(p))) {
    if (!library.getTrack(m[1])) throw httpError(404, '曲が見つかりません');
    if (method === 'GET') {
      const prio = url.searchParams.get('prefetch') ? PRIORITY.prefetch : PRIORITY.playing;
      const rec = lyrics.get(m[1], { ensure: url.searchParams.get('ensure') !== '0', prio });
      return sendJson(req, res, 200, { lyrics: rec, queued: !rec || lyrics.queue.some((q) => q.id === m[1]), aiAvailable: ai.available });
    }
    if (method === 'PUT') return sendJson(req, res, 200, { lyrics: lyrics.update(m[1], await readBody(req)) });
  }
  if ((m = /^\/api\/lyrics\/([\w-]+)\/(refetch|ai|accept|reject)$/.exec(p)) && method === 'POST') {
    const id = m[1];
    if (!library.getTrack(id)) throw httpError(404, '曲が見つかりません');
    const body = await readBody(req);
    if (m[2] === 'refetch') return sendJson(req, res, 202, lyrics.refetch(id));
    if (m[2] === 'accept') return sendJson(req, res, 200, { lyrics: lyrics.accept(id, Number(body.index) || 0) });
    if (m[2] === 'reject') return sendJson(req, res, 200, { lyrics: lyrics.reject(id, Number(body.index) || 0) });
    if (!ai.available) throw httpError(409, 'AI 解析の環境がありません（README の「AI 解析のセットアップ」を参照）');
    const task = ['detect', 'transcribe', 'align'].includes(body.task) ? body.task : 'detect';
    lyrics.runAi(id, task, PRIORITY.user);
    return sendJson(req, res, 202, { ok: true, lyrics: lyrics.read(id) });
  }
  // ---------------------------------------------------------------- Spotify
  if (p.startsWith('/api/spotify/')) return spotify.handle(req, res, url, info, { sendJson, readBody, httpError, hostOnly });
  if (p === '/api/shutdown' && method === 'POST') {
    hostOnly();
    sendJson(req, res, 200, { ok: true });
    setTimeout(shutdown, 300);
    return;
  }
  throw httpError(404, 'not found');
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const info = clientInfo(req);
  if (!isAllowedHost(req.headers.host)) {
    res.writeHead(421, { 'Content-Type': 'text/plain' });
    return res.end('Misdirected Request');
  }
  if (url.pathname === '/api/ping') return sendJson(req, res, 200, { ok: true, app: APP_ID });

  // QR コードから来た場合: トークンを Cookie に保存して URL から消す
  const k = url.searchParams.get('k');
  if (k && req.method === 'GET' && !url.pathname.startsWith('/api/')) {
    if (safeEqual(k, config.get('token'))) {
      url.searchParams.delete('k');
      res.writeHead(302, {
        'Set-Cookie': `${COOKIE}=${encodeURIComponent(k)}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax`,
        Location: url.pathname + (url.search || ''),
        'Cache-Control': 'no-store',
      });
      return res.end();
    }
  }

  if (!isAuthorized(req, info)) {
    if (url.pathname.startsWith('/api/')) return sendJson(req, res, 401, { error: 'unauthorized' });
    const isAsset = /\.(js|css|png|svg|ico|webmanifest)$/.test(url.pathname);
    if (isAsset) {
      res.writeHead(401);
      return res.end();
    }
    return sendBody(req, res, 401, Buffer.from(LOCKED_PAGE), { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
  }

  if (url.pathname.startsWith('/api/')) return handleApi(req, res, url, info);
  if (req.method !== 'GET' && req.method !== 'HEAD') throw httpError(405, 'method not allowed');
  return serveStatic(req, res, url.pathname);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    const status = e.status || 500;
    if (status >= 500) log('request error', req.method, req.url, e);
    if (!res.headersSent) sendJson(req, res, status, { error: e.message || 'error' });
    else res.destroy();
  });
});

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  const info = clientInfo(req);
  if (url.pathname !== '/ws' || !isAllowedHost(req.headers.host) || !isAuthorized(req, info)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    return socket.destroy();
  }
  hub.handleUpgrade(req, socket, head, { isHost: info.isHost, welcome: welcomeExtra });
});

// ライブラリやプレイリストの変更をすべての端末へ通知
library.on('progress', (progress) => hub.broadcast({ type: 'scan', progress }));
// 曲ファイルの名前の変更・移動: 歌詞・再生回数・プレイリストを新しい名前へ引き継ぐ
library.on('changes', (changes) => {
  if (changes.moves.length) store.moveTracks(changes.moves);
  lyrics.onLibraryChanges(changes);
});
library.on('scanned', ({ changed, version, missingFolders }) => {
  hub.broadcast({ type: 'scan', progress: null, missingFolders });
  if (changed) hub.broadcast({ type: 'library', version });
});
store.on('playlists', (playlists) => hub.broadcast({ type: 'playlists', playlists }));
store.on('stat', (id, s) => hub.broadcast({ type: 'stat', id, s }));
lyrics.on('updated', (id, summary) => hub.broadcast({ type: 'lyrics', id, summary }));
let jobsTimer = null;
lyrics.on('jobs', () => {
  // 進み具合の通知は間引いて送る
  if (jobsTimer) return;
  jobsTimer = setTimeout(() => {
    jobsTimer = null;
    hub.broadcast({ type: 'lyricsJobs', jobs: lyrics.jobs(), counts: lyrics.counts() });
  }, 700);
});
spotify.on('state', (state) => hub.broadcast({ type: 'spotify', state }));

function shutdown() {
  log('サーバーを停止します');
  try {
    store.flush();
    lyrics.shutdown();
  } catch {
    /* 無視 */
  }
  ai.shutdown();
  keepAwakeShutdown();
  hub.closeAll();
  server.close();
  setTimeout(() => process.exit(0), 500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// ---------------------------------------------------------------- 起動
await library.init(config.get('musicFolders'));
lyrics.init();
spotify.init();
const port = config.get('port');
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    log(`ポート ${port} は使用中です。すでに起動している可能性があります。`);
    process.exit(2);
  }
  throw e;
});
server.listen(port, async () => {
  log(`Home Music Player を起動しました: http://localhost:${port}/`);
  const addrs = lanAddresses();
  if (addrs.length) {
    const first = addrs[0].address;
    const qs = config.get('requireToken') ? `?k=${config.get('token')}` : '';
    const lanUrl = `http://${first}:${port}/${qs}`;
    log(`スマホからは同じ Wi-Fi で: http://${first}:${port}/ （画面の「スマホで開く」の QR を使ってください）`);
    if (process.stdout.isTTY) {
      try {
        console.log(await QRCode.toString(lanUrl, { type: 'terminal', small: true }));
      } catch {
        /* 無視 */
      }
    }
  }
  if (config.get('musicFolders').length) {
    library.scan().catch((e) => log('scan error', e));
  } else {
    log('音楽フォルダが未設定です。ブラウザの設定画面から指定してください。');
  }
});
