// 再生コントロール: PC のツールバー（iTunes 風の液晶表示）、スマホのミニプレイヤーとフル画面プレイヤー、
// 再生キュー、出力デバイスの選択
import { ctl, conn } from './connect.js';
import { player } from './player.js';
import { lib } from './library.js';
import { h, icon, iconButton, fmtTime, throttle, toast } from './util.js';
import { artEl, VirtualList, showMenu, isMobileLayout } from './ui.js';
import { trackMenu, deviceIcon, targetLabel } from './actions.js';
import { go, enc, pushHash, canGoBack, canGoForward, onNavChange } from './nav.js';
import { LyricsPanel } from './lyrics.js';

// ------------------------------------------------------------ シークバー
function seekBar(cls = '') {
  const input = h('input.range.seek', { type: 'range', min: '0', max: '1000', value: '0', step: '1', 'aria-label': '再生位置', class: cls });
  let dragging = false;
  input.addEventListener('pointerdown', () => {
    dragging = true;
  });
  input.addEventListener('input', () => {
    dragging = true;
    setFill(input, input.value / 1000);
    input.dispatchEvent(new CustomEvent('preview', { detail: (input.value / 1000) * (ctl.state.duration || 0) }));
  });
  input.addEventListener('change', () => {
    const d = ctl.state.duration || 0;
    ctl.seek((input.value / 1000) * d);
    dragging = false;
  });
  input.addEventListener('pointerup', () => setTimeout(() => {
    dragging = false;
  }, 50));
  input.update = (pos, dur) => {
    if (dragging) return;
    const p = dur > 0 ? Math.min(1, pos / dur) : 0;
    input.value = String(Math.round(p * 1000));
    setFill(input, p);
  };
  return input;
}

function setFill(input, p) {
  input.style.setProperty('--p', `${(p * 100).toFixed(2)}%`);
}

function volumeBar() {
  const input = h('input.range.volume', { type: 'range', min: '0', max: '100', step: '1', 'aria-label': '音量' });
  const send = throttle((v) => ctl.setVolume(v), 120);
  let busy = false;
  input.addEventListener('input', () => {
    busy = true;
    setFill(input, input.value / 100);
    send(input.value / 100);
  });
  input.addEventListener('change', () => {
    busy = false;
  });
  input.update = (v) => {
    if (busy) return;
    input.value = String(Math.round(v * 100));
    setFill(input, v);
  };
  return input;
}

function volIcon(s) {
  if (s.muted || s.volume === 0) return 'volume-x';
  return s.volume < 0.5 ? 'volume-1' : 'volume-2';
}

function setIcon(btn, name) {
  btn.querySelector('use')?.setAttribute('href', `#i-${name}`);
}

// ------------------------------------------------------------ 出力デバイスの選択
export function openDevicePicker(anchor) {
  const items = [];
  const me = { id: conn.id, name: conn.name, kind: conn.deviceById(conn.id)?.kind || 'desktop' };
  const devices = [me, ...conn.devices.filter((d) => d.id !== conn.id)];
  for (const d of devices) {
    const s = ctl.stateOf(d.id);
    const t = s?.trackId ? lib.trackById.get(s.trackId) : null;
    const status = t ? `${s.playing ? '再生中' : '一時停止'}: ${t.t}` : '停止中';
    items.push({
      label: d.id === conn.id ? `この端末（${d.name}）` : d.name,
      icon: deviceIcon(d),
      checked: ctl.target === d.id,
      hint: status,
      action: () => ctl.setTarget(d.id),
    });
  }
  if (!ctl.isLocal && !ctl.targetOnline) {
    items.push({ label: '（オフラインの端末）', icon: 'speaker', checked: true, disabled: true });
  }
  items.push('-');
  items.push({
    label: '切り替え時に再生中の曲を引き継ぐ',
    icon: 'repeat',
    checked: ctl.handoff,
    action: () => {
      ctl.setHandoff(!ctl.handoff);
      toast(ctl.handoff ? '切り替え時に曲を引き継ぎます' : '切り替え時に曲を引き継ぎません');
    },
  });
  items.push({ label: 'スマホで開く（QRコード）…', icon: 'qr', action: () => go('#/connect') });
  showMenu(items, { anchor, align: 'right', title: '再生・操作するデバイス', subtitle: devices.length === 1 ? '他の端末で開くとここに表示されます' : '' });
}

// ------------------------------------------------------------ 再生キュー
export class QueueView {
  constructor({ compact = false } = {}) {
    this.compact = compact;
    this.showHistory = false;
    this.el = h('div.queue', { class: compact ? 'compact' : '' });
    this.head = h('div.queue-head');
    this.scroller = h('div.queue-scroll');
    this.nowEl = h('div.queue-now');
    this.listHost = h('div.queue-list');
    this.scroller.append(this.nowEl, this.listHost);
    this.el.append(this.head, this.scroller);
    this.cleanup = [
      ctl.on('queue', () => this.render()),
      ctl.on('target', () => this.render()),
      ctl.on('state', () => {
        const s = ctl.state;
        if (s.index !== this.lastIndex || s.trackId !== this.lastTrack) this.render();
      }),
    ];
    this.render();
  }

  render() {
    const s = ctl.state;
    this.lastIndex = s.index;
    this.lastTrack = s.trackId;
    const queue = ctl.queue;
    const idx = s.index;
    const cur = lib.trackById.get(s.trackId);
    const histBtn = h('button.chip-btn', { type: 'button', class: this.showHistory ? 'on' : '', onclick: () => { this.showHistory = !this.showHistory; this.render(); } }, icon('clock', 'ic-sm'), '履歴');
    const clearBtn = h('button.chip-btn', { type: 'button', onclick: () => ctl.clearUpcoming(), disabled: queue.length <= idx + 1 }, 'クリア');
    this.head.replaceChildren(h('div.queue-title', this.showHistory ? '再生履歴' : '次に再生'), h('div.queue-tools', histBtn, this.showHistory ? null : clearBtn));
    this.nowEl.replaceChildren();
    if (cur && !this.showHistory) {
      this.nowEl.append(h('div.queue-label', ctl.isLocal ? '再生中' : `${targetLabel()} で再生中`), this.row(cur, idx, true));
    }
    const indexes = [];
    if (this.showHistory) for (let i = idx - 1; i >= 0; i--) indexes.push(i);
    else for (let i = idx + 1; i < queue.length; i++) indexes.push(i);
    this.vlist?.destroy();
    this.vlist = null;
    if (!indexes.length) {
      this.listHost.replaceChildren(h('div.empty.small', this.showHistory ? '履歴はありません' : cur ? 'この後に再生する曲はありません' : '再生キューは空です'));
      return;
    }
    const label = h('div.queue-label', this.showHistory ? '' : `この後 ${indexes.length} 曲`);
    this.vlist = new VirtualList({
      scroller: this.scroller,
      rowHeight: 52,
      count: indexes.length,
      render: (k) => this.row(lib.trackById.get(queue[indexes[k]]), indexes[k], false),
    });
    this.listHost.replaceChildren(label, this.vlist.el);
    requestAnimationFrame(() => this.vlist?.update());
  }

  row(t, i, isCurrent) {
    if (!t) return h('div.qrow', '（不明な曲）');
    const row = h('div.qrow', { class: isCurrent ? 'current' : '', draggable: !isCurrent && !this.showHistory && !isMobileLayout() },
      artEl(t.album, 'sm', 'q-art'),
      h('div.q-text', h('div.q-title', t.t), h('div.q-sub', t.artist)),
      !isCurrent && !this.showHistory ? iconButton('x', 'キューから削除', (e) => { e.stopPropagation(); ctl.removeFromQueue(i); }, 'q-remove') : null,
    );
    row.dataset.i = i;
    row.addEventListener('click', () => {
      if (!isCurrent) ctl.jump(i);
    });
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      showMenu(trackMenu([t]), { x: e.clientX, y: e.clientY, title: t.t });
    });
    row.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('application/x-hmp-queue', String(i));
      e.dataTransfer.effectAllowed = 'move';
    });
    row.addEventListener('dragover', (e) => {
      if (![...e.dataTransfer.types].includes('application/x-hmp-queue')) return;
      e.preventDefault();
      row.classList.add('drop-before');
    });
    row.addEventListener('dragleave', () => row.classList.remove('drop-before'));
    row.addEventListener('drop', (e) => {
      row.classList.remove('drop-before');
      const from = Number(e.dataTransfer.getData('application/x-hmp-queue'));
      if (!Number.isFinite(from)) return;
      e.preventDefault();
      let to = i;
      if (from < to) to -= 1;
      ctl.moveInQueue(from, to);
    });
    return row;
  }

  destroy() {
    this.cleanup.forEach((f) => f());
    this.vlist?.destroy();
  }
}

// ------------------------------------------------------------ PC のツールバー
export function buildToolbar({ onSearch, onToggleQueue, onToggleLyrics, onToggleSidebar }) {
  const prev = iconButton('prev', '前の曲 (Ctrl+←)', () => ctl.prev(), 'tb-btn');
  const play = iconButton('play', '再生 / 一時停止 (Space)', () => ctl.toggle(), 'tb-btn tb-play');
  const next = iconButton('next', '次の曲 (Ctrl+→)', () => ctl.next(), 'tb-btn');
  const muteBtn = iconButton('volume-2', 'ミュート', () => ctl.setMuted(!ctl.state.muted), 'tb-vol-btn');
  const vol = volumeBar();
  const volWrap = h('div.tb-volume', muteBtn, vol);

  const shuffleBtn = iconButton('shuffle', 'シャッフル', () => ctl.setShuffle(!ctl.state.shuffle), 'lcd-btn');
  const repeatBtn = iconButton('repeat', 'リピート', () => ctl.cycleRepeat(), 'lcd-btn');
  const lcdArt = h('div.lcd-art');
  const title = h('div.lcd-title');
  const sub = h('div.lcd-sub');
  const remoteBadge = h('button.lcd-badge', { type: 'button', hidden: true, onclick: (e) => openDevicePicker(e.currentTarget) });
  const elapsed = h('span.lcd-time');
  const remain = h('span.lcd-time.right');
  const seek = seekBar();
  seek.addEventListener('preview', (e) => {
    elapsed.textContent = fmtTime(e.detail);
  });
  const lcd = h('div.lcd',
    shuffleBtn,
    lcdArt,
    h('div.lcd-center', h('div.lcd-lines', title, sub), h('div.lcd-progress', elapsed, seek, remain)),
    repeatBtn,
  );
  const deviceBtn = iconButton('speaker', '再生するデバイス', (e) => openDevicePicker(e.currentTarget), 'tb-btn tb-device');
  const queueBtn = iconButton('list', '次に再生（キュー）', () => onToggleQueue(), 'tb-btn tb-queue');
  const lyricsBtn = iconButton('lyrics', '歌詞', () => onToggleLyrics(), 'tb-btn tb-lyrics');
  const menuBtn = iconButton('menu', 'サイドバー', () => onToggleSidebar(), 'tb-btn tb-menu');
  const searchInput = h('input.input.tb-search-input', { type: 'search', placeholder: '検索', 'aria-label': 'ライブラリを検索 (Ctrl+F)', autocomplete: 'off' });
  searchInput.addEventListener('input', () => onSearch(searchInput.value));
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      searchInput.value = '';
      onSearch('');
      searchInput.blur();
    }
  });
  const qrBtn = iconButton('qr', 'スマホで開く（QRコード）', () => go('#/connect'), 'tb-btn');
  // 画面の戻る / 進む（アプリ風ウィンドウにはブラウザのボタンがないため）
  const backBtn = iconButton('chevron-left', '戻る (Alt+←)', () => history.back(), 'tb-btn tb-nav-btn');
  const fwdBtn = iconButton('chevron-right', '進む (Alt+→)', () => history.forward(), 'tb-btn tb-nav-btn');
  const updateNav = () => {
    backBtn.disabled = !canGoBack();
    fwdBtn.disabled = !canGoForward();
  };
  onNavChange(updateNav);
  updateNav();
  const toolbar = h('header#toolbar',
    h('div.tb-left', menuBtn, h('div.tb-nav', backBtn, fwdBtn), h('div.tb-transport', prev, play, next), volWrap),
    lcd,
    h('div.tb-right', remoteBadge, deviceBtn, lyricsBtn, queueBtn, h('label.tb-search', icon('search', 'search-ic'), searchInput), qrBtn),
  );

  let lastTrackId = 0;
  const update = () => {
    const s = ctl.state;
    const t = ctl.track;
    setIcon(play, s.playing ? 'pause' : 'play');
    play.title = s.playing ? '一時停止 (Space)' : '再生 (Space)';
    play.setAttribute('aria-label', s.playing ? '一時停止' : '再生');
    shuffleBtn.classList.toggle('on', !!s.shuffle);
    repeatBtn.classList.toggle('on', s.repeat !== 'off');
    setIcon(repeatBtn, s.repeat === 'one' ? 'repeat-one' : 'repeat');
    repeatBtn.title = s.repeat === 'one' ? 'リピート: 1曲' : s.repeat === 'all' ? 'リピート: すべて' : 'リピート: オフ';
    shuffleBtn.title = s.shuffle ? 'シャッフル: オン' : 'シャッフル: オフ';
    vol.update(s.muted ? 0 : s.volume ?? 1);
    setIcon(muteBtn, volIcon(s));
    volWrap.hidden = s.volumeSupported === false;
    deviceBtn.classList.toggle('on', !ctl.isLocal);
    remoteBadge.hidden = ctl.isLocal;
    remoteBadge.replaceChildren(icon(deviceIcon(ctl.targetDevice), 'ic-sm'), h('span', ctl.targetOnline ? `${targetLabel()} を操作中` : 'オフラインの端末'));
    lcd.classList.toggle('idle', !t);
    if (t?.id !== lastTrackId) {
      lastTrackId = t?.id;
      lcdArt.replaceChildren(t ? artEl(t.album, 'sm', 'lcd-art-img') : h('div.lcd-logo', icon('music')));
      lcdArt.onclick = t ? () => go(`#/album/${enc(t.al)}`) : null;
      title.textContent = t ? t.t : 'Home Music Player';
      title.title = t ? t.t : '';
      sub.replaceChildren();
      if (t) {
        sub.append(
          h('a', { href: `#/artist/${enc(t.album?.a || t.artist)}` }, t.artist),
          ' — ',
          h('a', { href: `#/album/${enc(t.al)}` }, t.album?.t || ''),
        );
      } else sub.textContent = lib.loaded ? `${lib.tracks.length.toLocaleString('ja-JP')} 曲` : '';
      document.title = t ? `${t.t} - ${t.artist}` : 'Home Music Player';
    }
    updateTime();
  };
  const updateTime = () => {
    const s = ctl.state;
    const pos = ctl.position;
    const dur = s.duration || 0;
    seek.update(pos, dur);
    seek.disabled = !ctl.track;
    elapsed.textContent = ctl.track ? fmtTime(pos) : '';
    remain.textContent = ctl.track ? `-${fmtTime(Math.max(0, dur - pos))}` : '';
  };
  ctl.on('state', update);
  ctl.on('target', update);
  ctl.on('time', updateTime);
  lib.on('change', update);
  update();
  return { el: toolbar, searchInput, queueBtn, lyricsBtn };
}

// ------------------------------------------------------------ スマホ: ミニプレイヤー
export function buildMiniPlayer({ onOpen }) {
  const art = h('div.mini-art');
  const title = h('div.mini-title');
  const sub = h('div.mini-sub');
  const play = iconButton('play', '再生', (e) => { e.stopPropagation(); ctl.toggle(); }, 'mini-btn');
  const next = iconButton('next', '次の曲', (e) => { e.stopPropagation(); ctl.next(); }, 'mini-btn');
  const bar = h('div.mini-progress', h('i'));
  const el = h('div#miniplayer', { role: 'button', tabindex: '0', 'aria-label': '再生画面を開く' }, bar, art, h('div.mini-text', title, sub), play, next);
  el.addEventListener('click', onOpen);
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') onOpen();
  });
  let lastId = 0;
  const update = () => {
    const s = ctl.state;
    const t = ctl.track;
    el.classList.toggle('idle', !t);
    setIcon(play, s.playing ? 'pause' : 'play');
    play.setAttribute('aria-label', s.playing ? '一時停止' : '再生');
    if (t?.id !== lastId) {
      lastId = t?.id;
      art.replaceChildren(t ? artEl(t.album, 'sm') : h('div.lcd-logo', icon('music')));
      title.textContent = t ? t.t : '再生停止中';
    }
    sub.replaceChildren();
    if (!ctl.isLocal) sub.append(h('span.remote-tag', icon(deviceIcon(ctl.targetDevice), 'ic-xs'), ctl.targetOnline ? targetLabel() : 'オフライン'));
    sub.append(t ? t.artist : '曲を選んでください');
    updateTime();
  };
  const updateTime = () => {
    const dur = ctl.state.duration || 0;
    bar.firstChild.style.width = `${dur ? Math.min(100, (ctl.position / dur) * 100) : 0}%`;
  };
  ctl.on('state', update);
  ctl.on('target', update);
  ctl.on('time', updateTime);
  update();
  return el;
}

// ------------------------------------------------------------ スマホ: フル画面プレイヤー
export function buildFullPlayer() {
  const el = h('div#fullplayer', { role: 'dialog', 'aria-label': '再生中', 'aria-hidden': 'true' });
  const closeBtn = iconButton('chevron-down', '閉じる', () => close(), 'fp-close');
  const deviceLabel = h('button.fp-device', { type: 'button', onclick: (e) => openDevicePicker(e.currentTarget) });
  const moreBtn = iconButton('more', 'その他の操作', () => {
    const t = ctl.track;
    if (t) {
      showMenu(trackMenu([t]).map((it) => (it && it.action && /移動/.test(it.label) ? { ...it, action: () => { close(); it.action(); } } : it)), { title: t.t, subtitle: t.artist, titleArt: artEl(t.album, 'sm', 'sheet-art') });
    }
  }, 'fp-more');
  const art = h('div.fp-art');
  const title = h('div.fp-title');
  const artist = h('button.fp-artist', { type: 'button' });
  const favBtn = iconButton('heart', 'お気に入り', () => ctl.track && lib.toggleFav(ctl.track.id), 'fp-fav');
  const seek = seekBar('fp-seek');
  const elapsed = h('span.fp-time');
  const remain = h('span.fp-time.right');
  seek.addEventListener('preview', (e) => {
    elapsed.textContent = fmtTime(e.detail);
  });
  const shuffleBtn = iconButton('shuffle', 'シャッフル', () => ctl.setShuffle(!ctl.state.shuffle), 'fp-small');
  const prev = iconButton('prev', '前の曲', () => ctl.prev(), 'fp-btn');
  const play = iconButton('play', '再生', () => ctl.toggle(), 'fp-btn fp-play');
  const next = iconButton('next', '次の曲', () => ctl.next(), 'fp-btn');
  const repeatBtn = iconButton('repeat', 'リピート', () => ctl.cycleRepeat(), 'fp-small');
  const vol = volumeBar();
  const volRow = h('div.fp-volume', icon('volume-1', 'ic-sm dim'), vol, icon('volume-2', 'ic-sm dim'));
  const queueToggle = h('button.fp-foot-btn', { type: 'button' }, icon('list'), h('span', '次に再生'));
  const lyricsToggle = h('button.fp-foot-btn', { type: 'button' }, icon('lyrics'), h('span', '歌詞'));
  const devicesBtn = h('button.fp-foot-btn', { type: 'button', onclick: (e) => openDevicePicker(e.currentTarget) }, icon('speaker'), h('span', 'デバイス'));
  const main = h('div.fp-main',
    art,
    h('div.fp-panel',
      h('div.fp-meta', h('div.fp-meta-text', title, artist), favBtn),
      h('div.fp-progress', seek, h('div.fp-times', elapsed, remain)),
      h('div.fp-controls', shuffleBtn, prev, play, next, repeatBtn),
      volRow,
    ),
  );
  let queueView = null;
  const queueHost = h('div.fp-queue');
  let lyricsPanel = null;
  const lyricsHost = h('div.fp-lyrics');
  const showPane = (which) => {
    const q = which === 'queue';
    const l = which === 'lyrics';
    el.classList.toggle('show-queue', q);
    el.classList.toggle('show-lyrics', l);
    queueToggle.classList.toggle('on', q);
    lyricsToggle.classList.toggle('on', l);
    if (q && !queueView) {
      queueView = new QueueView({ compact: true });
      queueHost.append(queueView.el);
    }
    if (l && !lyricsPanel) {
      lyricsPanel = new LyricsPanel({ compact: true });
      lyricsHost.append(lyricsPanel.el);
    }
    lyricsPanel?.setVisible(l);
  };
  queueToggle.addEventListener('click', () => showPane(el.classList.contains('show-queue') ? null : 'queue'));
  lyricsToggle.addEventListener('click', () => showPane(el.classList.contains('show-lyrics') ? null : 'lyrics'));
  el.append(
    h('div.fp-bg'),
    h('div.fp-head', closeBtn, deviceLabel, moreBtn),
    h('div.fp-body', main, queueHost, lyricsHost),
    h('div.fp-foot', lyricsToggle, devicesBtn, queueToggle),
  );

  // 下方向へのスワイプで閉じる
  let startY = null;
  let dy = 0;
  el.addEventListener('touchstart', (e) => {
    if (e.target.closest('input, .fp-queue, .fp-lyrics')) return;
    startY = e.touches[0].clientY;
    dy = 0;
  }, { passive: true });
  el.addEventListener('touchmove', (e) => {
    if (startY == null) return;
    dy = Math.max(0, e.touches[0].clientY - startY);
    el.style.transform = `translateY(${dy}px)`;
  }, { passive: true });
  el.addEventListener('touchend', () => {
    if (startY == null) return;
    el.style.transform = '';
    if (dy > 120) close();
    startY = null;
  });

  let lastId = 0;
  const update = () => {
    const s = ctl.state;
    const t = ctl.track;
    setIcon(play, s.playing ? 'pause' : 'play');
    play.setAttribute('aria-label', s.playing ? '一時停止' : '再生');
    el.classList.toggle('playing', !!s.playing);
    shuffleBtn.classList.toggle('on', !!s.shuffle);
    repeatBtn.classList.toggle('on', s.repeat !== 'off');
    setIcon(repeatBtn, s.repeat === 'one' ? 'repeat-one' : 'repeat');
    vol.update(s.muted ? 0 : s.volume ?? 1);
    volRow.hidden = s.volumeSupported === false;
    deviceLabel.replaceChildren(icon(ctl.isLocal ? 'speaker' : deviceIcon(ctl.targetDevice), 'ic-sm'), h('span.ellip', ctl.isLocal ? 'この端末で再生' : ctl.targetOnline ? `${targetLabel()} で再生` : 'オフラインの端末'));
    deviceLabel.classList.toggle('remote', !ctl.isLocal);
    const fav = t && lib.isFav(t.id);
    setIcon(favBtn, fav ? 'heart-fill' : 'heart');
    favBtn.classList.toggle('on', !!fav);
    if (t?.id !== lastId) {
      lastId = t?.id;
      art.replaceChildren(t ? artEl(t.album, 'lg', 'fp-art-img') : h('div.art.fp-art-img', icon('music', 'art-ph')));
      el.querySelector('.fp-bg').style.backgroundImage = t ? `url("/api/art/${t.al}?s=sm")` : '';
      title.textContent = t ? t.t : '再生停止中';
      artist.textContent = t ? `${t.artist} — ${t.album?.t || ''}` : '';
      artist.onclick = t ? () => { close(); go(`#/album/${enc(t.al)}`); } : null;
    }
    updateTime();
  };
  const updateTime = () => {
    const pos = ctl.position;
    const dur = ctl.state.duration || 0;
    seek.update(pos, dur);
    elapsed.textContent = fmtTime(pos);
    remain.textContent = `-${fmtTime(Math.max(0, dur - pos))}`;
  };
  ctl.on('state', update);
  ctl.on('target', update);
  ctl.on('time', updateTime);
  lib.on('stats', update);

  const open = () => {
    el.classList.add('open');
    el.setAttribute('aria-hidden', 'false');
    update();
    if (location.hash !== '#/nowplaying') pushHash('#/nowplaying');
  };
  const close = (fromPop = false) => {
    if (!el.classList.contains('open')) return;
    el.classList.remove('open', 'show-queue', 'show-lyrics');
    queueToggle.classList.remove('on');
    lyricsToggle.classList.remove('on');
    lyricsPanel?.setVisible(false);
    el.setAttribute('aria-hidden', 'true');
    if (!fromPop && location.hash === '#/nowplaying') history.back();
  };
  update();
  return { el, open, close, isOpen: () => el.classList.contains('open') };
}

// ------------------------------------------------------------ 自動再生ブロック時のオーバーレイ
export function buildAutoplayOverlay() {
  const el = h('div#autoplay-overlay', { hidden: true },
    h('button.autoplay-btn', { type: 'button' }, icon('play'), h('span', 'クリック（タップ）して再生を開始'),
      h('small', '他の端末から再生が指示されましたが、ブラウザの設定で自動再生が止められました')));
  el.addEventListener('click', () => {
    el.hidden = true;
    player.play();
  });
  player.on('autoplayBlocked', () => {
    el.hidden = false;
  });
  player.on('state', (s) => {
    if (s.playing) el.hidden = true;
  });
  return el;
}

export { isMobileLayout };
