// まとめて処理の間だけ PC がスリープしないようにする（Windows）
//   画面は通常どおり消えます。処理が終わる・サーバーが止まると元に戻ります。
//   SetThreadExecutionState は呼び出したスレッドが生きている間だけ有効なので、
//   小さな PowerShell を起動して待たせておき、不要になったら終了させる。
import { spawn } from 'node:child_process';
import { log } from './log.js';

const holders = new Set();
let proc = null;
let stopTimer = null;

const SCRIPT = [
  "Add-Type -Namespace HMP -Name Power -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint f);'",
  // ES_CONTINUOUS | ES_SYSTEM_REQUIRED（画面の消灯は妨げない）
  '[void][HMP.Power]::SetThreadExecutionState([uint32]2147483649)',
  // サーバーが終了して標準入力が閉じたら一緒に終わる
  '[void][Console]::In.ReadToEnd()',
].join('; ');

function start() {
  if (proc || process.platform !== 'win32') return;
  try {
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')], {
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    p.stdin.on('error', () => {});
    p.on('error', () => {});
    p.on('exit', () => {
      if (proc === p) proc = null;
    });
    proc = p;
    log('まとめて処理のあいだ、スリープしないようにしました');
  } catch (e) {
    log('スリープ防止を開始できません', e.message);
  }
}

function stop() {
  if (!proc) return;
  const p = proc;
  proc = null;
  try {
    p.stdin.end();
    p.kill();
  } catch {
    /* 無視 */
  }
  log('スリープ防止を解除しました');
}

/** key の処理が続いている間はスリープさせない（on = false で解除） */
export function keepAwake(key, on) {
  if (on) holders.add(key);
  else holders.delete(key);
  clearTimeout(stopTimer);
  stopTimer = null;
  if (holders.size) start();
  // 次の処理がすぐ続くことが多いので、少し待ってから解除する
  else if (proc) stopTimer = setTimeout(stop, 15000);
}

export function keepAwakeShutdown() {
  holders.clear();
  clearTimeout(stopTimer);
  stop();
}
