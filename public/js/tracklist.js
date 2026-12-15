// 曲一覧（PC: iTunes 風の表 / スマホ: タップで再生できるリスト）
import { ctl } from './connect.js';
import { lib } from './library.js';
import { h, icon, fmtTime, fmtDate } from './util.js';
import { VirtualList, isMobileLayout, showMenu, artEl, onLongPress } from './ui.js';
import { trackMenu } from './actions.js';

const COLS = {
  num: { label: '#', width: '44px', cls: 'c-num' },
  fav: { label: '', width: '30px', cls: 'c-fav', title: 'お気に入り' },
  title: { label: '名前', width: 'minmax(140px, 3fr)', cls: 'c-title', sort: 'title' },
  time: { label: '時間', width: '64px', cls: 'c-time', sort: 'time' },
  artist: { label: 'アーティスト', width: 'minmax(90px, 2fr)', cls: 'c-artist', sort: 'artist' },
  album: { label: 'アルバム', width: 'minmax(90px, 2fr)', cls: 'c-album', sort: 'album' },
  genre: { label: 'ジャンル', width: 'minmax(70px, 1fr)', cls: 'c-genre', sort: 'genre' },
  year: { label: '年', width: '56px', cls: 'c-year', sort: 'year' },
  plays: { label: '再生回数', width: '76px', cls: 'c-plays', sort: 'plays' },
  added: { label: '追加日', width: '96px', cls: 'c-added', sort: 'added' },
  more: { label: '', width: '36px', cls: 'c-more' },
};
// 幅が足りないときに隠す順番
const DROP_ORDER = ['added', 'year', 'plays', 'genre', 'album', 'artist'];

// ドラッグ中の曲（サイドバーのプレイリストへドロップするため）
export const dragState = { ids: null, playlistId: null, indexes: null };

export class TrackList {
  constructor(opts) {
    this.opts = {
      columns: ['num', 'fav', 'title', 'time', 'artist', 'album', 'genre', 'plays', 'more'],
      numbering: 'index', // index | track | none
      virtual: null,
      sort: null,
      onSort: null,
      playlistId: null,
      reorderable: false,
      mobileArt: true,
      discHeaders: false,
      emptyText: '曲がありません',
      ...opts,
    };
    this.tracks = opts.tracks || [];
    this.selected = new Set();
    this.anchor = -1;
    this.mobile = isMobileLayout();
    this.el = h('div.tracklist', { tabindex: '0', role: 'grid', 'aria-label': '曲の一覧', class: this.mobile ? 'mobile' : 'desktop' });
    this.cleanup = [];
    this.currentId = ctl.state.trackId;
    this.playing = ctl.state.playing;
    this.cols = this.opts.columns.slice();
    this.build();
    this.bindEvents();
    this.cleanup.push(
      ctl.on('state', () => {
        const s = ctl.state;
        if (s.trackId !== this.currentId || s.playing !== this.playing) {
          this.currentId = s.trackId;
          this.playing = s.playing;
          this.updatePlaying();
        }
      }),
      lib.on('stats', (id) => this.updateRowById(id)),
    );
    if (!this.mobile) {
      this.ro = new ResizeObserver(() => this.fitColumns());
      this.ro.observe(this.el);
    }
  }

  get isVirtual() {
    return this.opts.virtual ?? this.tracks.length > 300;
  }

  build() {
    this.el.replaceChildren();
    this.vlist?.destroy();
    this.vlist = null;
    if (!this.tracks.length) {
      this.el.append(h('div.empty', this.opts.emptyText));
      return;
    }
    if (!this.mobile) {
      this.header = this.buildHeader();
      this.el.append(this.header);
      this.applyGrid();
    }
    this.rowHeight = this.mobile ? 60 : 30;
    if (this.isVirtual && this.opts.scroller) {
      this.vlist = new VirtualList({ scroller: this.opts.scroller, rowHeight: this.rowHeight, count: this.tracks.length, render: (i) => this.renderRow(i) });
      this.el.append(this.vlist.el);
      requestAnimationFrame(() => this.vlist?.update());
    } else {
      const body = h('div.tbody', { role: 'rowgroup' });
      let disc = null;
      const multiDisc = this.opts.discHeaders && new Set(this.tracks.map((t) => t.dn || 1)).size > 1;
      this.tracks.forEach((t, i) => {
        if (multiDisc && (t.dn || 1) !== disc) {
          disc = t.dn || 1;
          body.append(h('div.disc-head', `ディスク ${disc}`));
        }
        body.append(this.renderRow(i));
      });
      this.body = body;
      this.el.append(body);
    }
  }

  buildHeader() {
    const head = h('div.thead', { role: 'row' });
    for (const key of this.cols) {
      const c = COLS[key];
      const sortable = this.opts.onSort && c.sort;
      const active = !!c.sort && this.opts.sort?.key === c.sort;
      const cell = h(
        sortable ? 'button.th' : 'div.th',
        { type: sortable ? 'button' : null, class: `${c.cls} ${active ? 'active' : ''}`, role: 'columnheader', title: c.title || null },
        key === 'fav' ? icon('heart', 'ic-sm') : c.label,
        active ? icon(this.opts.sort.dir > 0 ? 'chevron-up' : 'chevron-down', 'ic-sort') : null,
      );
      if (sortable) cell.addEventListener('click', () => this.opts.onSort(c.sort));
      head.append(cell);
    }
    return head;
  }

  applyGrid() {
    this.el.style.setProperty('--cols', this.cols.map((k) => COLS[k].width).join(' '));
  }

  fitColumns() {
    const w = this.el.clientWidth;
    if (!w) return;
    let cols = this.opts.columns.slice();
    // 想定最小幅を計算して、収まらない列を落とす
    const minWidth = (list) => list.reduce((s, k) => s + (parseInt(/\d+/.exec(COLS[k].width)[0], 10) || 60), 0) + 24;
    for (const key of DROP_ORDER) {
      if (minWidth(cols) <= w) break;
      if (key === 'title') continue;
      cols = cols.filter((k) => k !== key);
    }
    if (cols.join() !== this.cols.join()) {
      this.cols = cols;
      if (this.tracks.length) {
        this.header.replaceWith((this.header = this.buildHeader()));
        this.applyGrid();
        this.rerenderRows();
      }
    }
  }

  rerenderRows() {
    if (this.vlist) this.vlist.refresh();
    else if (this.body) {
      this.build();
    }
  }

  setTracks(tracks, opts = {}) {
    Object.assign(this.opts, opts);
    this.tracks = tracks;
    this.selected.clear();
    this.anchor = -1;
    if (this.vlist && this.isVirtual) {
      if (this.header && opts.sort !== undefined) {
        this.header.replaceWith((this.header = this.buildHeader()));
      }
      this.vlist.setCount(tracks.length);
    } else this.build();
  }

  // ------------------------------------------------------------ 行の描画
  renderRow(i) {
    const t = this.tracks[i];
    const row = h('div.trow', { role: 'row', 'aria-rowindex': String(i + 1) });
    row.dataset.i = i;
    row.dataset.id = t.id;
    if (i % 2) row.classList.add('odd');
    if (!lib.canPlay(t)) row.classList.add('unplayable');
    if (this.selected.has(i)) row.classList.add('selected');
    if (t.id === this.currentId) row.classList.add('current');
    if (t.id === this.currentId && this.playing) row.classList.add('playing');
    if (this.mobile) this.fillMobileRow(row, t, i);
    else {
      row.draggable = true;
      for (const key of this.cols) row.append(this.cell(key, t, i));
    }
    return row;
  }

  numberText(t, i) {
    if (this.opts.numbering === 'track') return String(t.tn || i + 1);
    if (this.opts.numbering === 'index') return String(i + 1);
    return '';
  }

  cell(key, t, i) {
    const c = COLS[key];
    const el = h('div.td', { class: c.cls, role: 'gridcell' });
    switch (key) {
      case 'num':
        el.append(h('span.num-text', this.numberText(t, i)), h('span.eq', h('i'), h('i'), h('i')), h('span.num-play', { title: '再生' }, icon('play')));
        break;
      case 'fav': {
        const fav = lib.isFav(t.id);
        el.append(h('button.fav-btn', { type: 'button', class: fav ? 'on' : '', 'aria-label': fav ? 'お気に入りから外す' : 'お気に入りに追加', tabindex: '-1' }, icon(fav ? 'heart-fill' : 'heart')));
        break;
      }
      case 'title':
        el.append(h('span.ellip', t.t));
        el.title = t.t;
        break;
      case 'time':
        el.textContent = t.d ? fmtTime(t.d) : '';
        break;
      case 'artist':
        el.append(h('span.ellip', t.artist));
        break;
      case 'album':
        el.append(h('span.ellip', t.album?.t || ''));
        break;
      case 'genre':
        el.append(h('span.ellip', t.g || ''));
        break;
      case 'year':
        el.textContent = t.y || '';
        break;
      case 'plays':
        el.textContent = lib.playCount(t.id) || '';
        break;
      case 'added':
        el.textContent = fmtDate(t.add);
        break;
      case 'more':
        el.append(h('button.more-btn', { type: 'button', 'aria-label': 'その他の操作', tabindex: '-1' }, icon('more')));
        break;
      default:
        break;
    }
    return el;
  }

  fillMobileRow(row, t, i) {
    const showArt = this.opts.mobileArt;
    const lead = showArt
      ? h('div.m-lead', artEl(t.album, 'sm', 'm-art'), h('span.eq', h('i'), h('i'), h('i')))
      : h('div.m-lead.m-num', h('span.num-text', this.numberText(t, i)), h('span.eq', h('i'), h('i'), h('i')));
    const albumArtist = t.album?.a;
    let sub;
    if (showArt) sub = [t.artist, t.album?.t].filter(Boolean).join(' · ');
    else sub = t.a && t.a !== albumArtist ? t.a : '';
    row.append(
      ...[
        lead,
        h('div.m-text', h('div.m-title', t.t), sub ? h('div.m-sub', sub) : null),
        lib.isFav(t.id) ? h('span.m-fav', icon('heart-fill', 'ic-sm')) : null,
        !showArt && t.d ? h('span.m-time', fmtTime(t.d)) : null,
        h('button.more-btn', { type: 'button', 'aria-label': 'その他の操作' }, icon('more')),
      ].filter(Boolean),
    );
    onLongPress(row, () => this.openMenu(i));
  }

  rowEls() {
    return this.el.querySelectorAll('.trow');
  }

  updatePlaying() {
    for (const row of this.rowEls()) {
      const cur = row.dataset.id === this.currentId;
      row.classList.toggle('current', cur);
      row.classList.toggle('playing', cur && this.playing);
    }
  }

  updateRowById(id) {
    for (const row of this.rowEls()) {
      if (row.dataset.id === id) {
        const i = Number(row.dataset.i);
        const fresh = this.renderRow(i);
        fresh.style.cssText = row.style.cssText;
        fresh.className = row.className;
        row.replaceWith(fresh);
        if (this.vlist) this.vlist.rows.set(i, fresh);
      }
    }
  }

  updateSelection() {
    for (const row of this.rowEls()) row.classList.toggle('selected', this.selected.has(Number(row.dataset.i)));
  }

  // ------------------------------------------------------------ 操作
  play(i) {
    const t = this.tracks[i];
    if (!t) return;
    if (!lib.canPlay(t)) {
      import('./util.js').then(({ toast }) => toast('このブラウザはこの形式の曲を再生できません'));
      return;
    }
    ctl.playTracks(this.tracks, i, {});
  }

  selectedTracks() {
    return [...this.selected].sort((a, b) => a - b).map((i) => this.tracks[i]).filter(Boolean);
  }

  openMenu(i, ev) {
    if (!this.selected.has(i)) {
      this.selected = new Set([i]);
      this.anchor = i;
      this.updateSelection();
    }
    const idx = this.mobile ? [i] : [...this.selected].sort((a, b) => a - b);
    const tracks = idx.map((k) => this.tracks[k]);
    const one = tracks.length === 1 ? tracks[0] : null;
    showMenu(
      trackMenu(tracks, { playlistId: this.opts.playlistId, playlistIndexes: this.opts.playlistId ? idx.map((k) => this.tracks[k]._plIndex ?? k) : null, list: this.tracks }),
      {
        x: ev?.clientX,
        y: ev?.clientY,
        anchor: ev ? null : this.el.querySelector(`.trow[data-i="${i}"] .more-btn`),
        align: 'right',
        title: one ? one.t : `${tracks.length} 曲`,
        subtitle: one ? `${one.artist} · ${one.album?.t || ''}` : '',
        titleArt: one ? artEl(one.album, 'sm', 'sheet-art') : null,
      },
    );
  }

  bindEvents() {
    const el = this.el;
    el.addEventListener('click', (e) => {
      const row = e.target.closest('.trow');
      if (!row) return;
      const i = Number(row.dataset.i);
      if (e.target.closest('.more-btn')) {
        e.stopPropagation();
        if (this.mobile) {
          this.selected = new Set([i]);
        }
        this.openMenu(i, this.mobile ? null : null);
        return;
      }
      if (e.target.closest('.fav-btn')) {
        lib.toggleFav(this.tracks[i].id);
        return;
      }
      if (e.target.closest('.num-play')) {
        this.play(i);
        return;
      }
      if (this.mobile) {
        this.play(i);
        return;
      }
      // 選択（Ctrl/Shift で複数選択）
      if (e.shiftKey && this.anchor >= 0) {
        const [a, b] = [Math.min(this.anchor, i), Math.max(this.anchor, i)];
        if (!(e.ctrlKey || e.metaKey)) this.selected.clear();
        for (let k = a; k <= b; k++) this.selected.add(k);
      } else if (e.ctrlKey || e.metaKey) {
        if (this.selected.has(i)) this.selected.delete(i);
        else this.selected.add(i);
        this.anchor = i;
      } else {
        this.selected = new Set([i]);
        this.anchor = i;
      }
      this.updateSelection();
    });
    el.addEventListener('dblclick', (e) => {
      const row = e.target.closest('.trow');
      if (!row || this.mobile || e.target.closest('.fav-btn, .more-btn')) return;
      this.play(Number(row.dataset.i));
    });
    el.addEventListener('contextmenu', (e) => {
      const row = e.target.closest('.trow');
      if (!row || this.mobile) return;
      e.preventDefault();
      this.openMenu(Number(row.dataset.i), e);
    });
    el.addEventListener('keydown', (e) => {
      if (this.mobile || !this.tracks.length) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const dir = e.key === 'ArrowDown' ? 1 : -1;
        const cur = this.anchor < 0 ? (dir > 0 ? -1 : this.tracks.length) : this.anchor;
        const next = Math.max(0, Math.min(this.tracks.length - 1, cur + dir));
        if (e.shiftKey) this.selected.add(next);
        else this.selected = new Set([next]);
        this.anchor = next;
        this.updateSelection();
        this.scrollIntoView(next);
      } else if (e.key === 'Enter' && this.anchor >= 0) {
        e.preventDefault();
        this.play(this.anchor);
      } else if ((e.key === 'a' || e.key === 'A') && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        this.selected = new Set(this.tracks.map((_, k) => k));
        this.updateSelection();
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && this.opts.playlistId && this.selected.size) {
        e.preventDefault();
        const pl = lib.playlist(this.opts.playlistId);
        const rm = new Set([...this.selected].map((k) => this.tracks[k]._plIndex ?? k));
        lib.setPlaylistTracks(pl.id, pl.trackIds.filter((_, k) => !rm.has(k)));
      }
    });
    // ドラッグ＆ドロップ（プレイリストへの追加・並べ替え）
    el.addEventListener('dragstart', (e) => {
      const row = e.target.closest('.trow');
      if (!row) return;
      const i = Number(row.dataset.i);
      if (!this.selected.has(i)) {
        this.selected = new Set([i]);
        this.anchor = i;
        this.updateSelection();
      }
      const idx = [...this.selected].sort((a, b) => a - b);
      dragState.ids = idx.map((k) => this.tracks[k].id);
      dragState.playlistId = this.opts.playlistId;
      dragState.indexes = idx;
      e.dataTransfer.effectAllowed = 'copyMove';
      e.dataTransfer.setData('application/x-hmp-tracks', JSON.stringify(dragState.ids));
      e.dataTransfer.setData('text/plain', idx.map((k) => this.tracks[k].t).join('\n'));
      const ghost = h('div.drag-ghost', idx.length > 1 ? `${idx.length} 曲` : this.tracks[i].t);
      document.body.append(ghost);
      e.dataTransfer.setDragImage(ghost, 10, 10);
      setTimeout(() => ghost.remove());
    });
    el.addEventListener('dragend', () => {
      dragState.ids = null;
      this.clearDropMarker();
    });
    if (this.opts.reorderable) {
      el.addEventListener('dragover', (e) => {
        if (dragState.playlistId !== this.opts.playlistId) return;
        const row = e.target.closest('.trow');
        if (!row) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        const r = row.getBoundingClientRect();
        const after = e.clientY > r.top + r.height / 2;
        this.clearDropMarker();
        row.classList.add(after ? 'drop-after' : 'drop-before');
      });
      el.addEventListener('dragleave', (e) => {
        if (!el.contains(e.relatedTarget)) this.clearDropMarker();
      });
      el.addEventListener('drop', (e) => {
        if (dragState.playlistId !== this.opts.playlistId || !dragState.indexes) return;
        const row = e.target.closest('.trow');
        if (!row) return;
        e.preventDefault();
        const r = row.getBoundingClientRect();
        const plIdx = (k) => (k >= this.tracks.length ? (this.tracks[this.tracks.length - 1]?._plIndex ?? k - 1) + 1 : this.tracks[k]._plIndex ?? k);
        let to = plIdx(Number(row.dataset.i) + (e.clientY > r.top + r.height / 2 ? 1 : 0));
        this.clearDropMarker();
        const pl = lib.playlist(this.opts.playlistId);
        if (!pl) return;
        const movingIdx = dragState.indexes.map(plIdx);
        const moving = new Set(movingIdx);
        const ids = pl.trackIds;
        const moved = movingIdx.map((k) => ids[k]);
        const rest = ids.filter((_, k) => !moving.has(k));
        to -= movingIdx.filter((k) => k < to).length;
        rest.splice(to, 0, ...moved);
        lib.setPlaylistTracks(pl.id, rest);
      });
    }
  }

  clearDropMarker() {
    for (const r of this.el.querySelectorAll('.drop-before, .drop-after')) r.classList.remove('drop-before', 'drop-after');
  }

  scrollIntoView(i) {
    if (this.vlist) this.vlist.scrollToIndex(i);
    else this.el.querySelector(`.trow[data-i="${i}"]`)?.scrollIntoView({ block: 'nearest' });
  }

  /** 再生中の曲までスクロール */
  revealCurrent() {
    const i = this.tracks.findIndex((t) => t.id === this.currentId);
    if (i >= 0) this.scrollIntoView(i);
  }

  destroy() {
    for (const fn of this.cleanup) fn();
    this.vlist?.destroy();
    this.ro?.disconnect();
  }
}
