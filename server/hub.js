// WebSocket ハブ: 接続中の端末一覧・再生状態の共有・リモート操作コマンドの中継
import { WebSocketServer } from 'ws';

const clean = (s, max = 64) => String(s ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, max);

class Hub {
  constructor() {
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
    this.clients = new Map(); // deviceId -> { ws, info, state, queue }
    this.heartbeat = setInterval(() => {
      for (const ws of this.wss.clients) {
        if (ws.isAlive === false) {
          ws.terminate();
          continue;
        }
        ws.isAlive = false;
        try {
          ws.ping();
        } catch {
          /* 無視 */
        }
      }
    }, 20000);
    this.heartbeat.unref();
  }

  handleUpgrade(req, socket, head, meta) {
    this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws, meta));
  }

  send(ws, obj) {
    if (ws.readyState === 1) ws.send(JSON.stringify(obj));
  }

  broadcast(obj, exceptId = null) {
    const data = JSON.stringify(obj);
    for (const [id, c] of this.clients) {
      if (id !== exceptId && c.ws.readyState === 1) c.ws.send(data);
    }
  }

  deviceList() {
    const seen = new Map();
    return [...this.clients.values()]
      .sort((a, b) => a.info.connectedAt - b.info.connectedAt)
      .map((c) => {
        const n = (seen.get(c.info.name) || 0) + 1;
        seen.set(c.info.name, n);
        return { ...c.info, name: n > 1 ? `${c.info.name} (${n})` : c.info.name };
      });
  }

  broadcastDevices() {
    this.broadcast({ type: 'devices', devices: this.deviceList() });
  }

  onConnection(ws, meta) {
    let id = null;
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;
      if (msg.type === 'hello') {
        id = clean(msg.deviceId, 40);
        if (!id) return ws.close();
        const prev = this.clients.get(id);
        if (prev && prev.ws !== ws) {
          prev.replaced = true;
          prev.ws.close(4000, 'replaced');
        }
        this.clients.set(id, {
          ws,
          info: {
            id,
            name: clean(msg.name) || '名称未設定の端末',
            kind: ['desktop', 'mobile', 'tablet'].includes(msg.kind) ? msg.kind : 'desktop',
            isHost: !!meta.isHost,
            connectedAt: prev?.info.connectedAt || Date.now(),
          },
          state: prev?.state || null,
          queue: prev?.queue || null,
        });
        const states = {};
        for (const [cid, c] of this.clients) if (c.state) states[cid] = c.state;
        this.send(ws, { type: 'welcome', you: id, devices: this.deviceList(), states, ...meta.welcome() });
        this.broadcastDevices();
        return;
      }
      if (!id) return;
      const me = this.clients.get(id);
      if (!me || me.ws !== ws) return;
      switch (msg.type) {
        case 'state':
          me.state = msg.state && typeof msg.state === 'object' ? msg.state : null;
          this.broadcast({ type: 'state', id, state: me.state }, id);
          break;
        case 'queue':
          me.queue = { v: msg.v, ids: Array.isArray(msg.ids) ? msg.ids.slice(0, 50000) : [] };
          this.broadcast({ type: 'queue', id, queue: me.queue }, id);
          break;
        case 'getQueue': {
          const target = this.clients.get(msg.id);
          this.send(ws, { type: 'queue', id: msg.id, queue: target?.queue || null });
          break;
        }
        case 'cmd': {
          const target = this.clients.get(msg.to);
          if (!target) {
            this.send(ws, { type: 'cmdError', to: msg.to, reason: 'offline' });
            break;
          }
          this.send(target.ws, { type: 'cmd', from: id, action: clean(msg.action, 32), args: msg.args ?? null });
          break;
        }
        case 'notice': {
          // 再生側から操作側への通知（自動再生がブロックされた 等）
          const target = this.clients.get(msg.to);
          if (target) this.send(target.ws, { type: 'notice', from: id, code: clean(msg.code, 32) });
          break;
        }
        case 'rename':
          me.info.name = clean(msg.name) || me.info.name;
          this.broadcastDevices();
          break;
        default:
          break;
      }
    });
    ws.on('close', () => {
      if (!id) return;
      const c = this.clients.get(id);
      if (c && c.ws === ws) {
        this.clients.delete(id);
        this.broadcast({ type: 'state', id, state: null });
        this.broadcastDevices();
      }
    });
    ws.on('error', () => {});
  }

  closeAll() {
    clearInterval(this.heartbeat);
    for (const ws of this.wss.clients) ws.terminate();
  }
}

export const hub = new Hub();
