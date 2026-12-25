import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { readFileSync, existsSync } from 'node:fs';
import { timingSafeEqual, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { WebSocketServer } from 'ws';

const dir = dirname(fileURLToPath(import.meta.url));
const env = Object.fromEntries(
  readFileSync(join(dir, '.env'), 'utf8').split('\n')
    .filter(l => l.trim() && !l.startsWith('#') && l.includes('='))
    .map(l => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]; })
);

const PORT = parseInt(env.PORT || '80', 10);
const TOKEN = env.TOKEN || '';
const ALLOWED_HOSTS = (env.ALLOWED_HOSTS || '').split(',').map(s => s.trim()).filter(Boolean);
const CONNECT_PATH = '/__pi_relay/connect';
const HEALTH_PATH = '/__pi_relay/healthz';
const RESERVED_PREFIX = '/__pi_relay';
const MAX_BODY = 64 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 120000;
const HEARTBEAT_MS = 15000;
const ACME_DIR = env.ACME_DIR || '/opt/pi-relay/acme';
const TLS_CERT = env.TLS_CERT || '/opt/pi-relay/certs/fullchain.pem';
const TLS_KEY = env.TLS_KEY || '/opt/pi-relay/certs/key.pem';
const REDIRECT_HTTP = env.REDIRECT_HTTP !== '0';
const tlsReady = existsSync(TLS_CERT) && existsSync(TLS_KEY);

if (TOKEN.length < 32) { console.error('[pi-relay] ERROR: TOKEN is not set or too short (set a random secret of 32+ chars in .env)'); process.exit(1); }
if (!ALLOWED_HOSTS.length && env.ALLOW_ANY_HOST !== '1') {
  console.error('[pi-relay] ERROR: ALLOWED_HOSTS is empty; list the host name(s) users open in .env, or set ALLOW_ANY_HOST=1 to accept any Host');
  process.exit(1);
}

const clients = new Map();        // id -> { id, ws, isAlive }
const pending = new Map();        // requestId -> { res, timer, clientId }
const pendingWs = new Map();      // wsId -> { socket, head, clientId, timer }
const browserSockets = new Map(); // wsId -> { socket, clientId }
const HOP_BY_HOP = new Set(['transfer-encoding', 'connection', 'keep-alive', 'te', 'trailer', 'upgrade']);

function tokenOk(given) {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(given), b = Buffer.from(TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}
function hostOk(host) {
  if (!ALLOWED_HOSTS.length) return true;
  return typeof host === 'string' && ALLOWED_HOSTS.includes(host);
}
function getClient() {
  let last = null;
  for (const c of clients.values()) last = c;
  return last;
}
function send(ws, obj) {
  if (ws.readyState === 1) { try { ws.send(JSON.stringify(obj)); } catch {} }
}
function cleanHeaders(h) {
  return Object.fromEntries(Object.entries(h ?? {}).filter(([k]) => !HOP_BY_HOP.has(k.toLowerCase())));
}

function forwardRequest(client, req, res, forwardPath) {
  const chunks = [];
  let size = 0, aborted = false;
  req.on('data', c => {
    size += c.length;
    if (size > MAX_BODY) {
      aborted = true;
      try { res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8' }); res.end('Payload Too Large'); } catch {}
      req.destroy();
      return;
    }
    chunks.push(c);
  });
  req.on('end', () => {
    if (aborted) return;
    const requestId = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
    const timer = setTimeout(() => {
      const p = pending.get(requestId);
      if (!p) return;
      pending.delete(requestId);
      try { res.writeHead(504, { 'content-type': 'text/plain; charset=utf-8' }); res.end('Gateway Timeout'); } catch {}
      send(client.ws, { type: 'request-cancel', requestId });
    }, REQUEST_TIMEOUT_MS);
    pending.set(requestId, { res, timer, clientId: client.id });
    send(client.ws, {
      type: 'request', requestId, method: req.method, path: forwardPath,
      headers: req.headers, body: Buffer.concat(chunks).toString('base64'),
    });
    res.on('close', () => {
      const p = pending.get(requestId);
      if (!p) return;
      pending.delete(requestId);
      clearTimeout(p.timer);
      send(client.ws, { type: 'request-cancel', requestId });
    });
  });
  req.on('error', () => { try { res.destroy(); } catch {} });
}

function serveAcme(req, res) {
  const url = req.url ?? '/';
  if (!url.startsWith('/.well-known/acme-challenge/')) return false;
  const name = url.slice('/.well-known/acme-challenge/'.length).split('?')[0];
  if (!/^[A-Za-z0-9_.-]+$/.test(name)) { res.writeHead(400); res.end(); return true; }
  try {
    const body = readFileSync(join(ACME_DIR, '.well-known', 'acme-challenge', name));
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(body);
  } catch { res.writeHead(404); res.end(); }
  return true;
}

function isLoopback(req) {
  const ip = req.socket.remoteAddress ?? '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

/** The health check (loopback only): whether the relay is up, how many tunnel clients are connected, its uptime. */
function health(req, res) {
  if (!isLoopback(req)) {
    res.writeHead(404);
    res.end();
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: true, clients: clients.size, tls: tlsReady, uptime: process.uptime() | 0 }));
}

function handleRequest(req, res) {
  const url = req.url ?? '/';
  if (url === HEALTH_PATH) {
    health(req, res);
    return;
  }
  if (!hostOk(req.headers.host)) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }
  if (url === RESERVED_PREFIX || url.startsWith(RESERVED_PREFIX + '/') || url.startsWith(RESERVED_PREFIX + '?')) {
    res.writeHead(404); res.end();
    return;
  }
  const client = getClient();
  if (!client) {
    res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Pi relay: no tunnel client connected');
    return;
  }
  forwardRequest(client, req, res, url);
}

const httpServer = createServer((req, res) => {
  if (serveAcme(req, res)) return;
  if ((req.url ?? '/') === HEALTH_PATH) return health(req, res);
  if (tlsReady && REDIRECT_HTTP) {
    const hostname = String(req.headers.host || '').replace(/:\d+$/, '');
    res.writeHead(308, { location: 'https://' + hostname + (req.url ?? '/') });
    res.end();
    return;
  }
  handleRequest(req, res);
});

let httpsServer = null;
if (tlsReady) {
  httpsServer = createHttpsServer({ cert: readFileSync(TLS_CERT), key: readFileSync(TLS_KEY) }, (req, res) => {
    if (serveAcme(req, res)) return;
    handleRequest(req, res);
  });
  httpsServer.on('tlsClientError', () => {});
  httpsServer.on('error', err => console.error('[pi-relay] https error: ' + err.message));
  httpsServer.on('clientError', (_err, socket) => {
    try { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch { socket.destroy(); }
  });
}
httpServer.on('clientError', (_err, socket) => {
  try { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch { socket.destroy(); }
});

const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });

function onUpgrade(req, socket, head) {
  const url = req.url ?? '/';
  let pathname, params;
  try { const u = new URL(url, 'http://x'); pathname = u.pathname; params = u.searchParams; }
  catch { socket.destroy(); return; }

  if (pathname === CONNECT_PATH) {
    if (!tokenOk(params.get('token'))) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
    return;
  }

  if (!hostOk(req.headers.host)) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    socket.destroy();
    return;
  }
  if (pathname === RESERVED_PREFIX || pathname.startsWith(RESERVED_PREFIX + '/')) { socket.destroy(); return; }

  const client = getClient();
  if (!client) {
    socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    socket.destroy();
    return;
  }
  const wsId = 'ws-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  const timer = setTimeout(() => {
    const u = pendingWs.get(wsId);
    if (u) { u.socket.destroy(); pendingWs.delete(wsId); }
  }, 15000);
  pendingWs.set(wsId, { socket, head, clientId: client.id, timer, secKey: req.headers['sec-websocket-key'] || '' });
  send(client.ws, { type: 'ws-open', wsId, path: url, headers: req.headers });
}
httpServer.on('upgrade', onUpgrade);
if (httpsServer) httpsServer.on('upgrade', onUpgrade);

function cleanupClient(id, code) {
  for (const [requestId, p] of pending) {
    if (p.clientId !== id) continue;
    if (p.timer) clearTimeout(p.timer);
    pending.delete(requestId);
    try { if (!p.res.headersSent) p.res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' }); p.res.end(); } catch {}
  }
  for (const [wsId, u] of pendingWs) {
    if (u.clientId !== id) continue;
    clearTimeout(u.timer); u.socket.destroy(); pendingWs.delete(wsId);
  }
  for (const [wsId, b] of browserSockets) {
    if (b.clientId !== id) continue;
    b.socket.destroy(); browserSockets.delete(wsId);
  }
  console.log('[pi-relay] client disconnected id=' + id + ' code=' + code + ' remaining=' + clients.size);
}

function handleClientMessage(client, msg) {
  if (msg.type === 'ping') {
    send(client.ws, { type: 'pong' });
    return;
  }
  if (msg.type === 'response-start') {
    const p = pending.get(msg.requestId); if (!p) return;
    clearTimeout(p.timer); p.timer = null;
    const headers = cleanHeaders(msg.headers);
    const code = msg.statusCode ?? 200;
    try {
      if (msg.statusMessage) p.res.writeHead(code, msg.statusMessage, headers);
      else p.res.writeHead(code, headers);
    } catch { try { p.res.writeHead(code, headers); } catch {} }
    return;
  }
  if (msg.type === 'response') {
    const p = pending.get(msg.requestId); if (!p) return;
    if (p.timer) clearTimeout(p.timer);
    pending.delete(msg.requestId);
    try { p.res.writeHead(msg.statusCode ?? 502, cleanHeaders(msg.headers)); p.res.end(Buffer.from(msg.body || '', 'base64')); } catch {}
    return;
  }
  if (msg.type === 'response-chunk') {
    const p = pending.get(msg.requestId); if (!p) return;
    try { p.res.write(Buffer.from(msg.body || '', 'base64')); } catch {}
    return;
  }
  if (msg.type === 'response-end') {
    const p = pending.get(msg.requestId); if (!p) return;
    if (p.timer) clearTimeout(p.timer);
    pending.delete(msg.requestId);
    try { p.res.end(); } catch {}
    return;
  }
  if (msg.type === 'ws-accept') {
    const u = pendingWs.get(msg.wsId); if (!u) return;
    clearTimeout(u.timer); pendingWs.delete(msg.wsId);
    const { socket, head, secKey } = u;
    const code = msg.statusCode || 101;
    const reason = msg.statusMessage || (code === 101 ? 'Switching Protocols' : '');
    const lines = ['HTTP/1.1 ' + code + ' ' + reason];
    for (const [k, v] of Object.entries(msg.replyHeaders ?? {})) {
      if (k.toLowerCase() === 'sec-websocket-accept' && code === 101) continue;
      if (Array.isArray(v)) for (const x of v) lines.push(k + ': ' + x);
      else lines.push(k + ': ' + v);
    }
    if (code === 101) {
      const accept = createHash('sha1').update(secKey + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      lines.push('Sec-WebSocket-Accept: ' + accept);
    }
    lines.push('', '');
    try { socket.write(lines.join('\r\n')); } catch { socket.destroy(); return; }
    if (code === 101) {
      browserSockets.set(msg.wsId, { socket, clientId: client.id });
      if (head && head.length) send(client.ws, { type: 'ws-frame', wsId: msg.wsId, data: head.toString('base64') });
      socket.on('data', chunk => send(client.ws, { type: 'ws-frame', wsId: msg.wsId, data: chunk.toString('base64') }));
      socket.on('close', () => {
        browserSockets.delete(msg.wsId);
        send(client.ws, { type: 'ws-close', wsId: msg.wsId });
      });
      socket.on('error', () => socket.destroy());
    } else {
      socket.end();
    }
    return;
  }
  if (msg.type === 'ws-frame') {
    const b = browserSockets.get(msg.wsId); if (!b || b.socket.destroyed) return;
    try { b.socket.write(Buffer.from(msg.data || '', 'base64')); } catch {}
    return;
  }
  if (msg.type === 'ws-close') {
    const b = browserSockets.get(msg.wsId);
    if (b) { b.socket.destroy(); browserSockets.delete(msg.wsId); }
    return;
  }
}

wss.on('connection', (ws, req) => {
  const params = new URL(req.url, 'http://x').searchParams;
  if (!tokenOk(params.get('token') ?? '')) { ws.close(4001, 'Unauthorized'); return; }
  const id = Math.random().toString(36).slice(2);
  const client = { id, ws, isAlive: true };
  clients.set(id, client);
  console.log('[pi-relay] client connected id=' + id + ' ip=' + req.socket.remoteAddress + ' total=' + clients.size);
  ws.on('pong', () => { client.isAlive = true; });
  ws.on('message', raw => {
    client.isAlive = true;
    let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }
    try { handleClientMessage(client, msg); } catch (e) { console.error('[pi-relay] message error: ' + e.message); }
  });
  ws.on('close', code => { clients.delete(id); cleanupClient(id, code); });
  ws.on('error', err => console.error('[pi-relay] client error id=' + id + ': ' + err.message));
  ws.on('ping', () => { client.isAlive = true; });
});

setInterval(() => {
  for (const c of clients.values()) {
    if (!c.isAlive) { console.log('[pi-relay] client stale, terminating id=' + c.id); c.ws.terminate(); continue; }
    c.isAlive = false;
    try { c.ws.ping(); } catch {}
  }
}, HEARTBEAT_MS);

httpServer.on('error', err => { console.error('[pi-relay] server error: ' + err.message); process.exit(1); });
httpServer.listen(PORT, '0.0.0.0', () => console.log('[pi-relay] listening on :' + PORT + ' hosts=' + (ALLOWED_HOSTS.join(',') || '(any)') + (tlsReady ? ' (http -> https redirect)' : ' (no tls cert yet, plain relay)')));
if (httpsServer) httpsServer.listen(443, '0.0.0.0', () => console.log('[pi-relay] listening https on :443'));

// A bug in one request must not leave a half-dead process: log it and let systemd restart us.
process.on('uncaughtException', err => { console.error('[pi-relay] uncaughtException: ' + (err && err.stack ? err.stack : err)); process.exit(1); });
process.on('unhandledRejection', err => { console.error('[pi-relay] unhandledRejection: ' + (err && err.stack ? err.stack : err)); process.exit(1); });

let stopping = false;
function shutdown(sig) {
  if (stopping) return;
  stopping = true;
  console.log('[pi-relay] ' + sig + ', shutting down');
  try { httpServer.close(); } catch {}
  try { if (httpsServer) httpsServer.close(); } catch {}
  for (const client of clients.values()) {
    try { client.ws.terminate(); } catch {}
  }
  setTimeout(() => process.exit(0), 100).unref();
}
['SIGTERM', 'SIGINT'].forEach(sig => process.on(sig, () => shutdown(sig)));
