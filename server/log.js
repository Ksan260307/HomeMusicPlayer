// コンソールと data/server.log の両方に出力する簡易ロガー
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

const LOG_FILE = path.join(DATA_DIR, 'server.log');

// 起動ごとにログが肥大化しないよう 1MB を超えたら作り直す
try {
  if (fs.statSync(LOG_FILE).size > 1024 * 1024) fs.rmSync(LOG_FILE);
} catch {
  /* 無ければ何もしない */
}

export function log(...parts) {
  const line = `[${new Date().toLocaleString('ja-JP')}] ${parts
    .map((p) => (p instanceof Error ? p.stack || p.message : typeof p === 'object' ? JSON.stringify(p) : String(p)))
    .join(' ')}`;
  console.log(line);
  try {
    fs.appendFileSync(LOG_FILE, `${line}\n`);
  } catch {
    /* ログ書き込み失敗は無視 */
  }
}
