// pi-relay client: connects to a pi-relay server over WebSocket and forwards its requests to a local HTTP/WebSocket
// service (Pi Roam on 127.0.0.1:8799 by default). Zero dependencies: uses Node's built-in WebSocket (Node >= 22).

import { readFileSync, appendFileSync, statSync, renameSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const dir = dirname(fileURLToPath(import.meta.url));
const cfgPath = process.env.PI_RELAY_CONFIG || process.argv[2] || join(dir, 'config.json');
const HOP = new Set(['connection', 'transfer-encoding', 'expect', 'content-length', 'upgrade', 'keep-alive', 'te', 'trailer']);
const LOG = (() => {
  try {
    const parsed = JSON.parse(readFileSync(cfgPath, 'utf8'));
    return parsed.logFile || join(dir, 'client.log');
  } catch {
    return join(dir, 'client.log');
  }
})();

function errText(e) {
  return e && e.message ? e.message : String(e);
}

function log(s) {
  const line = '[' + new Date().toISOString() + '] ' + s + '\n';
  try {
    try {
      if (statSync(LOG).size > 2 * 1024 * 1024) renameSync(LOG, LOG + '.1');
    } catch {}
    appendFileSync(LOG, line);
  } catch {}
}

// ── config ──────────────────────────────────────────────────────────────────
let cfg;
try {
  cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
} catch (e) {
  log('FATAL: cannot read config ' + cfgPath + ': ' + errText(e));
  process.exit(2);
}
if (typeof cfg.url !== 'string' || !/^wss?:\/\//.test(cfg.url)) {
  log('FATAL: config.url must be a ws:// or wss:// address (got ' + JSON.stringify(cfg.url) + ')');
  process.exit(2);
}
if (typeof cfg.token !== 'string' || cfg.token.length < 16) {
  log('FATAL: config.token is missing or too short (use the TOKEN of the server\'s .env)');
  process.exit(2);
}
const LOCAL_PORT = Number(cfg.localPort ?? 8799);
if (!Number.isInteger(LOCAL_PORT) || LOCAL_PORT < 1 || LOCAL_PORT > 65535) {
  log('FATAL: config.localPort must be a port number (got ' + JSON.stringify(cfg.localPort) + ')');
  process.exit(2);
}
if (typeof globalThis.WebSocket !== 'function') {
  log('FATAL: this Node.js (' + process.version + ') has no built-in WebSocket; use Node.js 22 or newer');
  process.exit(2);
}

// ── connection state ────────────────────────────────────────────────────────
let sock = null;       // current WebSocket (or null)
let epoch = 0;         // bumped on every connect/drop; listeners of an older epoch ignore events
let reconnectTimer = null;
let backoff = 1000;
let hbTimer = null;
let lastPong = 0;
let stopping = false;
const activeRequests = new Map(); // requestId -> ClientRequest
const activeSockets = new Map();  // wsId -> net.Socket (local target)

function send(obj) {
  if (sock && sock.readyState === 1) {
    try {
      sock.send(JSON.stringify(obj));
    } catch {}
  }
}

function cleanupConn() {
  if (hbTimer) {
    clearInterval(hbTimer);
    hbTimer = null;
  }
  for (const [, req] of activeRequests) {
    try { req.destroy(); } catch {}
  }
  activeRequests.clear();
  for (const [, target] of activeSockets) {
    try { target.destroy(); } catch {}
  }
  activeSockets.clear();
}

function schedule() {
  if (stopping || reconnectTimer) return;
  const delay = backoff + Math.floor(Math.random() * 400);
  backoff = Math.min(backoff * 2, 15000);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

/** Drops the current connection (if any) and schedules a fresh one. */
function drop(reason) {
  epoch += 1;
  const ws = sock;
  sock = null;
  cleanupConn();
  if (ws) {
    try { ws.close(); } catch {}
  }
  if (reason) log(reason);
  schedule();
}

function connect() {
  if (stopping) return;
  const id = ++epoch;
  const url = cfg.url + '?token=' + encodeURIComponent(cfg.token);
  log('connecting ' + cfg.url);
  let ws;
  try {
    ws = new WebSocket(url);
  } catch (e) {
    log('connect error: ' + errText(e));
    schedule();
    return;
  }
  sock = ws;
  let opened = false;
  const openTimer = setTimeout(() => {
    if (id !== epoch || opened) return;
    drop('connect timeout after 15000 ms');
  }, 15000);

  ws.addEventListener('open', () => {
    if (id !== epoch) return;
    opened = true;
    clearTimeout(openTimer);
    backoff = 1000;
    lastPong = Date.now();
    log('connected');
    hbTimer = setInterval(() => {
      if (id !== epoch || !sock || sock.readyState !== 1) return;
      if (Date.now() - lastPong > 45000) {
        drop('heartbeat timeout, reconnecting');
        return;
      }
      send({ type: 'ping' });
    }, 15000);
  });

  ws.addEventListener('message', ev => {
    if (id !== epoch) return;
    lastPong = Date.now();
    let msg;
    try {
      const text = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8');
      msg = JSON.parse(text);
    } catch {
      return;
    }
    try {
      handle(msg);
    } catch (e) {
      log('message error: ' + (e && e.stack ? e.stack : errText(e)));
    }
  });

  ws.addEventListener('close', ev => {
    if (id !== epoch) return;
    clearTimeout(openTimer);
    log('disconnected code=' + (ev && ev.code !== undefined ? ev.code : '?'));
    epoch += 1;
    sock = null;
    cleanupConn();
    schedule();
  });

  ws.addEventListener('error', ev => {
    if (id !== epoch) return;
    log('socket error: ' + errText(ev.error || ev));
    if (!opened) {
      // Some runtimes don't follow a failed handshake with a close event; don't wait for one.
      clearTimeout(openTimer);
      drop();
    }
  });
}

function handle(msg) {
  if (msg.type === 'request') return handleRequest(msg);
  if (msg.type === 'request-cancel') {
    const req = activeRequests.get(msg.requestId);
    if (req) {
      activeRequests.delete(msg.requestId);
      try { req.destroy(); } catch {}
    }
    return;
  }
  if (msg.type === 'ws-open') return handleWsOpen(msg);
  if (msg.type === 'ws-frame') {
    const target = activeSockets.get(msg.wsId);
    if (target && !target.destroyed) {
      try { target.write(Buffer.from(msg.data || '', 'base64')); } catch {}
    }
    return;
  }
  if (msg.type === 'ws-close') {
    const target = activeSockets.get(msg.wsId);
    if (target) {
      activeSockets.delete(msg.wsId);
      try { target.destroy(); } catch {}
    }
    return;
  }
}

function handleRequest(msg) {
  const headers = { ...(msg.headers || {}) };
  for (const k of Object.keys(headers)) if (HOP.has(k.toLowerCase())) delete headers[k];
  const body = msg.body ? Buffer.from(msg.body, 'base64') : Buffer.alloc(0);
  if (body.length > 0 || ['POST', 'PUT', 'PATCH', 'DELETE'].includes(msg.method)) headers['content-length'] = String(body.length);
  const req = http.request({ host: '127.0.0.1', port: LOCAL_PORT, method: msg.method, path: msg.path, headers, agent: false });
  activeRequests.set(msg.requestId, req);
  let started = false;
  const done = () => {
    activeRequests.delete(msg.requestId);
  };
  req.on('response', res => {
    started = true;
    send({ type: 'response-start', requestId: msg.requestId, statusCode: res.statusCode, statusMessage: res.statusMessage, headers: res.headers });
    res.on('data', chunk => send({ type: 'response-chunk', requestId: msg.requestId, body: chunk.toString('base64') }));
    res.on('end', () => {
      done();
      send({ type: 'response-end', requestId: msg.requestId });
    });
    res.on('error', () => {
      done();
      send({ type: 'response-end', requestId: msg.requestId });
    });
  });
  req.on('error', err => {
    if (!started) {
      send({ type: 'response-start', requestId: msg.requestId, statusCode: 502, statusMessage: 'Bad Gateway', headers: { 'content-type': 'text/plain; charset=utf-8' } });
      send({ type: 'response-chunk', requestId: msg.requestId, body: Buffer.from('Upstream error: ' + err.message).toString('base64') });
      send({ type: 'response-end', requestId: msg.requestId });
    }
    done();
  });
  req.end(body);
}

function handleWsOpen(msg) {
  const headers = { ...(msg.headers || {}) };
  const target = net.connect(LOCAL_PORT, '127.0.0.1');
  activeSockets.set(msg.wsId, target);
  let headBuf = Buffer.alloc(0);
  let accepted = false;
  target.on('connect', () => {
    let req = 'GET ' + msg.path + ' HTTP/1.1\r\n';
    for (const [k, v] of Object.entries(headers)) {
      if (Array.isArray(v)) for (const x of v) req += k + ': ' + x + '\r\n';
      else if (v !== undefined) req += k + ': ' + v + '\r\n';
    }
    req += '\r\n';
    target.write(req);
  });
  target.on('data', chunk => {
    if (accepted) {
      send({ type: 'ws-frame', wsId: msg.wsId, data: chunk.toString('base64') });
      return;
    }
    headBuf = Buffer.concat([headBuf, chunk]);
    const idx = headBuf.indexOf('\r\n\r\n');
    if (idx < 0) {
      if (headBuf.length > 65536) target.destroy();
      return;
    }
    const headText = headBuf.subarray(0, idx).toString('latin1');
    const rest = headBuf.subarray(idx + 4);
    const lines = headText.split('\r\n');
    const statusLine = lines.shift() || '';
    const m = /^HTTP\/\d\.\d (\d{3})\s*(.*)$/.exec(statusLine);
    const statusCode = m ? parseInt(m[1], 10) : 502;
    const statusMessage = m ? m[2] : '';
    const replyHeaders = {};
    for (const line of lines) {
      const i = line.indexOf(':');
      if (i > 0) replyHeaders[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
    accepted = true;
    send({ type: 'ws-accept', wsId: msg.wsId, statusCode, statusMessage, replyHeaders });
    if (statusCode === 101) {
      if (rest.length) send({ type: 'ws-frame', wsId: msg.wsId, data: rest.toString('base64') });
    } else {
      target.end();
    }
  });
  target.on('close', () => {
    activeSockets.delete(msg.wsId);
    if (!accepted) {
      send({ type: 'ws-accept', wsId: msg.wsId, statusCode: 502, statusMessage: 'Bad Gateway', replyHeaders: { 'Content-Type': 'text/plain', 'Content-Length': '0' } });
    }
    send({ type: 'ws-close', wsId: msg.wsId });
  });
  target.on('error', err => {
    log('local ws error: ' + err.message);
  });
}

log('pi-relay client starting (' + process.version + '), local port ' + LOCAL_PORT + ' -> ' + cfg.url);
connect();

process.on('uncaughtException', e => log('uncaughtException ' + (e && e.stack ? e.stack : errText(e))));
process.on('unhandledRejection', e => log('unhandledRejection ' + (e && e.stack ? e.stack : errText(e))));
function stop(sig) {
  if (stopping) return;
  stopping = true;
  log('stopping (' + sig + ')');
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  const ws = sock;
  epoch += 1;
  sock = null;
  cleanupConn();
  try { if (ws) ws.close(); } catch {}
  setTimeout(() => process.exit(0), 150).unref();
}
process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));
