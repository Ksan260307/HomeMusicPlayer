// 端末間の接続（WebSocket）と、操作対象（この端末 / 他の端末）を切り替えるコントローラー
import { player } from './player.js';
import { lib } from './library.js';
import { Emitter, detectDevice, uid, toast, throttle } from './util.js';

export const device = detectDevice();

function getDeviceId() {
  let id = sessionStorage.getItem('hmp-device-id');
  if (!id) {
    id = uid();
    sessionStorage.setItem('hmp-device-id', id);
  }
  return id;
}

class Connection extends Emitter {
  constructor() {
    super();
    this.id = getDeviceId();
    this.ws = null;
    this.connected = false;
    this.everConnected = false;
    this.devices = [];
    this.states = new Map(); // deviceId -> { state, at }
    this.queues = new Map(); // deviceId -> { v, ids }
    this.isHost = false;
    this.serverName = '';
    this.retry = 0;
    this.lastCommander = null;
    this.lastCommandAt = 0;
    const params = new URLSearchParams(location.search);
    this.pendingCtl = params.get('ctl');
    if (this.pendingCtl) {
      params.delete('ctl');
      const qs = params.toString();
      history.replaceState(history.state, '', location.pathname + (qs ? `?${qs}` : '') + location.hash);
    }
    this.sendState = throttle(() => this.send({ type: 'state', state: player.getState() }), 250);
    player.on('state', () => this.sendState());
    player.on('queue', () => this.send({ type: 'queue', v: player.queueVersion, ids: player.queue }));
    player.on('autoplayBlocked', () => {
      if (this.lastCommander && this.lastCommander !== this.id && Date.now() - this.lastCommandAt < 5000) {
        this.send({ type: 'notice', to: this.lastCommander, code: 'autoplay' });
      }
    });
    // 再生中は位置情報を定期送信（操作側の進捗バー用）
    setInterval(() => {
      if (!player.audio.paused) this.sendState();
    }, 4000);
  }

  get defaultName() {
    if (this.isHost) return `${this.serverName || 'PC'}（PC）`;
    return device.browser ? `${device.os} · ${device.browser}` : device.os;
  }

  get name() {
    return localStorage.getItem('hmp-device-name') || this.defaultName;
  }

  setName(name) {
    if (name?.trim()) localStorage.setItem('hmp-device-name', name.trim());
    else localStorage.removeItem('hmp-device-name');
    this.send({ type: 'rename', name: this.name });
  }

  connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      ws.send(JSON.stringify({ type: 'hello', deviceId: this.id, name: this.name, kind: device.kind }));
    };
    ws.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      this.handle(msg);
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.connected = false;
      this.emit('connection', false);
      if (ev.code === 4000) {
        // 同じ ID の別タブに置き換えられた → 新しい ID で入り直す
        this.id = uid();
        sessionStorage.setItem('hmp-device-id', this.id);
      }
      const delay = Math.min(8000, 800 * 2 ** this.retry++);
      setTimeout(() => this.connect(), delay);
    };
    ws.onerror = () => {};
  }

  send(obj) {
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(obj));
  }

  deviceById(id) {
    return this.devices.find((d) => d.id === id);
  }

  handle(msg) {
    switch (msg.type) {
      case 'welcome': {
        const first = !this.everConnected;
        this.connected = true;
        this.everConnected = true;
        this.serverName = msg.serverName || '';
        this.devices = msg.devices || [];
        this.isHost = !!this.deviceById(this.id)?.isHost;
        this.states.clear();
        for (const [id, s] of Object.entries(msg.states || {})) this.states.set(id, { state: s, at: performance.now() });
        // 自分の状態とキューを共有
        this.send({ type: 'rename', name: this.name });
        this.send({ type: 'queue', v: player.queueVersion, ids: player.queue });
        this.send({ type: 'state', state: player.getState() });
        for (const d of this.devices) if (d.id !== this.id) this.send({ type: 'getQueue', id: d.id });
        if (this.pendingCtl) {
          const want = this.pendingCtl;
          this.pendingCtl = null;
          if (want !== this.id && this.deviceById(want)) ctl.setTarget(want, { handoff: false, quiet: true });
          else if (want !== this.id) toast('操作するPCが見つかりません。この端末で再生します。');
        }
        this.emit('connection', true);
        this.emit('devices');
        if (msg.scan) this.emit('scan', msg.scan);
        if (!first && lib.loaded && msg.libraryVersion && msg.libraryVersion !== lib.version) lib.reload();
        break;
      }
      case 'devices': {
        const before = new Set(this.devices.map((d) => d.id));
        this.devices = msg.devices || [];
        for (const d of this.devices) if (!before.has(d.id) && d.id !== this.id) this.send({ type: 'getQueue', id: d.id });
        this.emit('devices');
        break;
      }
      case 'state':
        if (msg.state) this.states.set(msg.id, { state: msg.state, at: performance.now() });
        else this.states.delete(msg.id);
        this.emit('remoteState', msg.id);
        break;
      case 'queue':
        if (msg.queue) this.queues.set(msg.id, msg.queue);
        else this.queues.delete(msg.id);
        this.emit('remoteQueue', msg.id);
        break;
      case 'cmd':
        this.lastCommander = msg.from;
        this.lastCommandAt = Date.now();
        player.exec(msg.action, msg.args);
        break;
      case 'notice':
        if (msg.code === 'autoplay') {
          const d = this.deviceById(msg.from);
          toast(`「${d?.name || '相手の端末'}」で自動再生がブロックされました。その端末の画面を一度クリック（タップ）してください。`, { duration: 7000 });
        }
        break;
      case 'cmdError':
        toast('操作先の端末がオフラインです');
        break;
      case 'library':
        lib.reload().then(() => toast('ライブラリを更新しました'));
        break;
      case 'scan':
        this.emit('scan', msg.progress, msg.missingFolders);
        break;
      case 'playlists':
        lib.setPlaylists(msg.playlists);
        break;
      case 'stat':
        lib.setStat(msg.id, msg.s);
        break;
      case 'lyrics':
        this.emit('lyrics', msg.id, msg.summary);
        break;
      case 'lyricsJobs':
        this.emit('lyricsJobs', msg.jobs, msg.counts);
        break;
      case 'spotify':
        this.emit('spotify', msg.state);
        break;
      default:
        break;
    }
  }
}

export const conn = new Connection();

/**
 * 画面の操作はすべてここを通す。
 * 操作対象が「この端末」ならローカルのプレイヤーへ、他の端末ならコマンドを送る。
 */
class Controller extends Emitter {
  constructor() {
    super();
    this.target = sessionStorage.getItem('hmp-target') || conn.id;
    this.handoff = localStorage.getItem('hmp-handoff') !== '0';
    player.on('state', () => this.isLocal && this.emit('state'));
    player.on('time', () => this.isLocal && this.emit('time'));
    player.on('queue', () => this.isLocal && this.emit('queue'));
    conn.on('remoteState', (id) => {
      if (id === this.target && !this.isLocal) this.emit('state');
    });
    conn.on('remoteQueue', (id) => {
      if (id === this.target && !this.isLocal) this.emit('queue');
    });
    conn.on('devices', () => this.emit('state'));
    // リモート再生中は進捗表示を補間して滑らかに動かす
    setInterval(() => {
      if (!this.isLocal && this.state?.playing) this.emit('time');
    }, 500);
  }

  get isLocal() {
    return this.target === conn.id;
  }

  get targetDevice() {
    return conn.deviceById(this.target);
  }

  get targetOnline() {
    return this.isLocal || !!this.targetDevice;
  }

  stateOf(id) {
    if (id === conn.id) return player.getState();
    return conn.states.get(id)?.state || null;
  }

  get state() {
    if (this.isLocal) return player.getState();
    const s = conn.states.get(this.target)?.state;
    return s || { trackId: null, playing: false, position: 0, duration: 0, volume: 1, shuffle: false, repeat: 'off', index: -1, queueLength: 0, volumeSupported: true };
  }

  get queue() {
    if (this.isLocal) return player.queue;
    return conn.queues.get(this.target)?.ids || [];
  }

  get track() {
    return lib.trackById.get(this.state.trackId) || null;
  }

  positionOf(id) {
    if (id === conn.id) return player.audio.currentTime || 0;
    const rec = conn.states.get(id);
    if (!rec?.state) return 0;
    const s = rec.state;
    let pos = s.position || 0;
    if (s.playing && !s.buffering) pos += (performance.now() - rec.at) / 1000;
    return Math.min(pos, s.duration || pos);
  }

  get position() {
    return this.positionOf(this.target);
  }

  send(action, args) {
    if (this.isLocal) return player.exec(action, args);
    if (!this.targetDevice) {
      toast('操作先の端末がオフラインです');
      return undefined;
    }
    conn.send({ type: 'cmd', to: this.target, action, args });
    return undefined;
  }

  // よく使う操作
  toggle() { return this.send('toggle'); }
  play() { return this.send('play'); }
  pause() { return this.send('pause'); }
  next() { return this.send('next'); }
  prev() { return this.send('prev'); }
  seek(t) { return this.send('seek', { t }); }
  setVolume(v) { return this.send('volume', { v }); }
  setMuted(m) { return this.send('mute', { m }); }
  setShuffle(on) { return this.send('shuffle', { on }); }
  cycleRepeat() { return this.send('cycleRepeat'); }
  playTracks(tracks, start = 0, opts = {}) {
    const ids = tracks.map((t) => (typeof t === 'string' ? t : t.id));
    return this.send('playTracks', { ids, start, shuffle: opts.shuffle });
  }
  playNext(tracks) {
    this.send('playNext', { ids: tracks.map((t) => t.id) });
    toast(tracks.length > 1 ? `${tracks.length} 曲を次に再生します` : `「${tracks[0].t}」を次に再生します`);
  }
  addToQueue(tracks) {
    this.send('addToQueue', { ids: tracks.map((t) => t.id) });
    toast(tracks.length > 1 ? `${tracks.length} 曲を再生キューに追加しました` : `「${tracks[0].t}」を再生キューに追加しました`);
  }
  jump(i) { return this.send('jump', { i }); }
  removeFromQueue(i) { return this.send('remove', { i }); }
  moveInQueue(from, to) { return this.send('move', { from, to }); }
  clearUpcoming() { return this.send('clearUpcoming'); }

  setHandoff(on) {
    this.handoff = !!on;
    localStorage.setItem('hmp-handoff', on ? '1' : '0');
  }

  /**
   * 操作対象を切り替える。
   * 引き継ぎ ON で、切り替え前の端末が再生中なら、曲と再生位置ごと新しい端末へ移す。
   */
  setTarget(id, { handoff = this.handoff, quiet = false } = {}) {
    const oldId = this.target;
    if (id === oldId) return;
    const oldState = this.stateOf(oldId);
    if (handoff && oldState?.playing && oldState.trackId) {
      let session;
      if (oldId === conn.id) session = player.session();
      else {
        const q = conn.queues.get(oldId)?.ids;
        session = {
          queue: q?.length ? q : [oldState.trackId],
          index: q?.length ? oldState.index : 0,
          position: this.positionOf(oldId),
          shuffle: oldState.shuffle,
          repeat: oldState.repeat,
        };
      }
      if (id === conn.id) player.loadSession({ ...session, play: true });
      else conn.send({ type: 'cmd', to: id, action: 'load', args: { ...session, play: true } });
      if (oldId === conn.id) player.pause();
      else conn.send({ type: 'cmd', to: oldId, action: 'pause' });
    }
    this.target = id;
    sessionStorage.setItem('hmp-target', id);
    if (id !== conn.id) conn.send({ type: 'getQueue', id });
    this.emit('target');
    this.emit('state');
    this.emit('queue');
    if (!quiet) {
      const name = id === conn.id ? 'この端末' : `「${conn.deviceById(id)?.name || '端末'}」`;
      toast(`${name}で再生・操作します`);
    }
  }
}

export const ctl = new Controller();
