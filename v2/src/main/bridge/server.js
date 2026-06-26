// Local WebSocket bridge — DAW plugin ↔ Electron main process.

const { WebSocketServer } = require('ws');
const { EventEmitter } = require('events');
const {
  DEFAULT_PORT,
  TRANSPORT_STALE_MS,
  MSG,
  parseJsonMessage,
  normalizeHello,
  normalizeTransport,
  appHello,
} = require('./protocol');

class BridgeServer extends EventEmitter {
  constructor(options = {}) {
    super();
    this.port = options.port || DEFAULT_PORT;
    this.appVersion = options.appVersion || '0.0.1';
    this.transportStaleMs = options.transportStaleMs || TRANSPORT_STALE_MS;
    this.wss = null;
    this.client = null;
    this.standaloneOverride = false;
    this.hello = null;
    this.transport = null;
    this.lastTransportAt = 0;
    this._staleTimer = null;
    this._listening = false;
  }

  start() {
    if (this.wss) return;
    this.wss = new WebSocketServer({ host: '127.0.0.1', port: this.port });
    this.wss.on('connection', (ws) => this._onConnection(ws));
    this.wss.on('listening', () => {
      this._listening = true;
      this._emitState();
    });
    this.wss.on('error', (err) => {
      if (err?.code === 'EADDRINUSE') {
        this.emit('error', new Error(`Bridge port ${this.port} is already in use`));
      } else {
        this.emit('error', err);
      }
    });
    this._staleTimer = setInterval(() => this._checkStale(), 250);
  }

  stop() {
    if (this._staleTimer) {
      clearInterval(this._staleTimer);
      this._staleTimer = null;
    }
    if (this.client) {
      try { this.client.terminate(); } catch { /* ignore */ }
      this.client = null;
    }
    if (this.wss) {
      for (const ws of this.wss.clients) {
        try { ws.terminate(); } catch { /* ignore */ }
      }
      this.wss.close();
      this.wss = null;
    }
    this._listening = false;
    this.hello = null;
    this.transport = null;
    this.lastTransportAt = 0;
    this._emitState();
  }

  setStandaloneOverride(on) {
    this.standaloneOverride = !!on;
    this._emitState();
  }

  getPublicState() {
    const pluginConnected = !!this.client && this.client.readyState === 1;
    const transportFresh = this.lastTransportAt > 0
      && (Date.now() - this.lastTransportAt) < this.transportStaleMs;
    const connected = !this.standaloneOverride && pluginConnected && transportFresh;
    return {
      listening: this._listening,
      port: this.port,
      standaloneOverride: this.standaloneOverride,
      pluginConnected,
      transportFresh,
      connected,
      daw: this.hello?.daw || null,
      plugin: this.hello?.plugin || null,
      pluginVersion: this.hello?.pluginVersion || null,
      bpm: pluginConnected && this.transport?.bpm ? this.transport.bpm : null,
      ppq: pluginConnected && this.transport?.ppq != null ? this.transport.ppq : null,
      timeInSamples: pluginConnected && this.transport?.timeInSamples != null
        ? this.transport.timeInSamples : null,
      playing: pluginConnected ? !!this.transport?.playing : false,
      recording: pluginConnected ? !!this.transport?.recording : false,
      sampleRate: this.transport?.sampleRate || 44100,
      timeSig: this.transport?.timeSig || [4, 4],
      lastTransportAt: this.lastTransportAt || null,
    };
  }

  sendJson(obj) {
    if (!this.client || this.client.readyState !== 1) return false;
    this.client.send(JSON.stringify(obj));
    return true;
  }

  sendBinary(buf) {
    if (!this.client || this.client.readyState !== 1) return false;
    this.client.send(buf);
    return true;
  }

  _onConnection(ws) {
    if (this.client) {
      try { this.client.terminate(); } catch { /* ignore */ }
      this.client = null;
    }
    this.client = ws;
    this.hello = null;
    this.transport = null;
    this.lastTransportAt = 0;
    ws.send(appHello(this.appVersion));

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        this.emit('preview', data);
        return;
      }
      const msg = parseJsonMessage(data.toString());
      if (!msg) return;
      this._handleMessage(msg);
    });

    ws.on('close', () => {
      if (this.client === ws) {
        this.client = null;
        this.hello = null;
        this.transport = null;
        this.lastTransportAt = 0;
        this._emitState();
      }
    });

    this._emitState();
  }

  _handleMessage(msg) {
    switch (msg.type) {
      case MSG.HELLO:
        this.hello = normalizeHello(msg);
        this._emitState();
        break;
      case MSG.TRANSPORT: {
        this.transport = normalizeTransport(msg);
        this.lastTransportAt = this.transport.at;
        this._emitState();
        break;
      }
      case MSG.PING:
        this.sendJson({ type: MSG.PONG, t: Date.now() });
        break;
      default:
        break;
    }
  }

  _checkStale() {
    if (!this.client) return;
    const stale = this.lastTransportAt > 0
      && (Date.now() - this.lastTransportAt) >= this.transportStaleMs;
    if (stale) this._emitState();
  }

  _emitState() {
    this.emit('state', this.getPublicState());
  }
}

let singleton = null;

function getBridgeServer(options) {
  if (!singleton) singleton = new BridgeServer(options);
  return singleton;
}

module.exports = {
  BridgeServer,
  getBridgeServer,
};
