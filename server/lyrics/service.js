// 歌詞サービス: 取得 → 照合 → 採用 / 要確認、AI 解析、手修正、保存
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { DATA_DIR, config, writeJsonAtomic } from '../config.js';
import { library } from '../library.js';
import { log } from '../log.js';
import { ai, PRIORITY } from '../ai.js';
import { keepAwake } from '../keepawake.js';
import { syncLrcFile, removeStaleLrc } from './lrcfile.js';
import { fromLocalFiles, fromLrclib, fromVocadb, fromUtanet, fromJlyric } from './sources.js';
import {
  normKey, cleanTitle, primaryArtist, otherArtists, parseFileName, videoIds, isInstrumentalTitle, hasVocalHint, hasInstHint,
  isSoundtrackAlbum, isInstArrangement, looksVocaloid, plainToLines,
} from './text.js';

const DIR = path.join(DATA_DIR, 'lyrics');
const INDEX_FILE = path.join(DIR, 'index.json');
const JOBS_FILE = path.join(DATA_DIR, 'lyrics-jobs.json'); // まとめて処理が動いていたか（起動し直したら再開する）
fs.mkdirSync(DIR, { recursive: true });

const ACCEPT = 70; // これ以上なら自動で採用
const REVIEW = 25; // これ以上なら「要確認」に候補として残す
const TRANSCRIBE_MAX_SEC = 20 * 60; // これより長い曲（メドレー・DJ ミックスなど）は書き起こさない
const UNKNOWN_ARTISTS = /^(?:unknown(?: artist)?|不明なアーティスト|various artists?|va|v\.a\.|オムニバス)$/i;

const fileOf = (id) => path.join(DIR, `${id}.json`);

/** 照合の点数 */
export function scoreCandidate(info, c) {
  let score = 0;
  const reasons = [];
  if (c.trusted) return { score: 200, reasons: ['曲ファイルの歌詞'] };
  const tA = normKey(info.title);
  const tB = normKey(cleanTitle(c.title || ''));
  if (tA && tA === tB) {
    score += 50;
    reasons.push('曲名が一致');
  } else if (tA && tB && Math.min(tA.length, tB.length) >= 3 && (tA.includes(tB) || tB.includes(tA))) {
    score += 25;
    reasons.push('曲名がほぼ一致');
  } else {
    score -= 40;
    reasons.push('曲名が違う');
  }
  if (info.artist) {
    const aA = normKey(info.artist);
    const aB = normKey(c.artist || '');
    const pB = normKey(primaryArtist(c.artist || ''));
    if (aB && (aA === aB || aA === pB || aB.includes(aA) || (pB && aA.includes(pB)))) {
      score += 30;
      reasons.push('歌手が一致');
    } else if (aB) {
      score -= 25;
      reasons.push('歌手が違う');
    }
  }
  if (c.duration && info.duration) {
    const diff = Math.abs(c.duration - info.duration);
    if (diff <= 3) {
      score += 25;
      reasons.push('長さが一致');
    } else if (diff <= 8) score += 8;
    else if (diff > 20) {
      score -= 30;
      reasons.push(`長さが違う（${Math.round(diff)} 秒差）`);
    }
  }
  if (c.byVideoId) {
    score += 60;
    reasons.push('動画 ID で特定');
  }
  return { score, reasons };
}

/** 照合に使う曲の情報（タグがなければファイル名から） */
export function searchInfo(track) {
  const file = parseFileName(track.path);
  const baseName = path.basename(track.path, path.extname(track.path));
  let rawTitle = track.t || file.title;
  let artist = [track.a, track.aa].find((a) => a && !UNKNOWN_ARTISTS.test(a.trim())) || '';
  if (!artist && file.artist && normKey(rawTitle) === normKey(baseName)) {
    rawTitle = file.title;
    artist = file.artist;
  }
  const album = library.getAlbum(track.alId)?.title || track.al || '';
  return {
    rawTitle,
    title: cleanTitle(rawTitle),
    artist: primaryArtist(artist),
    fullArtist: artist,
    coArtists: otherArtists(artist),
    album,
    genre: track.g || '',
    duration: track.d || 0,
    videoIds: videoIds(track.path, track.t),
    vocaloid: looksVocaloid(track.a, track.aa, track.t, album, track.g, baseName),
    soundtrack: isSoundtrackAlbum({ album, genre: track.g }),
    instArrange: isInstArrangement(album, path.basename(track.dir || path.dirname(track.path))),
  };
}

/**
 * 設定「インストとして扱う歌手」に当てはまる曲か調べる関数を作る
 *   最初に書かれた歌手名で比べる（「A with B」「A feat. B」は A の曲、「B feat. A」は B の曲）
 */
export function instArtistMatcher(list = config.lyrics.instArtists) {
  const keys = new Set((list || []).map(normKey).filter(Boolean));
  if (!keys.size) return () => false;
  return (track) => {
    // 曲の歌手名を優先し、無いときだけアルバムの歌手名で
    const a = [track?.a, track?.aa].find((x) => x && !UNKNOWN_ARTISTS.test(x.trim()));
    return !!a && keys.has(normKey(primaryArtist(a)));
  };
}

/** 曲の種類を、取得や AI 解析では変えないもの（手で決めた・設定の歌手で決まる） */
const fixedKind = (rec) => rec?.kindBy === 'manual' || rec?.kindBy === 'artist';

/** 歌詞の記録の手間のかかり具合（同じ曲に 2 つあるとき、大きいほうを残す） */
export function recordWorth(r) {
  if (!r) return -1;
  return (
    (r.locked || r.edited || r.kindBy === 'manual' ? 1000 : 0) +
    ({ synced: 400, plain: 300, inst: 200, review: 100 }[r.status] || 0) +
    (r.timing === 'ai' || r.timing === 'manual' || r.source === 'ai' ? 50 : 0) +
    (r.ai?.state === 'done' || r.detect ? 10 : 0)
  );
}

function summarize(rec) {
  return { s: rec.status, k: rec.kind, src: rec.source || null, lk: rec.locked ? 1 : 0, ai: rec.ai?.state || null, tm: rec.timing || null };
}

function sanitizeLines(lines) {
  if (!Array.isArray(lines)) return [];
  return lines.slice(0, 2000).map((l) => ({
    t: Number.isFinite(Number(l?.t)) && l?.t !== null && l?.t !== '' ? Math.max(0, Math.round(Number(l.t) * 100) / 100) : null,
    text: String(l?.text ?? '').slice(0, 500),
  }));
}

const statusFromLines = (lines) => {
  const real = lines.filter((l) => l.text.trim());
  if (!real.length) return 'none';
  return real.every((l) => l.t != null) ? 'synced' : 'plain';
};

class LyricsService extends EventEmitter {
  constructor() {
    super();
    this.index = new Map();
    this.queue = []; // { id, prio, force }
    this.busy = false;
    this.batch = { running: false, done: 0, total: 0 };
    this.aiBatch = { running: false, done: 0, total: 0 };
    this.indexTimer = null;
    this.lrcChain = Promise.resolve(); // .lrc の書き出しは 1 件ずつ
    this.lrcSweeping = false;
    this.savedJobs = null; // 最後に保存した「まとめて処理が動いているか」
    this.resumed = false; // 起動後、前回のまとめて処理を再開し終えたか（それまでは保存しない）
    this.closing = false;
  }

  init() {
    try {
      this.savedJobs = JSON.parse(fs.readFileSync(JOBS_FILE, 'utf8'));
    } catch {
      this.savedJobs = { batch: false, aiBatch: false };
    }
    // 起動直後の読み直しが終わってから、前回止まったまとめて処理を続きから再開する
    library.once('scanned', () => setTimeout(() => this.resumeJobs(), 3000));
    try {
      const raw = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8'));
      for (const [id, s] of Object.entries(raw)) this.index.set(id, s);
    } catch {
      // 索引が無い・壊れているときは個別ファイルから作り直す
      for (const f of fs.readdirSync(DIR)) {
        if (!f.endsWith('.json') || f === 'index.json') continue;
        try {
          const rec = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
          this.index.set(rec.id, summarize(rec));
        } catch {
          /* 無視 */
        }
      }
    }
    if (config.lyrics.writeLrc) setTimeout(() => this.exportLrcAll(), 10000);
    // 前回の途中で止まった AI の状態を戻す
    for (const [id, s] of this.index) {
      if (s.ai === 'queued' || s.ai === 'running') {
        const rec = this.read(id);
        if (rec) {
          rec.ai = null;
          this.write(rec, { silent: true });
        }
      }
    }
  }

  read(id) {
    try {
      return JSON.parse(fs.readFileSync(fileOf(id), 'utf8'));
    } catch {
      return null;
    }
  }

  write(rec, { silent = false } = {}) {
    rec.updatedAt = Date.now();
    writeJsonAtomic(fileOf(rec.id), rec);
    const before = this.index.get(rec.id);
    this.index.set(rec.id, summarize(rec));
    // 時刻つきの歌詞ができた・変わった・無くなったときは .lrc も合わせる
    if (config.lyrics.writeLrc && (rec.status === 'synced' || before?.s === 'synced')) this.queueLrc(rec.id);
    clearTimeout(this.indexTimer);
    this.indexTimer = setTimeout(() => this.flushIndex(), 1500);
    if (!silent) this.emit('updated', rec.id, this.index.get(rec.id));
    return rec;
  }

  queueLrc(id) {
    this.lrcChain = this.lrcChain
      .then(() => syncLrcFile(library.getTrack(id), this.read(id)))
      .catch((e) => log('.lrc を保存できません', id, e.message));
    return this.lrcChain;
  }

  /** .lrc の書き出しをオンにしたとき・起動時に、今ある時刻つきの歌詞をまとめて .lrc にする */
  async exportLrcAll() {
    if (this.lrcSweeping || !config.lyrics.writeLrc) return;
    this.lrcSweeping = true;
    const count = { written: 0, same: 0, removed: 0, skipped: 0 };
    try {
      for (const [id, s] of [...this.index]) {
        if (!config.lyrics.writeLrc) break;
        if (s.s !== 'synced') continue;
        try {
          const r = await syncLrcFile(library.getTrack(id), this.read(id));
          if (r) count[r]++;
        } catch (e) {
          log('.lrc を保存できません', id, e.message);
        }
      }
      log('.lrc を書き出しました', `新規・更新 ${count.written} / 変更なし ${count.same} / もとからある .lrc のため保存せず ${count.skipped}`);
    } finally {
      this.lrcSweeping = false;
    }
    return count;
  }

  flushIndex() {
    clearTimeout(this.indexTimer);
    try {
      writeJsonAtomic(INDEX_FILE, Object.fromEntries(this.index));
    } catch (e) {
      log('歌詞の索引の保存に失敗', e.message);
    }
  }

  blank(id) {
    const t = library.getTrack(id);
    return { v: 1, id, title: t?.t || '', artist: t?.a || '', status: 'none', kind: 'unknown', kindBy: null, lines: [], source: null, timing: null, locked: false, candidates: [], ai: null };
  }

  /** 記録を消す（名前の変更で別の曲へ引き継いだあと） */
  drop(id) {
    try {
      fs.unlinkSync(fileOf(id));
    } catch {
      /* 無い */
    }
    if (this.index.delete(id)) {
      clearTimeout(this.indexTimer);
      this.indexTimer = setTimeout(() => this.flushIndex(), 1500);
    }
  }

  /**
   * 曲ファイルの名前の変更・移動・追加・削除に合わせる
   *   名前を変えた曲は、前の名前で見つけた歌詞・AI 解析の結果をそのまま引き継ぐ
   */
  onLibraryChanges({ moves = [], gone = [], fresh = [] }) {
    const toOf = new Map(moves.map((m) => [m.from.id, m.to.id]));
    // 前の名前のまま待っている AI 解析は取り消す（新しい名前で必要なら予約し直す）
    ai.drop(new Set(gone.map((t) => t.id)));
    let moved = 0;
    const reAi = [];
    for (const { from, to } of moves) {
      const old = this.read(from.id);
      if (!old) continue;
      const cur = this.read(to.id);
      if (recordWorth(old) > recordWorth(cur)) {
        const rec = { ...old, id: to.id };
        const st = rec.ai?.state;
        if (st === 'queued' || st === 'running') reAi.push([to.id, rec.ai.task]);
        if (st === 'queued' || st === 'running' || /FileNotFound|No such file/.test(rec.ai?.error || '')) rec.ai = null;
        this.write(rec, { silent: true });
        moved++;
      }
      this.drop(from.id);
    }
    // ネット検索の順番待ちも新しい名前へ（引き継いだ歌詞があれば探さない）
    if (toOf.size) {
      this.queue = this.queue.filter((q) => {
        const to = toOf.get(q.id);
        if (!to) return true;
        if (!this.index.has(to) && !this.queue.some((x) => x.id === to)) {
          q.id = to;
          return true;
        }
        if (q.prio === PRIORITY.batch && this.batch.running) this.batch.done++;
        return false;
      });
    }
    // まとめて処理の途中で増えた曲（名前を変えた曲も含む）は、続けて探す
    if (this.batch.running) {
      const queued = new Set(this.queue.map((q) => q.id));
      let n = 0;
      for (const t of fresh) {
        if (this.index.has(t.id) || queued.has(t.id)) continue;
        this.enqueue(t.id, PRIORITY.batch);
        n++;
      }
      this.batch.total += n;
    }
    for (const [id, task] of reAi) {
      const prio = this.aiPrio(PRIORITY.batch);
      if (prio != null) this.runAi(id, task, prio);
    }
    // 前の名前の .lrc を片づけ、戻ってきた曲の .lrc を書き直す
    if (config.lyrics.writeLrc) {
      for (const t of gone) {
        this.lrcChain = this.lrcChain.then(() => removeStaleLrc(t.path)).catch((e) => log('.lrc を片づけられません', t.path, e.message));
      }
      const movedTo = new Set(toOf.values());
      for (const t of fresh) if (!movedTo.has(t.id) && this.index.get(t.id)?.s === 'synced') this.queueLrc(t.id);
    }
    if (moved) log(`ファイル名の変更・移動に合わせて歌詞を引き継ぎました: ${moved} 曲`);
    this.emitJobs();
  }

  /** 画面から: 歌詞を返す（無ければ取得を予約） */
  get(id, { ensure = false, prio = PRIORITY.user } = {}) {
    const rec = this.read(id);
    if (ensure) this.ensure(id, prio, rec);
    return rec;
  }

  /** 必要なら取得・AI 解析を予約する */
  ensure(id, prio = PRIORITY.user, rec = this.read(id)) {
    if (!library.getTrack(id)) return;
    if (!rec || rec.status === 'error') return this.enqueue(id, prio);
    if (!ai.available || rec.locked) return;
    // まとめて解析で順番待ちの曲を再生したら、先に解析する
    if (rec.ai?.state === 'queued' && rec.ai.task) return void this.runAi(id, rec.ai.task, prio);
    if (!config.lyrics.aiAuto || rec.ai?.state === 'failed') return;
    if (rec.status === 'plain' && rec.timing == null) this.runAi(id, 'align', prio);
    else if (rec.status === 'none' && rec.kind !== 'inst' && rec.kind !== 'novox' && !rec.ai) this.runAi(id, 'detect', prio);
  }

  enqueue(id, prio = PRIORITY.batch, force = false) {
    const j = this.queue.find((q) => q.id === id);
    if (j) {
      j.prio = Math.max(j.prio, prio);
      j.force = j.force || force;
    } else this.queue.push({ id, prio, force, at: Date.now() });
    setImmediate(() => this.pump());
  }

  async pump() {
    if (this.busy || !this.queue.length) return;
    this.busy = true;
    try {
      while (this.queue.length) {
        this.queue.sort((a, b) => b.prio - a.prio || a.at - b.at);
        const job = this.queue.shift();
        try {
          await this.fetchFor(job.id, { force: job.force, prio: job.prio });
        } catch (e) {
          log('歌詞の取得に失敗', job.id, e.message);
          const rec = this.read(job.id) || this.blank(job.id);
          if (rec.status === 'none' && !rec.lines.length) {
            rec.status = 'error';
            rec.error = e.message;
            rec.checkedAt = Date.now();
            this.write(rec);
          }
        }
        if (job.prio === PRIORITY.batch && this.batch.running) {
          this.batch.done++;
          this.emitJobs();
        }
      }
    } finally {
      this.busy = false;
      if (this.batch.running && !this.queue.some((q) => q.prio === PRIORITY.batch)) {
        this.batch.running = false;
        keepAwake('lyrics-batch', false);
        this.checkAiBatchDone();
        this.emitJobs();
      }
    }
  }

  // ---------------------------------------------------------------- 取得の本体
  async fetchFor(id, { force = false, prio = PRIORITY.batch } = {}) {
    const track = library.getTrack(id);
    if (!track) return null;
    const prev = this.read(id);
    if (prev?.locked && !force) return prev;
    const rec = prev && !force ? prev : { ...this.blank(id), kind: prev?.kind || 'unknown', kindBy: prev?.kindBy || null, locked: false };
    if (prev?.kindBy === 'manual') {
      rec.kind = prev.kind;
      rec.kindBy = 'manual';
    }
    const info = searchInfo(track);
    rec.checkedAt = Date.now();
    rec.error = null;
    rec.candidates = [];

    // 歌詞なしと手で決めた曲・設定でインストとして扱う歌手の曲・曲名でインストとわかる曲
    if (rec.kindBy === 'manual' && rec.kind !== 'vocal') return this.write({ ...rec, status: 'inst', lines: [] });
    if (rec.kindBy !== 'manual' && instArtistMatcher()(track)) {
      return this.write({ ...rec, status: 'inst', kind: 'inst', kindBy: 'artist', lines: [], source: null, timing: null });
    }
    if (rec.kindBy === 'artist') {
      // 設定から外した歌手の曲: 種類を決め直す
      rec.kind = 'unknown';
      rec.kindBy = null;
    }
    if (rec.kindBy !== 'manual' && isInstrumentalTitle(info.rawTitle)) {
      return this.write({ ...rec, status: 'inst', kind: 'inst', kindBy: 'title', lines: [], source: null });
    }

    // 1) 曲ファイルの .lrc / 埋め込み歌詞
    const local = await fromLocalFiles(track);
    if (local.length) {
      const best = local.find((c) => c.synced) || local[0];
      return this.adopt(rec, best, { score: 200, reasons: ['曲ファイルの歌詞'] }, prio);
    }

    // 楽器で演奏したアルバム（ソロギター・オルゴール・インスト集など）は、原曲の歌詞を当てはめないよう
    // ネットでは探さず、AI のボーカル判定に任せる
    if (info.instArrange && rec.kindBy !== 'manual') {
      rec.status = 'none';
      rec.lines = [];
      rec.reasons = ['楽器の演奏アルバムのため、歌詞サイトでは探していません'];
      this.write(rec);
      const aiPrio = this.aiPrio(prio);
      if (aiPrio != null && rec.kind !== 'inst' && rec.kind !== 'novox') this.runAi(id, 'detect', aiPrio);
      return rec;
    }

    // 2) ネット（ボカロらしい曲は VocaDB を先に）
    const src = config.lyrics.sources;
    const order = info.vocaloid || info.videoIds.length ? ['vocadb', 'lrclib', 'utanet', 'jlyric'] : ['lrclib', 'utanet', 'jlyric', 'vocadb'];
    const fns = { lrclib: fromLrclib, vocadb: fromVocadb, utanet: fromUtanet, jlyric: fromJlyric };
    const found = [];
    const errors = [];
    // 手で「歌もの」にした曲では、歌詞サイトの「インスト」の登録は使わない
    const wantVocal = rec.kindBy === 'manual' && rec.kind === 'vocal';
    const isUsable = (c) => c.lines.length || (c.instrumental && !wantVocal);
    const search = async (q, note) => {
      for (const name of order) {
        if (!src[name]) continue;
        // VocaDB はボカロらしくない曲では最後の手段（見つかっていなければ）
        if (name === 'vocadb' && !info.vocaloid && !info.videoIds.length && found.some((c) => c.score >= REVIEW)) continue;
        // 時刻つきの歌詞は LRCLIB と曲ファイルだけ。十分な候補があれば残りのサイトは見に行かない
        const good = found.filter((c) => c.score >= ACCEPT && isUsable(c));
        if (good.some((c) => c.synced || c.instrumental)) break;
        if (good.length && name !== 'lrclib') break;
        try {
          const list = await fns[name](q);
          for (const c of list) {
            const s = scoreCandidate(q, c);
            found.push({ ...c, score: s.score, reasons: note ? [...s.reasons, note] : s.reasons });
          }
        } catch (e) {
          if (!e.blocked) errors.push(`${name}: ${e.message}`);
        }
      }
    };
    if (info.title) {
      await search(info);
      // 最初の歌手名で見つからなければ、共演の歌手名でも探す（「A with B」で B が歌っている曲など）
      for (const co of info.coArtists) {
        if (found.some((c) => c.score >= REVIEW && isUsable(c))) break;
        await search({ ...info, artist: co }, `共演の歌手名（${co}）で検索`);
      }
    }

    const usable = found.filter(isUsable).sort((a, b) => b.score - a.score || Number(!!b.synced) - Number(!!a.synced));
    const accepted = usable.filter((c) => c.score >= ACCEPT);
    const best = accepted.find((c) => c.synced || c.instrumental) || accepted[0];
    if (best) {
      if (best.instrumental && rec.kindBy !== 'manual') {
        return this.write({ ...rec, status: 'inst', kind: 'inst', kindBy: 'lrclib', lines: [], source: 'lrclib', sourceUrl: best.url });
      }
      if (!best.instrumental) return this.adopt(rec, best, best, prio, usable.filter((c) => c !== best).slice(0, 3));
    }
    const review = usable.filter((c) => c.score >= REVIEW && !c.instrumental).slice(0, 4);
    if (review.length) {
      rec.status = 'review';
      rec.candidates = review.map(stripCandidate);
      rec.error = errors.join(' / ') || null;
      return this.write(rec);
    }
    if (errors.length && !found.length) throw new Error(errors.join(' / '));
    rec.status = 'none';
    rec.lines = [];
    // 見つからなかった: AI でボーカル判定 → 歌ものなら書き起こし
    this.write(rec);
    const aiPrio = this.aiPrio(prio);
    if (aiPrio != null && rec.kind !== 'inst' && rec.kind !== 'novox') this.runAi(id, 'detect', aiPrio);
    return rec;
  }

  /** 候補を採用する */
  adopt(rec, c, scored, prio, others = []) {
    rec.lines = c.lines.map((l) => ({ t: l.t ?? null, text: l.text }));
    rec.status = statusFromLines(rec.lines);
    rec.source = c.source;
    rec.sourceUrl = c.url || null;
    rec.sourceTitle = c.title || null;
    rec.sourceArtist = c.artist || null;
    rec.score = scored.score;
    rec.reasons = scored.reasons;
    rec.timing = rec.status === 'synced' ? 'source' : null;
    rec.candidates = others.map(stripCandidate);
    if (rec.kindBy !== 'manual') {
      rec.kind = 'vocal';
      rec.kindBy = 'lyrics';
    }
    rec.ai = null;
    this.write(rec);
    // 歌詞が見つかったので、順番待ちの AI 解析（ボーカル判定・書き起こし）は取り消す
    ai.drop(new Set([rec.id]));
    const aiPrio = this.aiPrio(prio);
    if (rec.status === 'plain' && aiPrio != null) this.runAi(rec.id, 'align', aiPrio);
    return rec;
  }

  // ---------------------------------------------------------------- AI
  /** 歌詞を探したあとに AI 解析を続けるか（続けるならその優先度） */
  aiPrio(prio) {
    if (!ai.available) return null;
    if (prio >= PRIORITY.prefetch && config.lyrics.aiAuto) return prio;
    // 「AI でまとめて解析」中は、ネットで探し終えた曲も順番に解析する
    if (this.aiBatch.running) return PRIORITY.batch;
    return null;
  }

  /** AI 解析を予約して、終わったら結果を反映する */
  runAi(id, task, prio = PRIORITY.user) {
    const track = library.getTrack(id);
    if (!track || !ai.available) return null;
    if (ai.isQueued(id, task)) {
      ai.enqueue(task, id, this.aiArgs(task, track, this.read(id)), prio).catch(() => {});
      return null;
    }
    const rec = this.read(id) || this.blank(id);
    const args = this.aiArgs(task, track, rec);
    if (!args) return null;
    const at = Date.now();
    rec.ai = { state: 'queued', task, at };
    this.write(rec);
    const onStart = (st) => {
      if (st.running?.id === id && st.running.task === task) {
        const r = this.read(id);
        if (r && r.ai?.state === 'queued') {
          r.ai = { ...r.ai, state: 'running' };
          this.write(r);
        }
      }
    };
    ai.on('status', onStart);
    return ai
      .enqueue(task, id, args, prio)
      .then((result) => this.applyAi(id, task, result, prio))
      .catch((e) => {
        const r = this.read(id);
        if (!r) return;
        // 取り消したときは、そのあとに予約し直した解析の状態を消さない
        if (e.cancelled && r.ai?.at !== at) return;
        r.ai = e.cancelled ? null : { state: 'failed', task, error: e.message, at: Date.now() };
        this.write(r);
      })
      .finally(() => ai.off('status', onStart));
  }

  aiArgs(task, track, rec) {
    if (task === 'detect') return { path: track.path, _duration: track.d };
    if (task === 'transcribe') return { path: track.path, title: track.t, artist: track.a, _duration: track.d };
    if (task === 'align') {
      if (!rec?.lines?.length) return null;
      return { path: track.path, lines: rec.lines.map((l) => l.text), _duration: track.d };
    }
    return null;
  }

  /** ボーカル判定の結果 → 歌もの / 声だけ / インスト / 不明（要確認）
   *  ワーカーの判定を基本に、アルバムや曲名の手がかりで迷う曲は「不明」にして人に確認してもらう */
  classify(track, det) {
    const info = searchInfo(track);
    const chars = det.probe?.chars ?? 0;
    const vocalHint = hasVocalHint(track.t, track.a);
    const instHint = hasInstHint(track.t);
    let kind = det.verdict || 'unknown';
    // サントラ・BGM らしい曲で、聞き取れた言葉が少ないものは断定しない
    if (kind === 'vocal' && (info.soundtrack || instHint) && chars < 30 && !vocalHint) kind = 'unknown';
    // 主題歌・feat. など歌ものらしい曲名なのに歌が見つからないもの
    if ((kind === 'inst' || kind === 'novox') && vocalHint && (det.voiceMax ?? 0) >= 0.08) kind = 'unknown';
    return { kind, score: det.voiceMax ?? 0 };
  }

  applyAi(id, task, result, prio) {
    const track = library.getTrack(id);
    // 解析中に曲ファイルの名前が変わった・消えた（新しい名前の曲は解析し直す）
    if (!track) return null;
    const rec = this.read(id) || this.blank(id);
    rec.ai = { state: 'done', task, at: Date.now() };
    if (task === 'detect') {
      rec.detect = result;
      if (!fixedKind(rec) && rec.kindBy !== 'lyrics') {
        const c = this.classify(track, result);
        rec.kind = c.kind;
        rec.kindBy = 'ai';
        rec.kindScore = Math.round(c.score * 100) / 100;
      }
      if (rec.kind === 'inst' || rec.kind === 'novox') rec.status = rec.lines.length ? rec.status : 'inst';
      const wantText = rec.kind === 'vocal' && !rec.lines.length && !rec.locked;
      if (wantText && (track?.d || 0) > TRANSCRIBE_MAX_SEC) {
        rec.ai = { state: 'failed', task: 'transcribe', error: '20 分を超える曲は書き起こしません', at: Date.now() };
        return this.write(rec);
      }
      this.write(rec);
      // まとめて解析では、ボーカル判定とタイミング合わせを先に済ませてから書き起こす
      if (wantText) this.runAi(id, 'transcribe', prio <= PRIORITY.batch ? PRIORITY.batch - 1 : prio);
      return;
    }
    if (task === 'transcribe') {
      // 待っている間にインスト・声だけと決まった曲には、聞き取った言葉を入れない
      if (rec.locked || (fixedKind(rec) && rec.kind !== 'vocal')) return this.write(rec);
      const lines = sanitizeLines(result.lines || []).filter((l) => l.text.trim());
      if (lines.length >= 2) {
        rec.lines = lines;
        rec.status = 'synced';
        rec.source = 'ai';
        rec.sourceUrl = null;
        rec.timing = 'ai';
        rec.language = result.language || null;
        rec.aiModel = result.model || null;
      } else if (rec.kindBy === 'ai') {
        // 聞き取れる言葉がほとんどない → 声だけの曲として扱う
        rec.kind = 'novox';
        rec.status = 'inst';
      }
      return this.write(rec);
    }
    if (task === 'align') {
      if (rec.locked || !rec.lines.length) return this.write(rec);
      const times = result.times || [];
      if (times.length === rec.lines.length) {
        rec.lines = rec.lines.map((l, i) => ({ ...l, t: times[i] != null ? Math.round(times[i] * 100) / 100 : null }));
        rec.status = statusFromLines(rec.lines);
        rec.timing = 'ai';
        rec.timingScore = result.coverage ?? null;
        rec.aiModel = result.model || null;
      }
      return this.write(rec);
    }
    return this.write(rec);
  }

  // ---------------------------------------------------------------- 手修正・確認
  update(id, body) {
    if (!library.getTrack(id)) throw Object.assign(new Error('曲が見つかりません'), { status: 404 });
    const rec = this.read(id) || this.blank(id);
    if (body.lines !== undefined) {
      rec.lines = sanitizeLines(body.lines);
      rec.status = statusFromLines(rec.lines);
      if (!rec.source || body.source === 'manual') rec.source = 'manual';
      rec.edited = true;
      if (body.timingEdited) rec.timing = rec.status === 'synced' ? 'manual' : null;
      else if (rec.status !== 'synced') rec.timing = null;
      rec.candidates = [];
      if (rec.lines.length && rec.kindBy !== 'manual') {
        rec.kind = 'vocal';
        rec.kindBy = 'lyrics';
      }
    }
    if (typeof body.text === 'string') {
      // 本文だけ直したとき: 行数が同じなら時刻をそのまま引き継ぐ
      const next = plainToLines(body.text);
      const keep = next.length === rec.lines.length;
      rec.lines = next.map((l, i) => ({ t: keep ? rec.lines[i].t : null, text: l.text }));
      rec.status = statusFromLines(rec.lines);
      if (!keep) rec.timing = null;
      rec.edited = true;
      if (!rec.source) rec.source = 'manual';
      rec.candidates = [];
    }
    if (['vocal', 'novox', 'inst'].includes(body.kind)) {
      rec.kind = body.kind;
      rec.kindBy = 'manual';
      if (body.kind !== 'vocal') rec.status = 'inst';
      else rec.status = statusFromLines(rec.lines);
    }
    if (typeof body.locked === 'boolean') rec.locked = body.locked;
    rec.ai = rec.ai?.state === 'failed' ? null : rec.ai;
    this.write(rec);
    // インスト・声だけにした曲の、順番待ちの AI 解析は取り消す
    if (body.kind === 'inst' || body.kind === 'novox') ai.drop(new Set([id]));
    if (body.kind === 'vocal' && !rec.lines.length && !rec.locked) this.enqueue(id, PRIORITY.user, true);
    return rec;
  }

  accept(id, index) {
    const rec = this.read(id);
    const c = rec?.candidates?.[index];
    if (!c) throw Object.assign(new Error('候補がありません'), { status: 404 });
    const others = rec.candidates.filter((_, i) => i !== index);
    return this.adopt(rec, c, { score: c.score, reasons: [...(c.reasons || []), '手動で採用'] }, PRIORITY.user, others);
  }

  reject(id, index) {
    const rec = this.read(id);
    if (!rec?.candidates?.[index]) throw Object.assign(new Error('候補がありません'), { status: 404 });
    rec.candidates.splice(index, 1);
    if (rec.status === 'review' && !rec.candidates.length) {
      rec.status = 'none';
      this.write(rec);
      if (ai.available && rec.kind !== 'inst' && rec.kind !== 'novox') this.runAi(id, 'detect', PRIORITY.user);
      return rec;
    }
    return this.write(rec);
  }

  refetch(id) {
    const rec = this.read(id);
    if (rec?.locked) throw Object.assign(new Error('保護されています。保護を外してから取得し直してください'), { status: 409 });
    this.enqueue(id, PRIORITY.user, true);
    return { ok: true };
  }

  /**
   * 設定「インストとして扱う歌手」を、今ある曲に当てはめる
   *   手で種類を決めた・保護した・歌詞を直した曲はそのまま。設定から外した歌手の曲は探し直す
   */
  applyInstArtists(before = []) {
    const isNow = instArtistMatcher(config.lyrics.instArtists);
    const wasBefore = instArtistMatcher(before);
    const dropIds = new Set();
    let on = 0;
    let off = 0;
    for (const track of library.tracks.values()) {
      const now = isNow(track);
      if (!now && !wasBefore(track)) continue;
      const rec = this.read(track.id);
      if (now) {
        if (rec && (rec.kindBy === 'manual' || rec.locked || rec.edited)) continue;
        if (rec?.kindBy === 'artist' && rec.status === 'inst') continue;
        const base = rec || this.blank(track.id);
        this.write({ ...base, status: 'inst', kind: 'inst', kindBy: 'artist', lines: [], source: null, sourceUrl: null, timing: null, candidates: [], error: null, ai: null, checkedAt: Date.now() });
        dropIds.add(track.id);
        on++;
      } else if (rec?.kindBy === 'artist') {
        this.write({ ...rec, status: 'none', kind: 'unknown', kindBy: null });
        // まとめて処理の数には入れず、ふだんの取得より後に探す
        this.enqueue(track.id, PRIORITY.batch + 1, true);
        off++;
      }
    }
    // ネット検索の順番待ちはそのまま（順番が来ても、設定を見てすぐ終わる）
    if (dropIds.size) ai.drop(dropIds);
    if (on || off) log(`「インストとして扱う歌手」を当てはめました: インストにした曲 ${on} / 探し直す曲 ${off}`);
    this.emitJobs();
    return { on, off };
  }

  // ---------------------------------------------------------------- 一覧・まとめて処理
  counts() {
    const c = { synced: 0, plain: 0, inst: 0, none: 0, review: 0, error: 0, unknown: 0, unchecked: 0 };
    for (const id of library.tracks.keys()) {
      const s = this.index.get(id);
      if (!s) c.unchecked++;
      else {
        c[s.s] = (c[s.s] || 0) + 1;
        if (s.k === 'unknown' && s.s === 'none') c.unknown++;
      }
    }
    return c;
  }

  list(filter) {
    const out = [];
    for (const id of library.tracks.keys()) {
      const s = this.index.get(id);
      if (!s) continue;
      const hit =
        filter === 'review' ? s.s === 'review'
          : filter === 'unknown' ? s.s === 'none' && s.k === 'unknown' && s.ai === 'done'
            : filter === 'none' ? s.s === 'none' || s.s === 'error'
              : filter === 'plain' ? s.s === 'plain'
                : filter === 'ai' ? s.src === 'ai' || s.tm === 'ai'
                  : filter === 'inst' ? s.s === 'inst'
                    : false;
      if (!hit) continue;
      const rec = filter === 'review' || filter === 'unknown' ? this.read(id) : null;
      const t = library.getTrack(id);
      out.push({
        id,
        status: s.s,
        kind: s.k,
        source: s.src,
        ai: s.ai,
        folder: path.basename(t.dir),
        kindScore: rec?.kindScore ?? null,
        error: rec?.error || null,
        candidates: (rec?.candidates || []).map((c) => ({ source: c.source, title: c.title, artist: c.artist, url: c.url, score: c.score, reasons: c.reasons, synced: c.synced, preview: c.lines.slice(0, 8).map((l) => l.text).filter(Boolean).slice(0, 4) })),
      });
      if (out.length >= 2000) break;
    }
    return out;
  }

  startBatch() {
    if (this.batch.running) return this.batch;
    let n = 0;
    for (const id of library.tracks.keys()) {
      const s = this.index.get(id);
      if (!s || s.s === 'error') {
        this.enqueue(id, PRIORITY.batch);
        n++;
      }
    }
    this.batch = { running: n > 0, done: 0, total: n };
    keepAwake('lyrics-batch', n > 0);
    this.emitJobs();
    return this.batch;
  }

  stopBatch() {
    this.queue = this.queue.filter((q) => q.prio > PRIORITY.batch);
    this.batch.running = false;
    keepAwake('lyrics-batch', false);
    this.checkAiBatchDone();
    this.emitJobs();
    return this.batch;
  }

  startAiBatch() {
    if (!ai.available) throw Object.assign(new Error('AI 解析の環境がありません'), { status: 409 });
    // 先に「実行中」にしておく（ネットで探している途中の曲も、終わりしだい解析する）
    this.aiBatch = { running: true, total: 0 };
    // まだネットで探していない曲があれば、先に探す（見つからなかった曲だけを AI で解析する）
    this.startBatch();
    let n = 0;
    for (const id of library.tracks.keys()) {
      const s = this.index.get(id);
      if (!s || s.lk || s.ai === 'queued' || s.ai === 'running' || s.ai === 'failed') continue;
      const missing = s.s === 'none' || s.s === 'error';
      if (s.s === 'plain' && !s.tm) {
        this.runAi(id, 'align', PRIORITY.batch);
        n++;
      } else if (missing && s.k === 'vocal') {
        // ボーカル判定は済んでいて、書き起こしが途中で止まった曲
        this.runAi(id, 'transcribe', PRIORITY.batch - 1);
        n++;
      } else if (missing && s.k !== 'inst' && s.k !== 'novox' && s.ai !== 'done') {
        this.runAi(id, 'detect', PRIORITY.batch);
        n++;
      }
    }
    this.aiBatch.total = n;
    this.checkAiBatchDone();
    this.emitJobs();
    return this.aiBatch;
  }

  stopAiBatch() {
    ai.clear(PRIORITY.prefetch);
    this.aiBatch.running = false;
    this.emitJobs();
  }

  /** ネットの検索も AI の順番待ちも無くなったら「まとめて解析」を終える */
  checkAiBatchDone() {
    if (!this.aiBatch.running || this.batch.running) return;
    const st = ai.status();
    if (!st.running && !st.queued) {
      this.aiBatch.running = false;
      this.emitJobs();
    }
  }

  jobs() {
    return { batch: this.batch, aiBatch: this.aiBatch, queue: this.queue.length, ai: ai.status() };
  }

  emitJobs() {
    this.saveJobs();
    this.emit('jobs', this.jobs());
  }

  /** まとめて処理が動いているかを保存する（PC の再起動などでサーバーが止まっても、次の起動で再開するため） */
  saveJobs() {
    if (!this.resumed || this.closing) return;
    const now = { batch: !!this.batch.running, aiBatch: !!this.aiBatch.running };
    if (this.savedJobs?.batch === now.batch && this.savedJobs?.aiBatch === now.aiBatch) return;
    this.savedJobs = now;
    try {
      writeJsonAtomic(JOBS_FILE, now);
    } catch (e) {
      log('まとめて処理の状態を保存できません', e.message);
    }
  }

  /** 前回の起動で動いていたまとめて処理を、続きから再開する */
  resumeJobs() {
    if (this.resumed) return;
    this.resumed = true;
    const saved = this.savedJobs || {};
    // 起動してすぐ「開始」が押されていたら、それに任せる
    if ((saved.batch || saved.aiBatch) && !this.batch.running && !this.aiBatch.running) {
      try {
        if (saved.aiBatch && ai.available) this.startAiBatch();
        else this.startBatch();
      } catch (e) {
        log('まとめて処理を再開できません', e.message);
      }
      if (this.batch.running || this.aiBatch.running) {
        log(`前回の続きから、まとめて処理を再開しました（ネットで探す ${this.batch.total} 曲 / AI 解析 ${ai.status().queued} 件）`);
      }
    }
    this.saveJobs();
  }

  /** サーバーを止めるとき: 止める途中の状態（AI の待ちの取り消しなど）は保存しない */
  shutdown() {
    this.closing = true;
    this.flushIndex();
  }
}

function stripCandidate(c) {
  return {
    source: c.source, title: c.title || '', artist: c.artist || '', url: c.url || null, duration: c.duration || null,
    score: c.score, reasons: c.reasons || [], synced: !!c.synced, lines: c.lines.slice(0, 1500),
  };
}

export const lyrics = new LyricsService();
ai.on('status', () => {
  // 解析が終わった直後に続きの書き起こしが予約されることがあるので、それを待ってから確かめる
  setImmediate(() => lyrics.checkAiBatchDone());
  lyrics.emitJobs();
});
