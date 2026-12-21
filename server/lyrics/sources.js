// 歌詞の取得元: 曲ファイル（.lrc / タグ）、LRCLIB、VocaDB、歌ネット、J-Lyric
// どれも「候補」を返すだけで、どれを採用するかは service.js が照合して決める。
import fsp from 'node:fs/promises';
import path from 'node:path';
import { parseFile } from 'music-metadata';
import { htmlToText, decodeEntities, parseLrc, plainToLines, looksLikeLyrics, normKey, LRC_MARK } from './text.js';

// 外部サービスへ送る User-Agent（個人を特定できる情報は入れない）
const UA = 'HomeMusicPlayer/1.0 (personal music player)';

// ---------------------------------------------------------------- 相手のサーバーに負担をかけない取得
const chains = new Map();
const lastAt = new Map();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 同じサイトへは 1 本ずつ、間隔を空けて取りに行く */
async function politeFetch(url, { gap = 1000, timeout = 15000 } = {}) {
  const host = new URL(url).host;
  const prev = chains.get(host) || Promise.resolve();
  let release;
  const mine = new Promise((r) => {
    release = r;
  });
  chains.set(host, prev.then(() => mine));
  await prev;
  try {
    const wait = (lastAt.get(host) || 0) + gap - Date.now();
    if (wait > 0) await sleep(wait);
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, 'Accept-Language': 'ja,en;q=0.7' },
      signal: AbortSignal.timeout(timeout),
      redirect: 'follow',
    });
    return res;
  } finally {
    // 失敗したときも間隔は空ける
    lastAt.set(host, Date.now());
    release();
  }
}

async function getJson(url, opts) {
  const res = await politeFetch(url, opts);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${new URL(url).host}: HTTP ${res.status}`);
  return res.json();
}

// ボット対策の確認ページを返してきたサイトは、しばらく使わない（回避はしない）
const blockedUntil = new Map();
export const blockedHosts = () => [...blockedUntil].filter(([, t]) => t > Date.now()).map(([h]) => h);

async function getHtml(url, opts) {
  const host = new URL(url).host;
  if ((blockedUntil.get(host) || 0) > Date.now()) throw Object.assign(new Error(`${host}: 自動取得が制限されています`), { blocked: true });
  const res = await politeFetch(url, opts);
  if (res.headers.get('cf-mitigated') || (res.status === 403 && /cloudflare/i.test(res.headers.get('server') || ''))) {
    blockedUntil.set(host, Date.now() + 24 * 3600 * 1000);
    throw Object.assign(new Error(`${host}: 自動取得が制限されています`), { blocked: true });
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${new URL(url).host}: HTTP ${res.status}`);
  return res.text();
}

function candidateFromText(source, meta, text) {
  const synced = parseLrc(text);
  const lines = synced || plainToLines(text);
  return { source, ...meta, lines, synced: !!synced };
}

// ---------------------------------------------------------------- 曲ファイル（.lrc / 埋め込み歌詞）
export async function fromLocalFiles(track) {
  const out = [];
  const dir = path.dirname(track.path);
  const base = path.basename(track.path, path.extname(track.path)).toLowerCase();
  try {
    for (const f of await fsp.readdir(dir)) {
      if (/\.lrc$/i.test(f) && path.basename(f, path.extname(f)).toLowerCase() === base) {
        const text = await fsp.readFile(path.join(dir, f), 'utf8');
        // このアプリが書き出した .lrc は、もとの歌詞から作ったものなので取得元にしない
        if (text.includes(`[re:${LRC_MARK}]`)) continue;
        const c = candidateFromText('file', { title: track.t, artist: track.a, note: f }, text);
        if (c.lines.length) out.push({ ...c, trusted: true });
      }
    }
  } catch {
    /* フォルダが読めない場合は無視 */
  }
  try {
    const mm = await parseFile(track.path, { skipCovers: true, duration: false });
    for (const l of mm.common.lyrics || []) {
      if (typeof l === 'string') {
        if (looksLikeLyrics(l)) out.push({ ...candidateFromText('tag', { title: track.t, artist: track.a }, l), trusted: true });
      } else if (l?.syncText?.length) {
        const lines = l.syncText.filter((s) => s.text?.trim()).map((s) => ({ t: (s.timestamp ?? 0) / 1000, text: s.text.trim() }));
        if (lines.length) out.push({ source: 'tag', title: track.t, artist: track.a, lines, synced: true, trusted: true });
      } else if (l?.text && looksLikeLyrics(l.text)) {
        out.push({ ...candidateFromText('tag', { title: track.t, artist: track.a }, l.text), trusted: true });
      }
    }
  } catch {
    /* タグが読めない場合は無視 */
  }
  return out;
}

// ---------------------------------------------------------------- LRCLIB（時刻つき歌詞の公開データベース）
function lrclibCandidate(d) {
  if (!d) return null;
  const meta = { title: d.trackName, artist: d.artistName, album: d.albumName, duration: d.duration, url: `https://lrclib.net/api/get/${d.id}` };
  if (d.instrumental) return { source: 'lrclib', ...meta, lines: [], synced: false, instrumental: true };
  const text = d.syncedLyrics || d.plainLyrics;
  if (!text) return null;
  return candidateFromText('lrclib', meta, text);
}

export async function fromLrclib({ title, artist, album, duration }) {
  const out = [];
  const q = new URLSearchParams({ track_name: title });
  if (artist) q.set('artist_name', artist);
  if (album) q.set('album_name', album);
  if (duration) q.set('duration', String(Math.round(duration)));
  if (artist) {
    const exact = lrclibCandidate(await getJson(`https://lrclib.net/api/get?${q}`, { gap: 300 }));
    if (exact) out.push(exact);
  }
  if (!out.length) {
    const s = new URLSearchParams({ track_name: title });
    if (artist) s.set('artist_name', artist);
    const list = (await getJson(`https://lrclib.net/api/search?${s}`, { gap: 300 })) || [];
    for (const d of list.slice(0, 12)) {
      const c = lrclibCandidate(d);
      if (c) out.push(c);
    }
  }
  return out;
}

// ---------------------------------------------------------------- VocaDB（ボカロ曲のデータベース）
function vocadbLyrics(song) {
  const ls = song?.lyrics || [];
  const original = ls.find((l) => l.translationType === 'Original' && (l.cultureCodes || []).some((c) => /^ja/.test(c))) || ls.find((l) => l.translationType === 'Original');
  return original?.value || '';
}

async function vocadbSong(id) {
  return getJson(`https://vocadb.net/api/songs/${id}?fields=Lyrics,Artists&lang=Japanese`, { gap: 500 });
}

async function vocadbCandidate(song) {
  if (!song) return null;
  let text = vocadbLyrics(song);
  // カバー（歌ってみた・別の歌声）は元の曲の歌詞を使う
  if (!text && song.originalVersionId) text = vocadbLyrics(await vocadbSong(song.originalVersionId));
  const meta = {
    title: song.name,
    artist: song.artistString,
    duration: song.lengthSeconds || null,
    url: `https://vocadb.net/S/${song.id}`,
    vocadbId: song.id,
  };
  if (!text) return { source: 'vocadb', ...meta, lines: [], synced: false, noLyrics: true };
  return candidateFromText('vocadb', meta, text);
}

export async function fromVocadb({ title, artist, videoIds = [] }) {
  const out = [];
  for (const v of videoIds.slice(0, 3)) {
    const song = await getJson(`https://vocadb.net/api/songs/byPv?pvService=${v.service}&pvId=${encodeURIComponent(v.id)}&fields=Lyrics,Artists&lang=Japanese`, { gap: 500 });
    if (song?.id) {
      const c = await vocadbCandidate(song.lyrics ? song : await vocadbSong(song.id));
      if (c) out.push({ ...c, byVideoId: true });
      return out;
    }
  }
  if (!title) return out;
  const q = new URLSearchParams({ query: title, maxResults: '8', fields: 'Lyrics', lang: 'Japanese', sort: 'RatingScore', nameMatchMode: 'Auto' });
  const res = await getJson(`https://vocadb.net/api/songs?${q}`, { gap: 500 });
  const want = normKey(title);
  for (const song of res?.items || []) {
    if (normKey(song.name) !== want && !normKey(song.defaultName || '').includes(want)) continue;
    const c = await vocadbCandidate(song);
    if (c) out.push(c);
    if (out.length >= 4) break;
  }
  return out;
}

// ---------------------------------------------------------------- 歌ネット
export async function fromUtanet({ title, artist }) {
  const out = [];
  const html = await getHtml(`https://www.uta-net.com/search/?target=sng&type=in&keyword=${encodeURIComponent(title)}`, { gap: 2500 });
  if (!html) return out;
  const rows = [];
  for (const row of html.match(/<tr[^>]*>[\s\S]*?<\/tr>/g) || []) {
    const song = /href="\/song\/(\d+)\/"[^>]*>\s*<span[^>]*songlist-title[^>]*>([\s\S]*?)<\/span>/.exec(row);
    const art = /href="\/artist\/\d+\/">([\s\S]*?)<\/a>/.exec(row);
    if (song) rows.push({ id: song[1], title: decodeEntities(song[2].replace(/<[^>]+>/g, '')).trim(), artist: art ? decodeEntities(art[1].replace(/<[^>]+>/g, '')).trim() : '' });
  }
  const want = normKey(title);
  const wantArtist = normKey(artist);
  const ranked = rows
    .filter((r) => normKey(r.title) === want)
    .sort((a, b) => Number(normKey(b.artist) === wantArtist) - Number(normKey(a.artist) === wantArtist));
  for (const r of ranked.slice(0, wantArtist ? 2 : 3)) {
    if (wantArtist && out.length && normKey(r.artist) !== wantArtist) break;
    const page = await getHtml(`https://www.uta-net.com/song/${r.id}/`, { gap: 2500 });
    const m = page && /<div id="kashi_area"[^>]*>([\s\S]*?)<\/div>/.exec(page);
    if (!m) continue;
    const text = htmlToText(m[1]);
    if (looksLikeLyrics(text)) out.push(candidateFromText('utanet', { title: r.title, artist: r.artist, url: `https://www.uta-net.com/song/${r.id}/` }, text));
  }
  return out;
}

// ---------------------------------------------------------------- J-Lyric
/** J-Lyric の検索は「、」「.」などを含む曲名だと見つからないことがあるので、そのときに使う短い検索語 */
function jlyricKey(title) {
  const parts = String(title).split(/[\s　、。,.!?！？・･…~〜～()（）「」『』【】[\]:：;；/／'"’]+/).filter((p) => p.length >= 2);
  return parts.sort((a, b) => b.length - a.length)[0] || '';
}

async function jlyricSearch(title, artist) {
  const q = new URLSearchParams({ kt: title, ct: '2', ka: artist || '', ca: '2', kl: '', cl: '2' });
  const html = await getHtml(`https://j-lyric.net/search.php?${q}`, { gap: 2500 });
  const rows = [];
  for (const m of (html || '').matchAll(/<div class="bdy"[^>]*>([\s\S]*?)<\/div>/g)) {
    const song = /<p class="mid"><a href="(\/artist\/[\w]+\/[\w]+\.html)"[^>]*>([\s\S]*?)<\/a>/.exec(m[1]);
    const art = /歌：<a[^>]*>([\s\S]*?)<\/a>/.exec(m[1]);
    if (song) rows.push({ href: song[1], title: decodeEntities(song[2]).trim(), artist: art ? decodeEntities(art[1]).trim() : '' });
  }
  return rows;
}

export async function fromJlyric({ title, artist }) {
  const out = [];
  const want = normKey(title);
  const wantArtist = normKey(artist);
  // 曲名が同じもの（記号の違いは無視）。片方がもう片方を含むものは点数を下げて候補にする
  const pick = (rows) =>
    rows
      .map((r) => {
        const k = normKey(r.title);
        return { ...r, exact: k === want, near: k !== want && Math.min(k.length, want.length) >= 3 && (k.includes(want) || want.includes(k)), artistOk: !!wantArtist && normKey(r.artist) === wantArtist };
      })
      .filter((r) => r.exact || r.near)
      .sort((a, b) => Number(b.exact) - Number(a.exact) || Number(b.artistOk) - Number(a.artistOk));
  let ranked = pick(await jlyricSearch(title, artist));
  const key = jlyricKey(title);
  if (!ranked.length && key && key !== title) ranked = pick(await jlyricSearch(key, artist));
  for (const r of ranked.slice(0, wantArtist ? 1 : 3)) {
    const page = await getHtml(`https://j-lyric.net${r.href}`, { gap: 2500 });
    const m = page && /<p id="Lyric">([\s\S]*?)<\/p>/.exec(page);
    if (!m) continue;
    const text = htmlToText(m[1]);
    if (looksLikeLyrics(text)) out.push(candidateFromText('jlyric', { title: r.title, artist: r.artist, url: `https://j-lyric.net${r.href}` }, text));
  }
  return out;
}

export const SOURCE_LABELS = {
  file: '曲ファイル（.lrc）',
  tag: '曲ファイル（タグ）',
  lrclib: 'LRCLIB',
  vocadb: 'VocaDB',
  utanet: '歌ネット',
  jlyric: 'J-Lyric',
  utaten: 'UtaTen',
  lyricsovh: 'lyrics.ovh',
  joysound: 'JOYSOUND',
  kashinavi: '歌詞ナビ',
  darklyrics: 'DarkLyrics',
  ufret: 'U-FRET',
  keytube: 'KeyTube',
  jtotal: 'J-Total Music',
  rocklyric: 'ROCK LYRIC',
  web: 'ネットのページ',
  ai: 'AI 書き起こし',
  manual: '手入力',
};
