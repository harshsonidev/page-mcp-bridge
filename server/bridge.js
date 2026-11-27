// Localhost WebSocket link between this MCP server and the Chrome extension.
//
// Several MCP clients (two Claude Code sessions, Cursor, ...) may each launch
// their own copy of this server, but only one process can own the port. The
// first one becomes the "hub": it listens on 127.0.0.1 and the extension
// connects to it. Later copies become "peers": they connect to the hub as
// clients and the hub relays their requests to the extension. If the hub
// exits, peers race to take over the port.
//
// Wire protocol (JSON text frames):
//   client -> hub : { type: 'hello', role: 'extension' | 'peer', app, version }
//   hub -> client : { type: 'hello-ack', app, version }
//   hub -> ext    : { type: 'ping' }                 ext -> hub: { type: 'pong' }
//   any request   : { type: 'request', id, method, params }
//   any response  : { type: 'response', id, result } | { type: 'response', id, error: { message } }

import http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';

export const APP = 'page-mcp-bridge';
export const PROTOCOL_VERSION = 1;

const HANDSHAKE_TIMEOUT_MS = 5_000;
const PING_INTERVAL_MS = 20_000; // keeps the extension's MV3 service worker alive
const RELAY_TIMEOUT_MS = 120_000;
const MAX_PAYLOAD_BYTES = 64 * 1024 * 1024;

export const NO_EXTENSION_MESSAGE =
  'The Page MCP Bridge Chrome extension is not connected. Ask the user to make sure ' +
  'Chrome is open, the extension is installed and enabled, and its popup shows ' +
  '"Connected". The extension retries every few seconds, so a moment after Chrome ' +
  'starts it should connect on its own.';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class Bridge {
  #port;
  #allowedExtensionId;
  #log;

  #mode = 'starting'; // 'starting' | 'hub' | 'peer'
  #closed = false;
  #readyWaiters = [];

  // hub state
  #httpServer = null;
  #wss = null;
  #extension = null; // { ws, version, userAgent, connectedAt, missedPongs }
  #relayed = new Map(); // forwarded id -> { peer, originalId, timer }
  #pingTimer = null;

  // peer state
  #hubSocket = null;

  #pending = new Map(); // id -> { resolve, reject, timer }
  #nextId = 1;
  #lastEstablishError = null;

  constructor({ port, allowedExtensionId = null, log = () => {} }) {
    this.#port = port;
    this.#allowedExtensionId = allowedExtensionId || null;
    this.#log = log;
  }

  get mode() {
    return this.#mode;
  }

  start() {
    this.#establish();
  }

  async close() {
    this.#closed = true;
    clearInterval(this.#pingTimer);
    this.#rejectAllPending(new Error('Bridge is shutting down.'));
    this.#hubSocket?.terminate();
    if (this.#wss) {
      for (const client of this.#wss.clients) client.terminate();
      await new Promise((resolve) => this.#wss.close(() => resolve()));
    }
    if (this.#httpServer) {
      this.#httpServer.closeAllConnections?.();
      await new Promise((resolve) => this.#httpServer.close(() => resolve()));
    }
  }

  /** Send a request to the extension (directly, or through the hub) and await its result. */
  async request(method, params = {}, { timeoutMs = 30_000 } = {}) {
    await this.#waitUntilReady(4_000);

    if (method === 'bridge_status' && this.#mode !== 'peer') return this.#status();

    if (this.#mode === 'hub') {
      if (!this.#extension) throw new Error(NO_EXTENSION_MESSAGE);
      return this.#sendRequest(this.#extension.ws, method, params, timeoutMs);
    }
    if (this.#mode === 'peer' && this.#hubSocket) {
      return this.#sendRequest(this.#hubSocket, method, params, timeoutMs);
    }
    throw new Error(
      `The bridge could not open or join port ${this.#port}` +
        (this.#lastEstablishError ? ` (${this.#lastEstablishError})` : '') +
        '. If another program uses this port, set PAGE_MCP_PORT to a free port ' +
        'here and in the extension popup.',
    );
  }

  // ---------------------------------------------------------------- setup

  async #establish() {
    let delay = 500;
    let lastLogged = null;
    while (!this.#closed) {
      try {
        await this.#listen();
        this.#setMode('hub');
        this.#log(`Listening for the extension on ws://127.0.0.1:${this.#port}`);
        return;
      } catch (err) {
        if (err.code !== 'EADDRINUSE') this.#lastEstablishError = err.message;
      }
      try {
        await this.#joinHub();
        this.#setMode('peer');
        this.#log(`Port ${this.#port} is held by another bridge process; relaying through it.`);
        return;
      } catch (err) {
        this.#lastEstablishError = err.message;
        if (lastLogged !== err.message) {
          this.#log(`Could not join the bridge on port ${this.#port}: ${err.message}. Retrying...`);
          lastLogged = err.message;
        }
      }
      await sleep(delay + Math.random() * 500);
      delay = Math.min(delay * 2, 10_000);
    }
  }

  #setMode(mode) {
    this.#mode = mode;
    if (mode !== 'starting') {
      this.#lastEstablishError = null;
      for (const resolve of this.#readyWaiters.splice(0)) resolve();
    }
  }

  #waitUntilReady(timeoutMs) {
    if (this.#mode !== 'starting') return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      this.#readyWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  // ------------------------------------------------------------------ hub

  #listen() {
    return new Promise((resolve, reject) => {
      // Plain HTTP handler for GET /health. The extension checks it with fetch()
      // before opening a WebSocket: Chrome logs every refused WebSocket to the
      // extension's error list, but a caught fetch() failure is silent.
      const httpServer = http.createServer((req, res) => this.#onHttpRequest(req, res));
      const onError = (err) => {
        httpServer.close();
        reject(err);
      };
      httpServer.once('error', onError);
      httpServer.listen(this.#port, '127.0.0.1', () => {
        httpServer.off('error', onError);
        httpServer.on('error', (err) => this.#log(`HTTP server error: ${err.message}`));
        // Created only once the port is ours: ws re-emits the HTTP server's
        // errors (like EADDRINUSE) and would crash without a listener.
        const wss = new WebSocketServer({
          server: httpServer,
          maxPayload: MAX_PAYLOAD_BYTES,
          verifyClient: (info) => this.#verifyClient(info),
        });
        wss.on('error', (err) => this.#log(`WebSocket server error: ${err.message}`));
        wss.on('connection', (ws, req) => this.#onConnection(ws, req));
        this.#httpServer = httpServer;
        this.#wss = wss;
        this.#pingTimer = setInterval(() => this.#pingExtension(), PING_INTERVAL_MS);
        resolve();
      });
    });
  }

  #onHttpRequest(req, res) {
    const origin = req.headers.origin;
    // Don't let web pages detect the bridge.
    if (origin && !origin.startsWith('chrome-extension://')) {
      res.writeHead(403).end();
      return;
    }
    if (req.method === 'GET' && req.url === '/health') {
      res
        .writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        .end(JSON.stringify({ app: APP, version: PROTOCOL_VERSION }));
      return;
    }
    res.writeHead(404).end();
  }

  // Web pages can open WebSockets to localhost too, so the Origin header is the
  // gatekeeper: only Chrome extensions (and local processes, which send no
  // Origin) may connect.
  #verifyClient({ origin, req }) {
    origin = origin || req.headers.origin;
    if (!origin) return true;
    if (!origin.startsWith('chrome-extension://')) {
      this.#log(`Rejected connection from origin ${origin}`);
      return false;
    }
    if (this.#allowedExtensionId && origin !== `chrome-extension://${this.#allowedExtensionId}`) {
      this.#log(`Rejected extension ${origin} (PAGE_MCP_EXTENSION_ID is set to another id)`);
      return false;
    }
    return true;
  }

  #onConnection(ws, req) {
    const origin = req.headers.origin || null;
    let role = null;

    const handshakeTimer = setTimeout(() => {
      if (!role) ws.close(4001, 'handshake timeout');
    }, HANDSHAKE_TIMEOUT_MS);

    ws.on('error', () => {});
    ws.on('message', (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }

      if (!role) {
        if (msg.type !== 'hello') return ws.close(4002, 'expected hello');
        if (msg.role === 'extension' && origin) role = 'extension';
        else if (msg.role === 'peer' && !origin) role = 'peer';
        else return ws.close(4003, 'role not allowed for this origin');
        clearTimeout(handshakeTimer);
        ws.send(JSON.stringify({ type: 'hello-ack', app: APP, version: PROTOCOL_VERSION }));
        if (role === 'extension') this.#attachExtension(ws, msg);
        return;
      }

      if (role === 'extension') {
        if (msg.type === 'pong' && this.#extension?.ws === ws) this.#extension.missedPongs = 0;
        else if (msg.type === 'response') this.#onResponse(msg);
      } else if (role === 'peer' && msg.type === 'request') {
        this.#relayFromPeer(ws, msg);
      }
    });

    ws.on('close', () => {
      clearTimeout(handshakeTimer);
      if (role === 'extension' && this.#extension?.ws === ws) {
        this.#extension = null;
        this.#log('Extension disconnected.');
        this.#failRequestsTo(ws, new Error('The Chrome extension disconnected before answering.'));
      } else if (role === 'peer') {
        for (const [id, entry] of this.#relayed) {
          if (entry.peer === ws) {
            clearTimeout(entry.timer);
            this.#relayed.delete(id);
          }
        }
      }
    });
  }

  #attachExtension(ws, hello) {
    if (this.#extension) this.#extension.ws.close(4000, 'replaced by a newer connection');
    this.#extension = {
      ws,
      version: hello.version ?? null,
      userAgent: hello.userAgent ?? null,
      connectedAt: new Date().toISOString(),
      missedPongs: 0,
    };
    this.#log(`Extension connected (v${hello.version ?? '?'}).`);
  }

  #pingExtension() {
    const ext = this.#extension;
    if (!ext) return;
    if (ext.missedPongs >= 3) {
      this.#log('Extension stopped answering pings; dropping the connection.');
      ext.ws.terminate();
      return;
    }
    ext.missedPongs += 1;
    ext.ws.send(JSON.stringify({ type: 'ping' }));
  }

  #relayFromPeer(peer, msg) {
    const reply = (body) => {
      if (peer.readyState === WebSocket.OPEN) {
        peer.send(JSON.stringify({ type: 'response', id: msg.id, ...body }));
      }
    };
    if (msg.method === 'bridge_status') return reply({ result: this.#status() });
    if (!this.#extension) return reply({ error: { message: NO_EXTENSION_MESSAGE } });

    const id = this.#nextId++;
    const timer = setTimeout(() => {
      this.#relayed.delete(id);
      reply({ error: { message: 'The extension did not answer in time.' } });
    }, RELAY_TIMEOUT_MS);
    this.#relayed.set(id, { peer, originalId: msg.id, timer, target: this.#extension.ws });
    this.#extension.ws.send(
      JSON.stringify({ type: 'request', id, method: msg.method, params: msg.params ?? {} }),
    );
  }

  #status() {
    const ext = this.#extension;
    return {
      bridge: this.#mode === 'hub' ? 'hub (owns the port)' : this.#mode,
      port: this.#port,
      extensionConnected: Boolean(ext),
      extension: ext
        ? { version: ext.version, browser: ext.userAgent, connectedAt: ext.connectedAt }
        : null,
      ...(ext ? {} : { help: NO_EXTENSION_MESSAGE }),
    };
  }

  // ----------------------------------------------------------------- peer

  #joinHub() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${this.#port}`, { maxPayload: MAX_PAYLOAD_BYTES });
      let acked = false;
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error('the process on that port did not answer like a Page MCP Bridge'));
      }, HANDSHAKE_TIMEOUT_MS);

      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'hello', role: 'peer', app: APP, version: PROTOCOL_VERSION }));
      });
      ws.on('error', (err) => {
        if (!acked) {
          clearTimeout(timer);
          reject(err);
        }
      });
      ws.on('message', (data) => {
        let msg;
        try {
          msg = JSON.parse(data.toString());
        } catch {
          return;
        }
        if (!acked) {
          clearTimeout(timer);
          if (msg.type !== 'hello-ack' || msg.app !== APP) {
            ws.terminate();
            return reject(new Error('the process on that port is not a Page MCP Bridge'));
          }
          acked = true;
          this.#hubSocket = ws;
          ws.on('close', () => this.#onHubLost(ws));
          return resolve();
        }
        if (msg.type === 'response') this.#onResponse(msg);
      });
    });
  }

  #onHubLost(ws) {
    if (this.#hubSocket !== ws) return;
    this.#hubSocket = null;
    this.#failRequestsTo(ws, new Error('The bridge process that owned the port exited. Try again in a moment.'));
    if (this.#closed) return;
    this.#mode = 'starting';
    this.#log('Lost the bridge hub; taking over or rejoining.');
    this.#establish();
  }

  // -------------------------------------------------------------- requests

  #sendRequest(ws, method, params, timeoutMs) {
    return new Promise((resolve, reject) => {
      const id = this.#nextId++;
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`The extension did not answer "${method}" within ${timeoutMs / 1000}s.`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer, target: ws });
      ws.send(JSON.stringify({ type: 'request', id, method, params }));
    });
  }

  #onResponse(msg) {
    const relay = this.#relayed.get(msg.id);
    if (relay) {
      clearTimeout(relay.timer);
      this.#relayed.delete(msg.id);
      if (relay.peer.readyState === WebSocket.OPEN) {
        relay.peer.send(
          JSON.stringify({ type: 'response', id: relay.originalId, result: msg.result, error: msg.error }),
        );
      }
      return;
    }
    const pending = this.#pending.get(msg.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.#pending.delete(msg.id);
    if (msg.error) pending.reject(new Error(msg.error.message || 'Unknown extension error'));
    else pending.resolve(msg.result);
  }

  #failRequestsTo(ws, error) {
    for (const [id, pending] of this.#pending) {
      if (pending.target === ws) {
        clearTimeout(pending.timer);
        this.#pending.delete(id);
        pending.reject(error);
      }
    }
    for (const [id, relay] of this.#relayed) {
      if (relay.target === ws) {
        clearTimeout(relay.timer);
        this.#relayed.delete(id);
        if (relay.peer.readyState === WebSocket.OPEN) {
          relay.peer.send(
            JSON.stringify({ type: 'response', id: relay.originalId, error: { message: error.message } }),
          );
        }
      }
    }
  }

  #rejectAllPending(error) {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
  }
}
