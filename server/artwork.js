// アルバムアートの取得（フォルダ内の画像 → 埋め込み画像）と縮小キャッシュ
import fs from 'node:fs/promises';
import fss from 'node:fs';
import path from 'node:path';
import { parseFile, selectCover } from 'music-metadata';
import { DATA_DIR } from './config.js';
import { library } from './library.js';

let sharp = null;
try {
  sharp = (await import('sharp')).default;
  sharp.cache(false);
} catch {
  sharp = null; // sharp が無い環境では原寸のまま返す
}

const ART_DIR = path.join(DATA_DIR, 'art');
fss.mkdirSync(ART_DIR, { recursive: true });

export const SIZES = { sm: 240, md: 480, lg: 900 };
const FOLDER_IMAGE_NAMES = ['cover', 'folder', 'front', 'album', 'albumart', 'albumartsmall', 'jacket'];

const missing = new Set(); // 画像が無いことが分かっているアルバム
const inflight = new Map();
let active = 0;
const waiters = [];

async function withSlot(fn) {
  if (active >= 4) await new Promise((r) => waiters.push(r));
  active++;
  try {
    return await fn();
  } finally {
    active--;
    waiters.shift()?.();
  }
}

async function findFolderImage(dir) {
  let entries;
  try {
    entries = await fs.readdir(dir);
  } catch {
    return null;
  }
  const images = entries.filter((n) => /\.(jpe?g|png|webp)$/i.test(n));
  if (!images.length) return null;
  for (const name of FOLDER_IMAGE_NAMES) {
    const hit = images.find((n) => path.parse(n).name.toLowerCase() === name);
    if (hit) return path.join(dir, hit);
  }
  return null;
}

async function loadSource(album) {
  // 1. 埋め込み画像（最初の数曲を順に調べる）
  for (const id of album.trackIds.slice(0, 3)) {
    const t = library.getTrack(id);
    if (!t) continue;
    try {
      const meta = await parseFile(t.path, { skipCovers: false, duration: false });
      const pic = selectCover(meta.common.picture);
      if (pic?.data?.length) return { data: Buffer.from(pic.data), mime: pic.format || 'image/jpeg' };
    } catch {
      /* 次の曲へ */
    }
  }
  // 2. フォルダ内の cover.jpg / folder.jpg など
  const img = await findFolderImage(album.dir);
  if (img) return { data: await fs.readFile(img), mime: img.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg' };
  return null;
}

/**
 * @returns {Promise<{file:string, mime:string}|null>}
 */
export async function getArtwork(albumId, sizeKey = 'sm') {
  const album = library.getAlbum(albumId);
  if (!album) return null;
  const size = SIZES[sizeKey] ? sizeKey : 'sm';
  const key = `${albumId}_${size}_${library.version}`;
  if (missing.has(`${albumId}_${library.version}`)) return null;
  const file = path.join(ART_DIR, `${albumId}_${size}.${sharp ? 'jpg' : 'img'}`);
  try {
    const st = await fs.stat(file);
    if (st.size > 0) return { file, mime: sharp ? 'image/jpeg' : await fs.readFile(`${file}.mime`, 'utf8').catch(() => 'image/jpeg') };
  } catch {
    /* キャッシュ無し */
  }
  if (inflight.has(key)) return inflight.get(key);
  const job = withSlot(async () => {
    const src = await loadSource(album);
    if (!src) {
      missing.add(`${albumId}_${library.version}`);
      return null;
    }
    if (sharp) {
      try {
        const out = await sharp(src.data)
          .rotate()
          .resize(SIZES[size], SIZES[size], { fit: 'cover', withoutEnlargement: true })
          .jpeg({ quality: 84, mozjpeg: true })
          .toBuffer();
        await fs.writeFile(file, out);
        return { file, mime: 'image/jpeg' };
      } catch {
        /* 壊れた画像 → 原寸で返す */
      }
    }
    const raw = file.replace(/\.jpg$/, '.img');
    await fs.writeFile(raw, src.data);
    await fs.writeFile(`${raw}.mime`, src.mime);
    return { file: raw, mime: src.mime };
  }).finally(() => inflight.delete(key));
  inflight.set(key, job);
  return job;
}

// ライブラリが変わったら（画像差し替えの可能性があるので）キャッシュを消す
export async function clearArtCache() {
  missing.clear();
  try {
    for (const f of await fs.readdir(ART_DIR)) await fs.rm(path.join(ART_DIR, f), { force: true });
  } catch {
    /* 無視 */
  }
}
