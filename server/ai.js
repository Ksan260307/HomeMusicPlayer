// AI 解析（Python のワーカー）の管理
//   - ボーカル判定: 曲のいくつかの場所を聞いて「歌っているか」を判定（PANNs）
//   - 書き起こし: 歌詞が見つからない曲を Whisper で文字にする
//   - タイミング合わせ: 時刻のない歌詞を曲に合わせる（Whisper で聞き取った位置と照合）
// CPU だけで動かすため 1 曲ずつ順番に処理し、ワーカーは優先度を下げて動かす。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { DATA_DIR, ROOT } from './config.js';
import { log } from './log.js';
import { keepAwake } from './keepawake.js';

const VENV = path.join(DATA_DIR, 'ai-venv');
const PYTHON = process.platform === 'win32' ? path.join(VENV, 'Scripts', 'python.exe') : path.join(VENV, 'bin', 'python');
const WORKER = path.join(ROOT, 'ai', 'worker.py');
const MODELS_DIR = path.join(DATA_DIR, 'ai-models');
const IDLE_MS = 3 * 60 * 1000;

export const PRIORITY = { batch: 0, prefetch: 5, playing: 8, user: 10 };

/** 1 件の解析にかけてよい時間（ワーカーが固まったときに止めるため） */
function timeLimit(task, duration) {
  const d = Number(duration) || 600;
  const min = 60 * 1000;
  if (task === 'detect') return 10 * min;
  if (task === 'align') return 15 * min + d * 3000;
  if (task === 'transcribe') return 20 * min + d * 5000;
  return 30 * min;
}

class AiService extends EventEmitter {
  constructor() {
    super();
    this.queue = []; // { key, task, id, args, prio, resolvers: [] }
    this.current = null;
    this.proc = null;
    this.pending = new Map(); // 要求番号 → { resolve, reject }
    this.seq = 0;
    this.idleTimer = null;
    this.lastError = null;
    // 予約中の曲ごとに状態の通知を待つので、上限の警告は出さない
    this.setMaxListeners(0);
  }

  get available() {
    return fs.existsSync(PYTHON) && fs.existsSync(WORKER);
  }

  status() {
    return {
      available: this.available,
      running: this.current ? { task: this.current.task, id: this.current.id, progress: this.current.progress || 0, startedAt: this.current.startedAt } : null,
      queued: this.queue.length,
      queuedByTask: this.queue.reduce((m, j) => ((m[j.task] = (m[j.task] || 0) + 1), m), {}),
      lastError: this.lastError,
    };
  }

  isQueued(id, task) {
    return this.queue.some((j) => j.id === id && (!task || j.task === task)) || (this.current?.id === id && (!task || this.current.task === task));
  }

  /** 解析を予約する。同じ曲・同じ作業がすでに待っていれば優先度だけ上げる */
  enqueue(task, id, args, prio = PRIORITY.batch) {
    if (!this.available) return Promise.reject(new Error('AI 解析の環境がありません（設定画面からセットアップしてください）'));
    const key = `${task}:${id}`;
    if (this.current?.key === key) return new Promise((resolve, reject) => this.current.resolvers.push({ resolve, reject }));
    let job = this.queue.find((j) => j.key === key);
    if (job) {
      job.prio = Math.max(job.prio, prio);
      job.args = args;
    } else {
      job = { key, task, id, args, prio, resolvers: [], at: Date.now() };
      this.queue.push(job);
    }
    const p = new Promise((resolve, reject) => job.resolvers.push({ resolve, reject }));
    this.emitStatus();
    setImmediate(() => this.pump());
    return p;
  }

  /** 優先度が指定値より低い待ちを取り消す（まとめて解析の停止など） */
  clear(belowPrio = PRIORITY.prefetch) {
    const keep = [];
    for (const j of this.queue) {
      if (j.prio < belowPrio) j.resolvers.forEach((r) => r.reject(Object.assign(new Error('取り消しました'), { cancelled: true })));
      else keep.push(j);
    }
    this.queue = keep;
    this.emitStatus();
  }

  /** 指定した曲の待ちを取り消す（曲ファイルの名前が変わった・消えたとき） */
  drop(ids) {
    const keep = [];
    for (const j of this.queue) {
      if (ids.has(j.id)) j.resolvers.forEach((r) => r.reject(Object.assign(new Error('取り消しました'), { cancelled: true })));
      else keep.push(j);
    }
    if (keep.length === this.queue.length) return;
    this.queue = keep;
    this.emitStatus();
  }

  emitStatus() {
    // 解析が続いている間はスリープさせない
    keepAwake('ai', !!(this.current || this.queue.length));
    this.emit('status', this.status());
  }

  async pump() {
    if (this.current || !this.queue.length) return;
    this.queue.sort((a, b) => b.prio - a.prio || a.at - b.at);
    const job = this.queue.shift();
    this.current = { ...job, startedAt: Date.now(), progress: 0 };
    clearTimeout(this.idleTimer);
    this.emitStatus();
    try {
      const result = await this.call(job.task, job.args, (p) => {
        this.current.progress = p;
        this.emitStatus();
      });
      this.lastError = null;
      job.resolvers.forEach((r) => r.resolve(result));
    } catch (e) {
      this.lastError = e.message;
      log('AI 解析エラー', job.task, job.id, e.message);
      job.resolvers.forEach((r) => r.reject(e));
    } finally {
      this.current = null;
      this.emitStatus();
      if (this.queue.length) setImmediate(() => this.pump());
      else this.idleTimer = setTimeout(() => this.stopWorker(), IDLE_MS);
    }
  }

  startWorker() {
    if (this.proc) return;
    fs.mkdirSync(MODELS_DIR, { recursive: true });
    const threads = Math.max(1, Math.min(4, os.cpus().length - 1));
    const proc = spawn(PYTHON, ['-u', WORKER], {
      cwd: ROOT,
      windowsHide: true,
      env: {
        ...process.env,
        PYTHONIOENCODING: 'utf-8',
        HMP_MODELS_DIR: MODELS_DIR,
        HF_HOME: path.join(MODELS_DIR, 'hf'),
        HMP_THREADS: String(threads),
        OMP_NUM_THREADS: String(threads),
      },
    });
    try {
      // 音楽の再生や画面の操作を邪魔しないよう優先度を下げる
      os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
    } catch {
      /* 失敗しても動作はする */
    }
    this.proc = proc;
    proc.stdin.on('error', () => {});
    readline.createInterface({ input: proc.stdout }).on('line', (line) => this.onLine(line));
    let errBuf = '';
    proc.stderr.on('data', (d) => {
      errBuf = (errBuf + d.toString()).slice(-4000);
    });
    proc.on('exit', (code) => {
      if (code) log('AI ワーカーが終了しました', code, errBuf.split('\n').slice(-6).join(' | '));
      // 止めたあとに新しいワーカーを起動していれば、そちらには触らない
      if (this.proc !== proc) return;
      this.proc = null;
      // サーバーを止めたときは「失敗」にせず、次に起動したときにやり直せるようにする
      const err = this.closing
        ? Object.assign(new Error('サーバーを停止しました'), { cancelled: true })
        : new Error(`AI ワーカーが終了しました (${code}) ${errBuf.split('\n').filter(Boolean).slice(-1)[0] || ''}`);
      for (const [, p] of this.pending) p.reject(err);
      this.pending.clear();
    });
  }

  /** 固まったワーカーを止める（次の解析では新しく起動する） */
  killWorker() {
    const proc = this.proc;
    if (!proc) return;
    this.proc = null;
    this.pending.clear();
    try {
      proc.kill();
    } catch {
      /* 無視 */
    }
  }

  stopWorker() {
    if (this.proc && !this.current) {
      try {
        this.proc.stdin.end();
        this.proc.kill();
      } catch {
        /* 無視 */
      }
      this.proc = null;
    }
  }

  onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) return;
    if (msg.progress != null) return p.onProgress?.(msg.progress);
    this.pending.delete(msg.id);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(new Error(msg.error || 'AI 解析に失敗しました'));
  }

  call(cmd, args, onProgress) {
    this.startWorker();
    const id = ++this.seq;
    const { _duration, ...payload } = args;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        log('AI 解析が時間切れになりました', cmd);
        this.pending.delete(id);
        reject(new Error('時間がかかりすぎたため中断しました'));
        this.killWorker();
      }, timeLimit(cmd, _duration));
      const settle = (fn) => (v) => {
        clearTimeout(timer);
        fn(v);
      };
      this.pending.set(id, { resolve: settle(resolve), reject: settle(reject), onProgress });
      this.proc.stdin.write(`${JSON.stringify({ id, cmd, ...payload })}\n`);
    });
  }

  shutdown() {
    this.closing = true;
    this.clear(Infinity);
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        /* 無視 */
      }
    }
  }
}

export const ai = new AiService();
