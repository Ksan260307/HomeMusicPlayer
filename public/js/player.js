// この端末で実際に音を鳴らすプレイヤー（キュー・シャッフル・リピート・メディアキー対応）
import { api } from './api.js';
import { lib } from './library.js';
import { Emitter, shuffleArray } from './util.js';

const SESSION_KEY = 'hmp-player-session';

function detectVolumeSupport() {
  const a = document.createElement('audio');
  try {
    a.volume = 0.5;
    return a.volume === 0.5;
  } catch {
    return false;
  }
}

class Player extends Emitter {
  constructor() {
    super();
    this.audio = new Audio();
    this.audio.preload = 'auto';
    this.audio.crossOrigin = null;
    this.queue = [];
    this.original = null; // シャッフル前の並び
    this.index = -1;
    this.shuffle = false;
    this.repeat = 'off'; // off | all | one
    this.volume = Math.min(1, Math.max(0, Number(localStorage.getItem('hmp-volume') ?? 0.8)));
    this.muted = false;
    this.error = null;
    this.buffering = false;
    this.queueVersion = 0;
    this.volumeSupported = detectVolumeSupport();
    this.listened = 0;
    this.lastTime = 0;
    this.counted = false;
    this.errorStreak = 0;
    this.pendingSeek = null;
    this.audio.volume = this.volume;
    this.bind();
    this.setupMediaSession();
    this.restore();
  }

  get current() {
    return lib.trackById.get(this.queue[this.index]) || null;
  }

  // ------------------------------------------------------------ audio events
  bind() {
    const a = this.audio;
    a.addEventListener('timeupdate', () => {
      const t = a.currentTime;
      const dt = t - this.lastTime;
      if (dt > 0 && dt < 2) this.listened += dt;
      this.lastTime = t;
      const dur = a.duration || this.current?.d || 0;
      if (!this.counted && this.current && dur && (this.listened >= dur * 0.5 || this.listened >= 240)) {
        this.counted = true;
        lib.recordPlay(this.current.id);
      }
      this.emit('time');
    });
    for (const ev of ['play', 'pause', 'durationchange', 'volumechange']) a.addEventListener(ev, () => this.changed());
    a.addEventListener('playing', () => {
      this.buffering = false;
      this.error = null;
      this.errorStreak = 0;
      this.changed();
    });
    a.addEventListener('waiting', () => {
      this.buffering = true;
      this.changed();
    });
    a.addEventListener('loadedmetadata', () => {
      if (this.pendingSeek != null) {
        try {
          a.currentTime = this.pendingSeek;
        } catch {
          /* 無視 */
        }
        this.lastTime = a.currentTime;
        this.pendingSeek = null;
      }
      this.updatePositionState();
      this.changed();
    });
    a.addEventListener('ended', () => this.next(true));
    a.addEventListener('error', () => {
      if (!a.src || !this.current) return;
      this.errorStreak++;
      this.emit('trackError', this.current);
      if (this.errorStreak < Math.min(8, this.queue.length)) this.next(true);
      else {
        this.error = 'unplayable';
        this.changed();
      }
    });
    // 定期的に状態を保存
    setInterval(() => {
      if (!a.paused) this.persist();
    }, 5000);
    window.addEventListener('pagehide', () => this.persist());
  }

  changed() {
    this.emit('state', this.getState());
  }

  getState() {
    const a = this.audio;
    return {
      trackId: this.current?.id || null,
      playing: !a.paused && !!this.current,
      position: a.currentTime || 0,
      duration: (Number.isFinite(a.duration) && a.duration) || this.current?.d || 0,
      volume: this.volume,
      muted: this.muted,
      shuffle: this.shuffle,
      repeat: this.repeat,
      index: this.index,
      queueLength: this.queue.length,
      queueVersion: this.queueVersion,
      error: this.error,
      buffering: this.buffering,
      volumeSupported: this.volumeSupported,
    };
  }

  queueChanged() {
    this.queueVersion++;
    this.emit('queue', this.queue, this.queueVersion);
    this.persist();
    this.changed();
  }

  // ------------------------------------------------------------ 読み込み・再生
  load(i, { autoplay = true, position = 0 } = {}) {
    if (i < 0 || i >= this.queue.length) return;
    this.index = i;
    const t = this.current;
    if (!t) return;
    this.listened = 0;
    this.lastTime = position;
    this.counted = false;
    this.error = null;
    this.pendingSeek = position > 0 ? position : null;
    this.audio.src = api.streamUrl(t.id);
    this.updateMediaSession();
    this.emit('track', t);
    this.changed();
    this.persist();
    if (autoplay) this.play();
  }

  async play() {
    if (!this.current) {
      if (this.queue.length) return this.load(this.firstPlayable(0, 1) ?? 0);
      return;
    }
    if (!this.audio.src) return this.load(this.index);
    try {
      await this.audio.play();
      this.error = null;
    } catch (e) {
      if (e?.name === 'NotAllowedError') {
        this.error = 'autoplay';
        this.emit('autoplayBlocked');
        this.changed();
      }
    }
  }

  pause() {
    this.audio.pause();
    this.persist();
  }

  toggle() {
    if (this.audio.paused || !this.current) this.play();
    else this.pause();
  }

  firstPlayable(from, step) {
    for (let i = from; i >= 0 && i < this.queue.length; i += step) {
      if (lib.canPlay(lib.trackById.get(this.queue[i]))) return i;
    }
    return null;
  }

  next(auto = false) {
    if (!this.queue.length) return;
    if (auto && this.repeat === 'one' && this.current) {
      this.audio.currentTime = 0;
      this.listened = 0;
      this.counted = false;
      this.play();
      return;
    }
    let i = this.firstPlayable(this.index + 1, 1);
    if (i == null && this.repeat !== 'off') i = this.firstPlayable(0, 1);
    if (i == null) {
      // キューの最後まで再生した
      this.audio.pause();
      if (auto) {
        try {
          this.audio.currentTime = 0;
        } catch {
          /* 無視 */
        }
      }
      this.changed();
      return;
    }
    // 一時停止中に「次へ」を押した場合は一時停止のまま曲だけ進める
    this.load(i, { autoplay: auto || !this.audio.paused });
  }

  prev() {
    if (this.audio.currentTime > 3 || this.index <= 0) {
      this.seek(0);
      return;
    }
    let i = this.firstPlayable(this.index - 1, -1);
    if (i == null && this.repeat === 'all') i = this.firstPlayable(this.queue.length - 1, -1);
    if (i == null) return this.seek(0);
    this.load(i, { autoplay: !this.audio.paused });
  }

  seek(sec) {
    if (!this.current) return;
    const dur = this.audio.duration || this.current.d || 0;
    const t = Math.max(0, Math.min(sec, dur ? dur - 0.25 : sec));
    if (this.audio.readyState >= 1) {
      this.audio.currentTime = t;
      this.lastTime = t;
    } else this.pendingSeek = t;
    this.updatePositionState();
    this.changed();
  }

  setVolume(v) {
    this.volume = Math.min(1, Math.max(0, Number(v) || 0));
    this.audio.volume = this.volume;
    if (this.volume > 0 && this.muted) this.setMuted(false);
    localStorage.setItem('hmp-volume', String(this.volume));
    this.changed();
  }

  setMuted(m) {
    this.muted = !!m;
    this.audio.muted = this.muted;
    this.changed();
  }

  // ------------------------------------------------------------ キュー操作
  playTracks(ids, start = 0, { shuffle } = {}) {
    ids = (ids || []).filter((id) => lib.trackById.has(id));
    if (!ids.length) return;
    const useShuffle = shuffle ?? this.shuffle;
    this.shuffle = !!useShuffle;
    if (this.shuffle) {
      const startIdx = start >= 0 && start < ids.length ? start : Math.floor(Math.random() * ids.length);
      const first = ids[startIdx];
      const rest = ids.slice();
      rest.splice(startIdx, 1);
      this.original = ids.slice();
      this.queue = [first, ...shuffleArray(rest)];
      this.index = 0;
    } else {
      this.original = null;
      this.queue = ids.slice();
      this.index = Math.max(0, Math.min(start, ids.length - 1));
    }
    this.errorStreak = 0;
    this.queueChanged();
    const i = this.firstPlayable(this.index, 1);
    if (i == null) {
      this.error = 'unplayable';
      this.changed();
      return;
    }
    this.load(i);
  }

  playNext(ids) {
    ids = (ids || []).filter((id) => lib.trackById.has(id));
    if (!ids.length) return;
    if (!this.queue.length || this.index < 0) return this.playTracks(ids, 0, { shuffle: false });
    this.queue.splice(this.index + 1, 0, ...ids);
    if (this.original) {
      const pos = this.original.indexOf(this.queue[this.index]);
      this.original.splice(pos + 1, 0, ...ids);
    }
    this.queueChanged();
  }

  addToQueue(ids) {
    ids = (ids || []).filter((id) => lib.trackById.has(id));
    if (!ids.length) return;
    if (!this.queue.length || this.index < 0) return this.playTracks(ids, 0, { shuffle: false });
    this.queue.push(...ids);
    if (this.original) this.original.push(...ids);
    this.queueChanged();
  }

  jump(i) {
    if (i >= 0 && i < this.queue.length) this.load(i);
  }

  remove(i) {
    if (i < 0 || i >= this.queue.length || i === this.index) return;
    const [id] = this.queue.splice(i, 1);
    if (this.original) {
      const pos = this.original.indexOf(id);
      if (pos >= 0) this.original.splice(pos, 1);
    }
    if (i < this.index) this.index--;
    this.queueChanged();
  }

  move(from, to) {
    if (from === to || from < 0 || to < 0 || from >= this.queue.length || to >= this.queue.length) return;
    const curId = this.queue[this.index];
    const curIdx = this.index;
    const [id] = this.queue.splice(from, 1);
    this.queue.splice(to, 0, id);
    if (from === curIdx) this.index = to;
    else this.index = this.queue.indexOf(curId, Math.max(0, curIdx - 1));
    this.queueChanged();
  }

  clearUpcoming() {
    this.queue = this.queue.slice(0, this.index + 1);
    if (this.original) this.original = this.queue.slice();
    this.queueChanged();
  }

  setShuffle(on) {
    on = !!on;
    if (on === this.shuffle) return;
    this.shuffle = on;
    if (this.queue.length && this.index >= 0) {
      if (on) {
        this.original = this.queue.slice();
        const cur = this.queue[this.index];
        const rest = this.queue.filter((_, i) => i !== this.index);
        this.queue = [cur, ...shuffleArray(rest)];
        this.index = 0;
      } else if (this.original) {
        const cur = this.queue[this.index];
        this.queue = this.original;
        this.original = null;
        this.index = Math.max(0, this.queue.indexOf(cur));
      }
      this.queueChanged();
    } else this.changed();
    this.persist();
  }

  setRepeat(mode) {
    this.repeat = ['off', 'all', 'one'].includes(mode) ? mode : 'off';
    this.persist();
    this.changed();
  }

  cycleRepeat() {
    this.setRepeat(this.repeat === 'off' ? 'all' : this.repeat === 'all' ? 'one' : 'off');
  }

  /** 他の端末から再生を引き継ぐ */
  loadSession({ queue, index, position = 0, shuffle = false, repeat = 'off', play = true }) {
    const ids = (queue || []).filter((id) => lib.trackById.has(id));
    if (!ids.length) return;
    this.queue = ids;
    this.original = null;
    this.shuffle = !!shuffle;
    this.repeat = repeat;
    this.queueChanged();
    this.load(Math.max(0, Math.min(index, ids.length - 1)), { autoplay: play, position });
  }

  session() {
    return {
      queue: this.queue.slice(),
      index: this.index,
      position: this.audio.currentTime || 0,
      shuffle: this.shuffle,
      repeat: this.repeat,
    };
  }

  /** リモート/ローカル共通のコマンド実行 */
  exec(action, a = {}) {
    a = a || {};
    switch (action) {
      case 'play': return this.play();
      case 'pause': return this.pause();
      case 'toggle': return this.toggle();
      case 'next': return this.next();
      case 'prev': return this.prev();
      case 'seek': return this.seek(Number(a.t) || 0);
      case 'volume': return this.setVolume(a.v);
      case 'mute': return this.setMuted(a.m);
      case 'shuffle': return this.setShuffle(a.on);
      case 'repeat': return this.setRepeat(a.mode);
      case 'cycleRepeat': return this.cycleRepeat();
      case 'playTracks': return this.playTracks(a.ids, a.start || 0, { shuffle: a.shuffle });
      case 'playNext': return this.playNext(a.ids);
      case 'addToQueue': return this.addToQueue(a.ids);
      case 'jump': return this.jump(a.i);
      case 'remove': return this.remove(a.i);
      case 'move': return this.move(a.from, a.to);
      case 'clearUpcoming': return this.clearUpcoming();
      case 'load': return this.loadSession(a);
      case 'stop':
        this.pause();
        return undefined;
      default:
        return undefined;
    }
  }

  // ------------------------------------------------------------ 保存と復元
  persist() {
    try {
      localStorage.setItem(
        SESSION_KEY,
        JSON.stringify({ ...this.session(), original: this.original }),
      );
    } catch {
      /* 容量超過などは無視 */
    }
  }

  restore() {
    try {
      const s = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
      if (s) this._restoreData = s;
    } catch {
      /* 無視 */
    }
  }

  /** ライブラリ読み込み後に呼ぶ: 前回のキューを一時停止状態で復元 */
  applyRestore() {
    const s = this._restoreData;
    this._restoreData = null;
    if (!s || !Array.isArray(s.queue)) return;
    const ids = s.queue.filter((id) => lib.trackById.has(id));
    if (!ids.length) return;
    const curId = s.queue[s.index];
    this.queue = ids;
    this.original = Array.isArray(s.original) ? s.original.filter((id) => lib.trackById.has(id)) : null;
    this.shuffle = !!s.shuffle;
    this.repeat = s.repeat || 'off';
    const idx = Math.max(0, ids.indexOf(curId));
    this.queueChanged();
    this.load(idx, { autoplay: false, position: s.position || 0 });
  }

  // ------------------------------------------------------------ メディアキー / ロック画面
  setupMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const set = (a, fn) => {
      try {
        ms.setActionHandler(a, fn);
      } catch {
        /* 未対応のアクション */
      }
    };
    set('play', () => this.play());
    set('pause', () => this.pause());
    set('previoustrack', () => this.prev());
    set('nexttrack', () => this.next());
    set('seekto', (d) => this.seek(d.seekTime));
    set('seekbackward', (d) => this.seek(this.audio.currentTime - (d.seekOffset || 10)));
    set('seekforward', (d) => this.seek(this.audio.currentTime + (d.seekOffset || 10)));
  }

  updateMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const t = this.current;
    if (!t) return;
    const base = location.origin;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: t.t,
        artist: t.artist,
        album: t.album?.t || '',
        artwork: [
          { src: base + api.artUrl(t.al, 'md'), sizes: '480x480', type: 'image/jpeg' },
          { src: base + api.artUrl(t.al, 'lg'), sizes: '900x900', type: 'image/jpeg' },
        ],
      });
    } catch {
      /* 無視 */
    }
  }

  updatePositionState() {
    if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
    const d = this.audio.duration;
    if (!Number.isFinite(d) || d <= 0) return;
    try {
      navigator.mediaSession.setPositionState({ duration: d, playbackRate: this.audio.playbackRate || 1, position: Math.min(this.audio.currentTime, d) });
    } catch {
      /* 無視 */
    }
  }
}

export const player = new Player();
