// 歌詞の編集画面（#/lyrics/<曲>）と、まとめて確認する画面（#/lyrics-review）
import { api } from './api.js';
import { conn, ctl } from './connect.js';
import { lib } from './library.js';
import { h, fill, icon, iconButton, toast, fmtTime } from './util.js';
import { artEl } from './ui.js';
import { go, enc, replaceHash } from './nav.js';
import { lyricsStore, rubyNodes, sourceCredit, candidateCard, openKaraoke, SOURCE_LABELS, KIND_LABELS, TASK_LABELS } from './lyrics.js';

const STATUS_LABELS = { synced: '時刻つき', plain: 'タイミングなし', inst: '歌詞なし', none: '見つからない', review: '要確認', error: '取得エラー' };

function segmented(options, value, onPick, label) {
  const seg = h('div.segmented', { role: 'radiogroup', 'aria-label': label });
  for (const [v, text] of options) {
    seg.append(h('button', { type: 'button', role: 'radio', 'aria-checked': String(v === value), class: v === value ? 'on' : '', onclick: () => onPick(v) }, text));
  }
  return seg;
}

const fmtT = (t) => (t == null ? '--:--.-' : `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`);

/** LRC 形式（[mm:ss.xx]歌詞）の貼り付けを読む */
function parseLrcText(text) {
  const tag = /\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g;
  const out = [];
  let timed = 0;
  for (const raw of text.replace(/\r/g, '').split('\n')) {
    if (/^\[(?:ar|ti|al|by|offset|length|re|ve):/i.test(raw.trim())) continue;
    const times = [...raw.matchAll(tag)].map((m) => Number(m[1]) * 60 + Number(m[2].replace(':', '.')));
    const body = raw.replace(tag, '').trim();
    if (times.length) {
      timed++;
      times.forEach((t) => out.push({ t, text: body }));
    } else out.push({ t: null, text: body });
  }
  if (!timed) return null;
  return out.filter((l) => l.t != null).sort((a, b) => a.t - b.t);
}

// ------------------------------------------------------------ 編集画面
export function lyricsEditView(route) {
  const id = route.arg;
  const t = lib.trackById.get(id);
  if (!t) {
    return { title: '歌詞', el: h('div.view', h('div.empty', h('p', '曲が見つかりません'))) };
  }
  let tab = route.params.get('tab') === 'timing' ? 'timing' : 'text';
  let data = lyricsStore.peek(id);
  let lines = [];
  let dirty = false;
  let cursor = 0;

  const head = h('header.view-head.le-head',
    artEl(t.album, 'sm', 'le-art'),
    h('div.vh-main', h('h1.vh-title', t.t), h('div.vh-meta', `${t.artist} — ${t.album?.t || ''}`)),
    h('div.actions',
      h('button.btn', { type: 'button', onclick: () => ctl.playTracks([t]) }, icon('play'), h('span', '再生')),
      h('button.btn', { type: 'button', onclick: () => openKaraoke(t) }, icon('mic'), h('span', 'カラオケ'))));
  const info = h('div.le-info');
  const candHost = h('div.le-cands');
  const tabs = h('div.le-tabs');
  const pane = h('div.le-pane');
  const el = h('div.view.lyrics-edit', head, info, candHost, tabs, pane);

  const render = () => {
    data = lyricsStore.peek(id) || data;
    const rec = data?.lyrics;
    if (!dirty) {
      lines = (rec?.lines || []).map((l) => ({ ...l }));
    }
    renderInfo(rec);
    renderCands(rec);
    renderTabs();
    renderPane();
  };

  const renderInfo = (rec) => {
    const running = lyricsStore.aiRunning(id);
    const aiOk = data?.aiAvailable;
    const ai = (task) => lyricsStore.action(id, 'ai', { task }).then(() => toast(`AI で${TASK_LABELS[task]}ます（順番に処理します）`)).catch((e) => toast(e.message));
    fill(info, 
      h('div.le-chips',
        h('span.badge', STATUS_LABELS[rec?.status] || (data?.queued ? '取得中…' : '未取得')),
        rec?.source ? h('span.badge', SOURCE_LABELS[rec.source] || rec.source) : null,
        rec?.kind && rec.kind !== 'unknown' ? h('span.badge', KIND_LABELS[rec.kind]) : null,
        running ? h('span.badge.accent', `AI: ${TASK_LABELS[running.task]}中 ${Math.round((running.progress || 0) * 100)}%`) : rec?.ai?.state === 'queued' ? h('span.badge', 'AI 順番待ち') : null,
        rec?.ai?.state === 'failed' ? h('span.badge.err', { title: rec.ai.error }, 'AI 失敗') : null),
      sourceCredit(rec),
      h('div.le-row',
        h('span.le-label', '種類'),
        segmented([['vocal', '歌もの'], ['novox', '声のみ'], ['inst', 'インスト']], rec?.kindBy === 'manual' || rec?.kind !== 'unknown' ? rec?.kind : null, (kind) => lyricsStore.save(id, { kind }).catch((e) => toast(e.message)), '曲の種類'),
        h('label.le-lock', { title: '自動取得や AI 解析で上書きしないようにします' },
          h('span.switch', h('input', { type: 'checkbox', checked: !!rec?.locked, onchange: (e) => lyricsStore.save(id, { locked: e.target.checked }).then(() => toast(e.target.checked ? '保護しました' : '保護を外しました')).catch((er) => toast(er.message)) }), h('span')),
          h('span', '保護'))),
      rec?.kindBy === 'artist' ? h('p.dim.small', '設定の「インストとして扱う歌手」に入っている歌手の曲なので、インストとして扱っています。歌が入っている曲なら、種類で「歌もの」を選ぶと歌詞を探します') : null,
      h('div.le-row.wrap',
        h('button.btn.small', { type: 'button', disabled: !!rec?.locked, onclick: () => lyricsStore.action(id, 'refetch').then(() => toast('歌詞を探し直しています')).catch((e) => toast(e.message)) }, icon('refresh', 'ic-sm'), h('span', 'ネットで探し直す')),
        aiOk ? [
          h('button.btn.small', { type: 'button', disabled: !!rec?.locked || !rec?.lines?.length, onclick: () => ai('align') }, icon('sparkle', 'ic-sm'), h('span', 'AI でタイミング合わせ')),
          h('button.btn.small', { type: 'button', onclick: () => ai('detect') }, 'ボーカル判定'),
        ] : h('span.dim.small', 'AI 解析はセットアップされていません（README 参照）')),
    );
  };

  const renderCands = (rec) => {
    fill(candHost);
    if (!rec?.candidates?.length) return;
    candHost.append(h('h2.le-sub', rec.status === 'review' ? '歌詞の候補（確認してください）' : 'ほかの候補'));
    rec.candidates.forEach((c, i) => candHost.append(candidateCard(id, c, i)));
  };

  const renderTabs = () => {
    fill(tabs, segmented([['text', '本文'], ['timing', 'タイミング']], tab, (v) => {
      if (tab === 'text' && v !== 'text' && textArea && textArea.value !== textOf(lines)) {
        toast('本文の変更を先に保存してください');
        return;
      }
      tab = v;
      replaceHash(`#/lyrics/${enc(id)}${v === 'timing' ? '?tab=timing' : ''}`);
      renderTabs();
      renderPane();
    }, '編集の種類'));
  };

  const textOf = (ls) => ls.map((l) => l.text).join('\n');
  let textArea = null;

  const renderPane = () => {
    textArea = null;
    if (tab === 'text') {
      textArea = h('textarea.input.le-text', { spellcheck: false, placeholder: 'ここに歌詞を入力・貼り付けします。\n空行は段落の区切りになります。\nふりがなは「漢字(かんじ)」のように書きます。\nLRC 形式（[00:12.34]歌詞）を貼り付けると時刻も取り込みます。' });
      textArea.value = textOf(lines);
      const preview = h('div.le-preview');
      const updPreview = () => {
        fill(preview, ...textArea.value.split('\n').slice(0, 400).map((l) => (l.trim() ? h('p', rubyNodes(l.replace(/\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/g, ''))) : h('p.gap'))));
      };
      textArea.addEventListener('input', updPreview);
      updPreview();
      const save = async () => {
        const v = textArea.value;
        const lrc = parseLrcText(v);
        try {
          if (lrc) await lyricsStore.save(id, { lines: lrc, source: 'manual', timingEdited: true });
          else await lyricsStore.save(id, { text: v });
          dirty = false;
          toast(lrc ? '時刻つきで保存しました' : '保存しました');
          render();
        } catch (e) {
          toast(e.message);
        }
      };
      fill(pane, 
        h('div.le-text-wrap', textArea, h('div.le-preview-wrap', h('div.le-preview-title', 'プレビュー'), preview)),
        h('div.le-save', h('span.dim.small', '行数を変えずに直した場合、タイミングはそのまま残ります'), h('button.btn.primary', { type: 'button', onclick: save }, '保存')));
      return;
    }
    renderTiming();
  };

  // ---------------- タイミング
  const rowEls = [];
  const nextTextLine = (i, dir = 1) => {
    for (let j = i; j >= 0 && j < lines.length; j += dir) if (lines[j].text.trim()) return j;
    return -1;
  };
  const markDirty = () => {
    dirty = true;
    saveBtn.disabled = false;
    saveBtn.textContent = '保存';
  };
  const saveBtn = h('button.btn.primary', { type: 'button', disabled: true, onclick: async () => {
    try {
      await lyricsStore.save(id, { lines, timingEdited: true });
      dirty = false;
      saveBtn.disabled = true;
      saveBtn.textContent = '保存しました';
      toast('タイミングを保存しました');
    } catch (e) {
      toast(e.message);
    }
  } }, '保存');

  const setCursor = (i) => {
    if (i < 0 || i >= lines.length) return;
    rowEls[cursor]?.classList.remove('cursor');
    cursor = i;
    const r = rowEls[cursor];
    r?.classList.add('cursor');
    r?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  };
  const updateRow = (i) => {
    const r = rowEls[i];
    if (r) r.querySelector('.lt-time').textContent = fmtT(lines[i].t);
  };
  const mark = () => {
    if (!lines.length) return;
    if (!lines[cursor]?.text.trim()) setCursor(Math.max(0, nextTextLine(cursor)));
    // 押してから反応するまでの遅れ（約 0.15 秒）を差し引く
    lines[cursor].t = Math.max(0, Math.round((ctl.position - 0.15) * 100) / 100);
    updateRow(cursor);
    markDirty();
    const n = nextTextLine(cursor + 1);
    if (n >= 0) setCursor(n);
  };
  const shiftAll = (d) => {
    lines.forEach((l, i) => {
      if (l.t != null) {
        l.t = Math.max(0, Math.round((l.t + d) * 100) / 100);
        updateRow(i);
      }
    });
    markDirty();
  };

  const renderTiming = () => {
    rowEls.length = 0;
    if (!lines.some((l) => l.text.trim())) {
      fill(pane, h('div.empty', h('p', '先に「本文」タブで歌詞を入力してください')));
      return;
    }
    const list = h('div.lt-list');
    lines.forEach((l, i) => {
      if (!l.text.trim()) {
        const gap = h('div.lt-gap');
        rowEls.push(gap);
        list.append(gap);
        return;
      }
      const row = h('div.lt-row', { onclick: (e) => {
        if (!e.target.closest('button')) setCursor(i);
      } },
      h('button.lt-time', { type: 'button', title: 'この時刻から再生', onclick: () => {
        setCursor(i);
        if (lines[i].t != null) ctl.seek(lines[i].t);
      } }, fmtT(l.t)),
      h('div.lt-nudge',
        iconButton('chevron-left', '0.1 秒早く', () => {
          if (lines[i].t == null) return;
          lines[i].t = Math.max(0, Math.round((lines[i].t - 0.1) * 100) / 100);
          updateRow(i);
          markDirty();
        }, 'lt-btn'),
        iconButton('chevron-right', '0.1 秒遅く', () => {
          if (lines[i].t == null) return;
          lines[i].t = Math.round((lines[i].t + 0.1) * 100) / 100;
          updateRow(i);
          markDirty();
        }, 'lt-btn'),
        iconButton('x', '時刻を消す', () => {
          lines[i].t = null;
          updateRow(i);
          markDirty();
        }, 'lt-btn')),
      h('div.lt-text', rubyNodes(l.text)));
      rowEls.push(row);
      list.append(row);
    });
    const posEl = h('span.lt-pos');
    const playBtn = iconButton(ctl.state.playing ? 'pause' : 'play', '再生 / 一時停止', () => {
      if (ctl.track?.id !== id) ctl.playTracks([t]);
      else ctl.toggle();
    }, 'lt-play');
    const tick = () => {
      if (!pane.isConnected || tab !== 'timing') return;
      const on = ctl.track?.id === id;
      posEl.textContent = on ? fmtTime(ctl.position) : 'この曲は再生されていません';
      playBtn.querySelector('use').setAttribute('href', `#i-${on && ctl.state.playing ? 'pause' : 'play'}`);
      requestAnimationFrame(tick);
    };
    const bar = h('div.lt-bar',
      playBtn,
      iconButton('prev', '3 秒戻る', () => ctl.seek(Math.max(0, ctl.position - 3)), 'lt-btn'),
      posEl,
      h('button.btn.primary.lt-mark', { type: 'button', onclick: mark }, 'この行の開始', h('kbd', 'Space')),
      h('div.lt-shift', h('span.dim.small', '全体をずらす'),
        h('button.btn.small', { type: 'button', onclick: () => shiftAll(-0.5) }, '−0.5'),
        h('button.btn.small', { type: 'button', onclick: () => shiftAll(-0.1) }, '−0.1'),
        h('button.btn.small', { type: 'button', onclick: () => shiftAll(0.1) }, '+0.1'),
        h('button.btn.small', { type: 'button', onclick: () => shiftAll(0.5) }, '+0.5')),
      saveBtn);
    fill(pane, 
      h('p.dim.small.lt-help', '曲を再生しながら、各行を歌い始めたところで「この行の開始」（Space キー）を押します。↑↓ で行を選べます。時刻を押すとそこから再生します。'),
      bar, list);
    setCursor(Math.max(0, nextTextLine(Math.min(cursor, lines.length - 1))));
    requestAnimationFrame(tick);
  };

  // Space キー: タイミング画面では「この行の開始」にする（再生 / 一時停止より優先）
  const onKey = (e) => {
    if (tab !== 'timing' || !el.isConnected) return;
    const tg = e.target;
    if (tg.tagName === 'INPUT' || tg.tagName === 'TEXTAREA' || document.querySelector('.modal-backdrop')) return;
    if (e.code === 'Space' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      mark();
    } else if (e.key === 'ArrowDown' && !e.ctrlKey) {
      e.preventDefault();
      setCursor(nextTextLine(cursor + 1));
    } else if (e.key === 'ArrowUp' && !e.ctrlKey) {
      e.preventDefault();
      setCursor(nextTextLine(cursor - 1, -1));
    }
  };
  window.addEventListener('keydown', onKey, true);

  const offs = [
    lyricsStore.on('change', (cid) => {
      if (cid === id && !dirty && tab === 'text' && textArea && textArea.value !== textOf(lines)) return; // 入力中は書き換えない
      if (cid === id) render();
    }),
    lyricsStore.on('jobs', () => renderInfo(lyricsStore.peek(id)?.lyrics)),
  ];
  if (!data) {
    info.append(h('div.ly-msg', h('div.spinner.small'), '読み込み中…'));
  }
  lyricsStore.load(id, { force: true }).then(render).catch((e) => toast(e.message));
  if (data) render();

  return {
    title: '歌詞の編集',
    el,
    back: true,
    destroy: () => {
      window.removeEventListener('keydown', onKey, true);
      offs.forEach((f) => f());
    },
  };
}

// ------------------------------------------------------------ まとめて確認・処理
const FILTERS = [
  ['review', '要確認'],
  ['unknown', '判定不明'],
  ['none', '見つからない'],
  ['plain', 'タイミングなし'],
  ['ai', 'AI でタイミング'],
  ['inst', '歌詞なし'],
];

export function lyricsReviewView(route) {
  let filter = FILTERS.some(([k]) => k === route.params.get('f')) ? route.params.get('f') : 'review';
  const countsEl = h('div.lr-counts');
  const batchEl = h('div.lr-batch');
  const filterEl = h('div.lr-filter');
  const listEl = h('div.lr-list');
  const el = h('div.view.lyrics-review',
    h('header.view-head', h('div.vh-main', h('h1.vh-title', '歌詞の確認'), h('div.vh-meta', '取得できなかった曲や、自信のない判定をまとめて確認します'))),
    countsEl, batchEl, filterEl, listEl);
  let items = [];
  let counts = null;
  let jobs = null;
  let aiAvailable = false;

  const renderCounts = () => {
    if (!counts) return;
    const c = counts;
    const cell = (label, n, f) => h(f ? 'button.lr-count' : 'div.lr-count', f ? { type: 'button', onclick: () => setFilter(f) } : {}, h('strong', (n || 0).toLocaleString('ja-JP')), h('span', label));
    fill(countsEl, 
      cell('時刻つき', c.synced), cell('タイミングなし', c.plain, 'plain'), cell('歌詞なし', c.inst, 'inst'),
      cell('見つからない', (c.none || 0) + (c.error || 0), 'none'), cell('要確認', c.review, 'review'), cell('未確認', c.unchecked),
      cell('インスト・BGM など', c.instrumental));
  };

  const renderBatch = () => {
    const b = jobs?.batch;
    const ai = jobs?.ai;
    const aiB = jobs?.aiBatch;
    const host = conn.isHost;
    const running = ai?.running;
    fill(batchEl, 
      h('div.lr-batch-row',
        h('div.lr-batch-text', h('strong', 'ネットで歌詞をまとめて探す'),
          h('div.dim.small', b?.running ? `検索中… ${b.done} / ${b.total} 曲` : '未確認の曲の歌詞を、相手のサイトに負担をかけないよう間隔を空けて探します')),
        b?.running ? h('div.progress', h('i', { style: { width: `${b.total ? (b.done / b.total) * 100 : 0}%` } })) : null,
        host ? h('button.btn.small', { type: 'button', onclick: () => api.post('/api/lyrics/batch', { action: b?.running ? 'stop' : 'start' }).then((j) => { jobs = j; renderBatch(); }).catch((e) => toast(e.message)) }, b?.running ? '停止' : '開始') : null),
      h('div.lr-batch-row',
        h('div.lr-batch-text', h('strong', 'AI でまとめて解析'),
          h('div.dim.small', !aiAvailable ? 'AI 解析はセットアップされていません'
            : running ? `${lib.trackById.get(running.id)?.t || ''}: ${TASK_LABELS[running.task]}中 ${Math.round((running.progress || 0) * 100)}%（残り ${ai.queued} 件）`
              : ai?.queued ? `順番待ち ${ai.queued} 件` : '見つからなかった曲のボーカル判定（歌もの・インストの見分け）と、時刻のない歌詞のタイミング合わせを行います（未確認の曲はネットで探してから）。1 曲に数十秒〜数分かかるので、夜間などにどうぞ')),
        host && aiAvailable ? h('button.btn.small', { type: 'button', onclick: () => api.post('/api/lyrics/batch', { action: aiB?.running || ai?.queued ? 'ai-stop' : 'ai-start' }).then((j) => { jobs = j; renderBatch(); toast(aiB?.running || ai?.queued ? '停止しました' : 'AI 解析を開始しました'); }).catch((e) => toast(e.message)) }, aiB?.running || ai?.queued ? '停止' : '開始') : null),
      !host ? h('div.dim.small.pad', 'まとめて処理の開始・停止はサーバーの PC から行えます') : null,
      host && (b?.running || aiB?.running) ? h('div.dim.small.pad', 'PC の再起動などでサーバーが止まっても、次に起動したときに続きから自動で再開します') : null,
    );
  };

  const setFilter = (f) => {
    filter = f;
    replaceHash(`#/lyrics-review?f=${f}`);
    renderFilter();
    load();
  };
  const renderFilter = () => fill(filterEl, segmented(FILTERS, filter, setFilter, '表示する曲'));

  const decide = async (id, kind, row) => {
    try {
      await lyricsStore.save(id, { kind });
      row.classList.add('done');
      row.querySelector('.lr-done')?.replaceChildren(KIND_LABELS[kind]);
      const next = row.nextElementSibling?.classList.contains('lr-row') ? row.nextElementSibling : row.parentElement.nextElementSibling?.querySelector('.lr-row');
      next?.focus();
    } catch (e) {
      toast(e.message);
    }
  };
  const preview = (t) => {
    ctl.playTracks([t]);
    setTimeout(() => ctl.seek((t.d || 0) * 0.4), 700);
  };

  const renderList = () => {
    fill(listEl);
    if (!items.length) {
      listEl.append(h('div.empty', h('p', '該当する曲はありません')));
      return;
    }
    const groups = new Map();
    for (const it of items) {
      const t = lib.trackById.get(it.id);
      if (!t) continue;
      if (!groups.has(it.folder)) groups.set(it.folder, []);
      groups.get(it.folder).push({ ...it, t });
    }
    if (filter === 'unknown') listEl.append(h('p.dim.small', 'キー操作: 行を選んで V＝歌もの / N＝声のみ / I＝インスト / P＝試聴（曲の 4 割の位置から）'));
    if (filter === 'inst') listEl.append(h('p.dim.small', '歌が入っているのに、ネットで歌詞が見つからなかった曲です。サントラ・BGM・インストなど歌詞の付かない曲はここには出しません。歌のない曲は「インスト」で外せます'));
    for (const [folder, list] of groups) {
      const g = h('section.lr-group', h('h2.lr-folder', icon('folder', 'ic-sm'), folder, h('span.dim', ` ${list.length} 曲`)));
      for (const it of list) {
        const t = it.t;
        const actions = h('div.lr-actions');
        const row = h('div.lr-row', { tabindex: '0' },
          artEl(t.album, 'sm', 'lr-art'),
          h('div.lr-meta', h('div.ellip.lr-title', t.t), h('div.ellip.dim.small', t.artist), it.error ? h('div.small.err.ellip', it.error) : null),
          h('span.lr-done.dim.small'),
          actions);
        if (filter === 'unknown') {
          actions.append(
            iconButton('play', '試聴 (P)', () => preview(t), 'lr-btn'),
            h('button.btn.small', { type: 'button', onclick: () => decide(t.id, 'vocal', row) }, '歌もの'),
            h('button.btn.small', { type: 'button', onclick: () => decide(t.id, 'novox', row) }, '声のみ'),
            h('button.btn.small', { type: 'button', onclick: () => decide(t.id, 'inst', row) }, 'インスト'));
          row.addEventListener('keydown', (e) => {
            const k = e.key.toLowerCase();
            if (k === 'v') decide(t.id, 'vocal', row);
            else if (k === 'n') decide(t.id, 'novox', row);
            else if (k === 'i') decide(t.id, 'inst', row);
            else if (k === 'p') preview(t);
            else return;
            e.preventDefault();
          });
        } else if (filter === 'review') {
          const cands = h('div.lr-cands');
          it.candidates.forEach((c, i) => cands.append(candidateCard(t.id, c, i, { onDone: () => row.classList.add('done') })));
          row.append(cands);
          row.classList.add('has-cands');
        } else {
          if (aiAvailable && (filter === 'none' || filter === 'plain')) {
            actions.append(h('button.btn.small', { type: 'button', onclick: () => lyricsStore.action(t.id, 'ai', { task: filter === 'plain' ? 'align' : 'detect' }).then(() => { row.classList.add('done'); toast('AI 解析を予約しました'); }).catch((e) => toast(e.message)) }, icon('sparkle', 'ic-sm'), h('span', filter === 'plain' ? 'AI で合わせる' : 'AI 解析')));
          }
          if (filter === 'none') actions.append(h('button.btn.small', { type: 'button', onclick: () => lyricsStore.action(t.id, 'refetch').then(() => toast('探し直しています')).catch((e) => toast(e.message)) }, '再検索'));
          if (filter === 'inst') {
            actions.append(
              iconButton('play', '試聴', () => preview(t), 'lr-btn'),
              h('button.btn.small', { type: 'button', onclick: () => decide(t.id, 'inst', row) }, 'インスト'));
          }
        }
        actions.append(h('button.btn.small', { type: 'button', onclick: () => go(`#/lyrics/${enc(t.id)}`) }, icon('edit', 'ic-sm'), h('span', '編集')));
        g.append(row);
      }
      listEl.append(g);
    }
  };

  const load = async () => {
    fill(listEl, h('div.loading', h('div.spinner')));
    try {
      const r = await api.get(`/api/lyrics?filter=${filter}`);
      items = r.items;
      counts = r.counts;
      jobs = r.jobs;
      aiAvailable = !!r.jobs?.ai?.available;
      renderCounts();
      renderBatch();
      renderList();
    } catch (e) {
      fill(listEl, h('div.empty', h('p', e.message)));
    }
  };

  const offs = [
    lyricsStore.on('jobs', (j, c) => {
      jobs = j;
      if (c) counts = c;
      renderBatch();
      renderCounts();
    }),
  ];
  renderFilter();
  load();
  return { title: '歌詞の確認', el, back: true, destroy: () => offs.forEach((f) => f()) };
}
