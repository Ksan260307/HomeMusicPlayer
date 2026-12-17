// 歌詞を曲と同じフォルダに .lrc ファイルとしても保存する（他のプレイヤーやスマホの音楽アプリでも表示できるように）
//   このアプリが作った .lrc（[re:HomeMusicPlayer] の印つき）だけを書き換え・削除し、もとからある .lrc には触らない。
import fsp from 'node:fs/promises';
import path from 'node:path';
import { LRC_MARK, buildLrcFile } from './text.js';
import { library, AUDIO_EXT } from '../library.js';

export const lrcPathOf = (trackPath) => path.join(path.dirname(trackPath), `${path.basename(trackPath, path.extname(trackPath))}.lrc`);

export const isOwnLrc = (text) => String(text).includes(`[re:${LRC_MARK}]`);

/** .lrc にする歌詞か（時刻つきの歌詞だけ。もとから .lrc で用意されていた歌詞は除く） */
export const wantsLrc = (rec) => !!rec && rec.status === 'synced' && rec.source !== 'file' && rec.lines?.some((l) => l.t != null && l.text.trim());

/**
 * 1 曲分の .lrc を歌詞に合わせる
 * @returns {'written'|'same'|'removed'|'skipped'|null}
 */
export async function syncLrcFile(track, rec) {
  if (!track?.path) return null;
  const file = lrcPathOf(track.path);
  let existing = null;
  try {
    existing = await fsp.readFile(file, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') return 'skipped';
  }
  // 自分で用意した .lrc は触らない
  if (existing != null && !isOwnLrc(existing)) return 'skipped';
  if (!wantsLrc(rec)) {
    if (existing == null) return null;
    library.noteOwnWrite(path.dirname(file));
    await fsp.rm(file, { force: true });
    return 'removed';
  }
  const text = buildLrcFile(track, rec.lines);
  if (existing === text) return 'same';
  library.noteOwnWrite(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, text, 'utf8');
  await fsp.rename(tmp, file);
  return 'written';
}

/**
 * 曲ファイルの名前の変更・移動・削除のあとに、もとの場所に残ったこのアプリの .lrc を片づける
 *   同じ名前の曲ファイル（拡張子違い）がまだあれば、その曲の .lrc なので残す
 * @returns {Promise<boolean>} 消したら true
 */
export async function removeStaleLrc(trackPath) {
  const file = lrcPathOf(trackPath);
  let text;
  try {
    text = await fsp.readFile(file, 'utf8');
  } catch {
    return false;
  }
  if (!isOwnLrc(text)) return false;
  const base = file.slice(0, -'.lrc'.length);
  for (const ext of AUDIO_EXT) if (library.findByPath(base + ext)) return false;
  library.noteOwnWrite(path.dirname(file));
  await fsp.rm(file, { force: true });
  return true;
}
