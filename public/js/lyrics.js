// 歌詞: 取得・表示（再生に合わせて流れる）・カラオケ画面
import { api } from './api.js';
import { conn, ctl } from './connect.js';
import { h, fill, icon, iconButton, Emitter, toast, fmtTime } from './util.js';
import { artEl } from './ui.js';
import { go, enc } from './nav.js';

export const SOURCE_LABELS = {
  file: '曲ファイル（.lrc）', tag: '曲ファイル（タグ）', lrclib: 'LRCLIB', vocadb: 'VocaDB', utanet: '歌ネット', jlyric: 'J-Lyric', utaten: 'UtaTen', lyricsovh: 'lyrics.ovh',
  joysound: 'JOYSOUND', kashinavi: '歌詞ナビ', darklyrics: 'DarkLyrics', ufret: 'U-FRET', keytube: 'KeyTube', jtotal: 'J-Total Music', rocklyric: 'ROCK LYRIC', web: 'ネットのページ', ai: 'AI 書き起こし', manual: '手入力',
};
export const KIND_LABELS = { vocal: '歌もの', novox: '声のみ（歌詞なし）', inst: 'インスト', unknown: '判定不明' };
export const TASK_LABELS = { detect: 'ボーカルを判定', align: 'タイミングを合わせ' };

// ------------------------------------------------------------ ルビ（漢字(よみ)）
const RUBY = /([一-鿿々〆ヵヶ]+)[(（]([ぁ-ゖァ-ヺー]+)[)）]/g;

/** 歌詞の 1 行 → ルビ付きの要素 */
export function rubyNodes(text) {
  const out = [];
  let last = 0;
  for (const m of String(text).matchAll(RUBY)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(h('ruby', m[1], h('rt', m[2])));
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
export const stripRuby = (text) => String(text).replace(RUBY, '$1');

// ------------------------------------------------------------ 歌詞のキャッシュ
class LyricsStore extends Emitter {
  constructor() {
    super();
    this.cache = new Map(); // id → { rec, queued, aiAvailable }
    this.loading = new Map();
    this.jobs = null;
    conn.on('lyrics', (id) => {
      if (this.cache.has(id)) this.load(id, { force: true, ensure: false });
    });
    conn.on('lyricsJobs', (jobs, counts) => {
      this.jobs = jobs;
      this.counts = counts;
      this.emit('jobs', jobs, counts);
    });
  }

  peek(id) {
    return this.cache.get(id) || null;
  }

  load(id, { force = false, ensure = true, prefetch = false } = {}) {
    if (!id) return Promise.resolve(null);
    if (!force && this.cache.has(id)) return Promise.resolve(this.cache.get(id));
    if (this.loading.has(id)) return this.loading.get(id);
    const q = new URLSearchParams();
    if (!ensure) q.set('ensure', '0');
    if (prefetch) q.set('prefetch', '1');
    const p = api.get(`/api/lyrics/${enc(id)}?${q}`)
      .then((r) => {
        this.cache.set(id, r);
        if (this.cache.size > 60) this.cache.delete(this.cache.keys().next().value);
        this.emit('change', id, r);
        return r;
      })
      .finally(() => this.loading.delete(id));
    this.loading.set(id, p);
    return p;
  }

  set(id, rec) {
    const cur = this.cache.get(id) || { queued: false, aiAvailable: false };
    const r = { ...cur, lyrics: rec, queued: false };
    this.cache.set(id, r);
    this.emit('change', id, r);
  }

  async action(id, name, body = {}) {
    const r = await api.post(`/api/lyrics/${enc(id)}/${name}`, body);
    if (r?.lyrics) this.set(id, r.lyrics);
    else this.load(id, { force: true, ensure: false });
    return r;
  }

  async save(id, body) {
    const r = await api.put(`/api/lyrics/${enc(id)}`, body);
    this.set(id, r.lyrics);
    return r.lyrics;
  }

  /** いま AI がこの曲を処理していれば { task, progress } */
  aiRunning(id) {
    const run = this.jobs?.ai?.running;
    return run && run.id === id ? run : null;
  }
}
export const lyricsStore = new LyricsStore();

// 次の曲の歌詞を先に取りに行く（再生が切り替わった瞬間に表示できるように）
let prefetched = null;
ctl.on('queue', () => {
  const q = ctl.queue;
  const i = ctl.state.index;
  const nextId = q?.[i + 1];
  if (nextId && nextId !== prefetched) {
    prefetched = nextId;
    setTimeout(() => lyricsStore.load(nextId, { prefetch: true }).catch(() => {}), 4000);
  }
});

// ------------------------------------------------------------ 時刻つき歌詞の計算
/** 行の配列（時刻つき）から、いまの位置の行・行内の進み具合・間奏かどうかを求める */
export function lyricPosition(lines, pos) {
  let idx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].t == null) continue;
    if (lines[i].t <= pos + 0.12) idx = i;
    else break;
  }
  const nextIdx = lines.findIndex((l, i) => i > idx && l.t != null && l.text.trim());
  const cur = lines[idx];
  const next = lines[nextIdx];
  // 行の長さ: 次の行まで。ただし間奏が長いときは文字数から見積もる
  let progress = 0;
  let interlude = null;
  if (cur && cur.text.trim()) {
    const chars = [...cur.text.replace(/[(（][^)）]*[)）]/g, '')].length;
    const span = Math.max(0.6, Math.min(next ? next.t - cur.t : chars * 0.4 + 2, chars * 0.42 + 2.2));
    progress = Math.max(0, Math.min(1, (pos - cur.t) / span));
    const endAt = cur.t + span;
    if (next && next.t - endAt > 6 && pos > endAt) interlude = { until: next.t, left: next.t - pos };
  } else if (next) {
    // 曲の始まり、または空行（段落の区切り）の後
    const from = cur?.t ?? 0;
    if (next.t - Math.max(from, 0) > 5) interlude = { until: next.t, left: next.t - pos };
  }
  return { idx, nextIdx, progress, interlude };
}

const offsetKey = (id) => `hmp-lyr-off:${id}`;
export const getOffset = (id) => Number(localStorage.getItem(offsetKey(id))) || 0;
export function setOffset(id, v) {
  v = Math.round(v * 10) / 10;
  if (v) localStorage.setItem(offsetKey(id), String(v));
  else localStorage.removeItem(offsetKey(id));
  return v;
}

// ------------------------------------------------------------ 歌詞パネル（PC の右側・スマホのフル画面プレイヤー）
export class LyricsPanel {
  constructor({ compact = false, onKaraoke } = {}) {
    this.compact = compact;
    this.onKaraoke = onKaraoke || ((t) => openKaraoke(t));
    this.track = null;
    this.data = null;
    this.lineEls = [];
    this.activeIdx = -2;
    this.userScrollUntil = 0;
    this.visible = false;
    this.headTitle = h('div.ly-head-title');
    this.headBtns = h('div.ly-head-btns');
    this.body = h('div.ly-body');
    this.scroller = h('div.ly-scroll', { tabindex: '-1' }, this.body);
    this.foot = h('div.ly-foot');
    this.el = h('div.lyrics-panel', { class: compact ? 'compact' : '' }, h('div.ly-head', this.headTitle, this.headBtns), this.scroller, this.foot);
    const markUser = () => {
      this.userScrollUntil = performance.now() + 4000;
    };
    this.scroller.addEventListener('wheel', markUser, { passive: true });
    this.scroller.addEventListener('touchmove', markUser, { passive: true });
    this.offs = [
      ctl.on('state', () => this.sync()),
      ctl.on('target', () => this.sync()),
      lyricsStore.on('change', (id) => id === this.track?.id && this.render()),
      lyricsStore.on('jobs', () => this.track && this.data && ['none', 'plain'].includes(this.data.lyrics?.status ?? 'none') && this.render()),
    ];
    this.loop = this.loop.bind(this);
    this.sync();
  }

  setVisible(v) {
    this.visible = v;
    if (v) {
      this.sync();
      this.activeIdx = -2;
      requestAnimationFrame(this.loop);
    }
  }

  destroy() {
    this.offs.forEach((f) => f());
    this.visible = false;
  }

  sync() {
    const t = ctl.track;
    if (t?.id === this.track?.id) return;
    this.track = t;
    this.data = t ? lyricsStore.peek(t.id) : null;
    this.render();
    if (t) {
      lyricsStore.load(t.id).catch((e) => {
        if (this.track?.id === t.id) {
          this.data = { error: e.message };
          this.render();
        }
      });
    }
  }

  render() {
    const t = this.track;
    this.data = t ? lyricsStore.peek(t.id) || this.data : null;
    const d = this.data;
    const rec = d?.lyrics;
    this.lineEls = [];
    this.activeIdx = -2;
    fill(this.headTitle, h('span', '歌詞'));
    fill(this.headBtns);
    fill(this.foot);
    fill(this.body);
    this.el.classList.remove('synced');
    if (!t) {
      this.body.append(h('div.ly-msg', '再生中の曲はありません'));
      return;
    }
    if (rec?.lines?.some((l) => l.text.trim())) {
      this.headBtns.append(iconButton('mic', 'カラオケ表示', () => this.onKaraoke(t), 'ly-btn'));
    }
    this.headBtns.append(iconButton('edit', '歌詞を編集', () => go(`#/lyrics/${enc(t.id)}`), 'ly-btn'));
    if (d?.error) {
      this.body.append(h('div.ly-msg', '歌詞を読み込めませんでした', h('div.dim', d.error)));
      return;
    }
    if (!d) {
      this.body.append(h('div.ly-msg', h('div.spinner.small'), '歌詞を探しています…'));
      return;
    }
    const running = lyricsStore.aiRunning(t.id);
    const aiState = rec?.ai?.state;
    const aiMsg = () => {
      if (running) return h('div.ly-ai', icon('sparkle', 'ic-sm'), `AI が${TASK_LABELS[running.task] || '解析'}ています… ${Math.round((running.progress || 0) * 100)}%`, h('div.progress', h('i', { style: { width: `${Math.max(3, (running.progress || 0) * 100)}%` } })));
      if (aiState === 'queued') return h('div.ly-ai', icon('sparkle', 'ic-sm'), `AI 解析の順番待ちです（${TASK_LABELS[rec.ai.task] || '解析'}）`);
      if (aiState === 'failed') return h('div.ly-ai.err', `AI 解析に失敗しました: ${rec.ai.error || ''}`);
      return null;
    };
    const status = rec?.status || (d.queued ? 'searching' : 'none');

    if (status === 'searching' || (!rec && d.queued)) {
      this.body.append(h('div.ly-msg', h('div.spinner.small'), '歌詞を探しています…'));
      return;
    }
    if (status === 'synced' || status === 'plain') {
      const synced = status === 'synced';
      this.el.classList.toggle('synced', synced);
      rec.lines.forEach((l, i) => {
        const el = l.text.trim()
          ? h('p.ly-line', { dataset: { i: String(i) } }, rubyNodes(l.text))
          : h('p.ly-gap', { 'aria-hidden': 'true' });
        if (synced && l.t != null && l.text.trim()) {
          el.classList.add('seekable');
          el.addEventListener('click', () => ctl.seek(Math.max(0, l.t - 0.05 - getOffset(t.id))));
        }
        this.lineEls.push(el);
        this.body.append(el);
      });
      if (!synced) {
        this.body.prepend(h('div.ly-note',
          h('div', 'タイミングの情報がないため、歌詞は自動で流れません。'),
          aiMsg() || h('div.ly-note-btns',
            d.aiAvailable ? h('button.btn.small', { type: 'button', onclick: () => this.ai('align') }, icon('sparkle', 'ic-sm'), h('span', 'AI で合わせる')) : null,
            h('button.btn.small', { type: 'button', onclick: () => go(`#/lyrics/${enc(t.id)}?tab=timing`) }, '手で合わせる'))));
      } else {
        const m = aiMsg();
        if (m) this.body.prepend(m);
      }
      this.foot.append(sourceCredit(rec));
      if (synced && this.visible) requestAnimationFrame(this.loop);
      return;
    }
    if (status === 'review') {
      this.body.append(h('div.ly-msg.left', h('strong', '歌詞の候補が見つかりました'), h('div.dim', 'この曲の歌詞か確認してください。')));
      rec.candidates.forEach((c, i) => this.body.append(candidateCard(t.id, c, i)));
      return;
    }
    if (status === 'inst' && rec.kind === 'vocal') {
      // 歌ものだが、ネットに歌詞が見つからなかった曲
      this.body.append(h('div.ly-msg', icon('lyrics', 'big-dim'), '歌詞なし（ネットに歌詞が見つかりませんでした）',
        h('div.ly-msg-btns',
          h('button.btn.small', { type: 'button', onclick: () => go(`#/lyrics/${enc(t.id)}`) }, '歌詞を入力する'),
          h('button.btn.small', { type: 'button', onclick: () => lyricsStore.action(t.id, 'refetch').then(() => toast('もう一度探しています')).catch((e) => toast(e.message)) }, '再検索'))));
      return;
    }
    if (status === 'inst') {
      this.body.append(h('div.ly-msg', icon('music', 'big-dim'), rec.kind === 'novox' ? '歌詞のない曲です（声のみ）' : 'インストゥルメンタル（歌詞なし）',
        h('div.ly-msg-btns', h('button.btn.small', { type: 'button', onclick: () => go(`#/lyrics/${enc(t.id)}`) }, '歌詞を入力する'))));
      return;
    }
    // 見つからない・エラー
    const ai = aiMsg();
    const unknown = rec?.kind === 'unknown' && rec?.ai?.state === 'done';
    this.body.append(h('div.ly-msg',
      icon('lyrics', 'big-dim'),
      status === 'error' ? '歌詞を取得できませんでした' : unknown ? '歌があるか判断できませんでした' : '歌詞が見つかりませんでした',
      status === 'error' && rec?.error ? h('div.dim.small', rec.error) : null,
      ai || h('div.ly-msg-btns',
        unknown ? [
          h('button.btn.small', { type: 'button', onclick: () => this.setKind('vocal') }, '歌もの'),
          h('button.btn.small', { type: 'button', onclick: () => this.setKind('inst') }, 'インスト'),
        ] : null,
        h('button.btn.small', { type: 'button', onclick: () => go(`#/lyrics/${enc(t.id)}`) }, '歌詞を入力'),
        h('button.btn.small', { type: 'button', onclick: () => lyricsStore.action(t.id, 'refetch').then(() => toast('もう一度探しています')).catch((e) => toast(e.message)) }, '再検索'))));
  }

  ai(task) {
    const t = this.track;
    if (!t) return;
    lyricsStore.action(t.id, 'ai', { task }).then(() => toast('AI 解析を予約しました')).catch((e) => toast(e.message));
  }

  setKind(kind) {
    const t = this.track;
    if (t) lyricsStore.save(t.id, { kind }).catch((e) => toast(e.message));
  }

  loop() {
    if (!this.visible || !this.el.classList.contains('synced') || !this.el.isConnected) return;
    const rec = this.data?.lyrics;
    if (rec && this.track) {
      const pos = ctl.position + getOffset(this.track.id);
      const { idx } = lyricPosition(rec.lines, pos);
      if (idx !== this.activeIdx) {
        this.lineEls[this.activeIdx]?.classList.remove('active');
        this.activeIdx = idx;
        const el = this.lineEls[idx];
        el?.classList.add('active');
        this.lineEls.forEach((x, i) => x.classList.toggle('past', i < idx));
        if (el && performance.now() > this.userScrollUntil) {
          const top = el.offsetTop - this.scroller.clientHeight * 0.38;
          this.scroller.scrollTo({ top, behavior: 'smooth' });
        }
      }
    }
    requestAnimationFrame(this.loop);
  }
}

export function sourceCredit(rec) {
  if (!rec?.source) return null;
  const label = SOURCE_LABELS[rec.source] || rec.source;
  const timing = rec.timing === 'ai' ? '（タイミング: AI）' : rec.timing === 'manual' ? '（タイミング: 手動）' : '';
  return h('div.ly-credit',
    rec.sourceUrl ? ['歌詞: ', h('a', { href: rec.sourceUrl, target: '_blank', rel: 'noopener noreferrer' }, label)] : `歌詞: ${label}`,
    timing,
    rec.edited ? ' · 編集済み' : '',
    rec.locked ? [' · ', icon('lock', 'ic-xs'), '保護'] : '');
}

export function candidateCard(id, c, i, { onDone } = {}) {
  const preview = (c.lines || c.preview || []).map((l) => (typeof l === 'string' ? l : l.text)).filter(Boolean).slice(0, 4);
  return h('div.ly-cand',
    h('div.ly-cand-head',
      h('span.badge', SOURCE_LABELS[c.source] || c.source),
      c.synced ? h('span.badge.ok', '時刻つき') : null,
      h('span.ly-cand-title.ellip', `${c.title || ''}${c.artist ? ` / ${c.artist}` : ''}`)),
    c.reasons?.length ? h('div.ly-cand-why', c.reasons.join('・')) : null,
    h('div.ly-cand-preview', preview.map((l) => h('div.ellip', stripRuby(l)))),
    h('div.ly-cand-btns',
      c.url ? h('a.btn.small', { href: c.url, target: '_blank', rel: 'noopener noreferrer' }, icon('external', 'ic-sm'), h('span', '出典')) : null,
      h('button.btn.small', { type: 'button', onclick: () => lyricsStore.action(id, 'reject', { index: i }).then(() => onDone?.()).catch((e) => toast(e.message)) }, '違う'),
      h('button.btn.small.primary', { type: 'button', onclick: () => lyricsStore.action(id, 'accept', { index: i }).then(() => { toast('歌詞を採用しました'); onDone?.(); }).catch((e) => toast(e.message)) }, 'この歌詞にする')));
}

// ------------------------------------------------------------ カラオケ画面
let karaoke = null;

export function openKaraoke(track = ctl.track) {
  if (!track) return;
  karaoke?.close();
  karaoke = new Karaoke(track);
}

class Karaoke {
  constructor(track) {
    this.track = track;
    this.lines = [];
    this.raf = 0;
    this.cur = h('div.kr-cur');
    this.prev = h('div.kr-prev');
    this.next1 = h('div.kr-next');
    this.next2 = h('div.kr-next.far');
    this.interlude = h('div.kr-interlude', { hidden: true });
    this.stage = h('div.kr-stage', this.prev, this.cur, this.next1, this.next2, this.interlude);
    this.offsetLabel = h('span.kr-offset-val');
    this.playBtn = iconButton('play', '再生 / 一時停止', () => ctl.toggle(), 'kr-btn kr-play');
    this.title = h('div.kr-title');
    this.timeEl = h('span.kr-time');
    this.el = h('div#karaoke', { role: 'dialog', 'aria-label': 'カラオケ表示' },
      h('div.kr-bg'),
      h('div.kr-head',
        h('div.kr-art'),
        h('div.kr-meta', this.title, this.timeEl),
        h('div.kr-tools',
          h('div.kr-offset', { title: '歌詞のずれを調整（この曲だけ）' },
            iconButton('chevron-left', '歌詞を早く', () => this.shift(-0.1), 'kr-btn small'),
            this.offsetLabel,
            iconButton('chevron-right', '歌詞を遅く', () => this.shift(0.1), 'kr-btn small')),
          this.playBtn,
          iconButton('x', '閉じる (Esc)', () => this.close(), 'kr-btn'))),
      this.stage);
    this.onKey = (e) => {
      if (e.key === 'Escape') this.close();
    };
    document.addEventListener('keydown', this.onKey);
    this.offs = [
      ctl.on('state', () => this.onState()),
      lyricsStore.on('change', (id) => id === this.track.id && this.load()),
    ];
    document.body.append(this.el);
    requestAnimationFrame(() => this.el.classList.add('open'));
    this.setTrack(track);
    this.onState();
    this.tick = this.tick.bind(this);
    this.raf = requestAnimationFrame(this.tick);
  }

  setTrack(t) {
    this.track = t;
    fill(this.el.querySelector('.kr-art'), artEl(t.album, 'sm', 'kr-art-img'));
    this.el.querySelector('.kr-bg').style.backgroundImage = `url("/api/art/${t.al}?s=lg")`;
    fill(this.title, h('strong.ellip', t.t), h('span.ellip', t.artist));
    this.updateOffset();
    this.load();
  }

  load() {
    const d = lyricsStore.peek(this.track.id);
    if (!d) {
      lyricsStore.load(this.track.id).catch(() => {});
      this.lines = [];
      this.show('歌詞を探しています…');
      return;
    }
    const rec = d.lyrics;
    this.lines = rec?.lines || [];
    this.synced = rec?.status === 'synced';
    this.last = null;
    if (!this.lines.some((l) => l.text.trim())) this.show(rec?.status === 'inst' && rec.kind !== 'vocal' ? '♪ インストゥルメンタル ♪' : '歌詞がありません');
    else if (!this.synced) this.showPlain();
    else this.stage.classList.remove('plain');
  }

  show(msg) {
    this.stage.classList.remove('plain');
    this.prev.textContent = '';
    fill(this.cur, h('span.kr-msg', msg));
    this.next1.textContent = '';
    this.next2.textContent = '';
    this.interlude.hidden = true;
  }

  showPlain() {
    this.stage.classList.add('plain');
    fill(this.cur, h('div.kr-plain', h('div.kr-plain-note', 'タイミングがないため自動では流れません'), this.lines.map((l) => (l.text.trim() ? h('p', rubyNodes(l.text)) : h('p.gap')))));
    this.prev.textContent = '';
    this.next1.textContent = '';
    this.next2.textContent = '';
  }

  onState() {
    const t = ctl.track;
    this.playBtn.querySelector('use').setAttribute('href', `#i-${ctl.state.playing ? 'pause' : 'play'}`);
    if (t && t.id !== this.track.id) this.setTrack(t);
  }

  shift(d) {
    setOffset(this.track.id, getOffset(this.track.id) + d);
    this.updateOffset();
    this.last = null;
  }

  updateOffset() {
    const v = getOffset(this.track.id);
    this.offsetLabel.textContent = v ? `${v > 0 ? '+' : ''}${v.toFixed(1)}s` : '±0';
  }

  lineEl(l) {
    return l && l.text.trim() ? rubyNodes(l.text) : [];
  }

  tick() {
    if (!this.el.isConnected) return;
    this.raf = requestAnimationFrame(this.tick);
    const pos = ctl.position;
    this.timeEl.textContent = `${fmtTime(pos)} / ${fmtTime(ctl.state.duration || this.track.d || 0)}`;
    if (!this.synced || !this.lines.length) return;
    const p = lyricPosition(this.lines, pos + getOffset(this.track.id));
    const key = `${p.idx}`;
    if (key !== this.last) {
      this.last = key;
      const textLines = (from, dir) => {
        for (let i = from; i >= 0 && i < this.lines.length; i += dir) if (this.lines[i].text.trim()) return this.lines[i];
        return null;
      };
      const cur = this.lines[p.idx];
      fill(this.prev, ...this.lineEl(textLines(p.idx - 1, -1)));
      fill(this.cur, h('span.kr-line', this.lineEl(cur && cur.text.trim() ? cur : null)));
      const n1 = p.nextIdx >= 0 ? this.lines[p.nextIdx] : null;
      fill(this.next1, ...this.lineEl(n1));
      const n2 = p.nextIdx >= 0 ? textLines(p.nextIdx + 1, 1) : null;
      fill(this.next2, ...this.lineEl(n2));
      this.cur.classList.remove('pop');
      void this.cur.offsetWidth;
      this.cur.classList.add('pop');
    }
    const line = this.cur.querySelector('.kr-line');
    if (line) line.style.setProperty('--p', `${(p.progress * 100).toFixed(1)}%`);
    if (p.interlude && p.interlude.left > 0) {
      this.interlude.hidden = false;
      const left = Math.ceil(p.interlude.left);
      const dots = left <= 3 ? '●'.repeat(left) : '';
      fill(this.interlude, h('span.kr-note', '♪'), dots ? h('span.kr-dots', dots) : h('span.kr-left', `${left}`));
      this.stage.classList.add('in-interlude');
    } else {
      this.interlude.hidden = true;
      this.stage.classList.remove('in-interlude');
    }
  }

  close() {
    cancelAnimationFrame(this.raf);
    document.removeEventListener('keydown', this.onKey);
    this.offs.forEach((f) => f());
    this.el.classList.remove('open');
    setTimeout(() => this.el.remove(), 250);
    if (karaoke === this) karaoke = null;
  }
}
