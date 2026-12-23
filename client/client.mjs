import { readFileSync, appendFileSync, statSync, renameSync, mkdirSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import WebSocket from 'ws';

const dir = dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(readFileSync(process.argv[2] || join(dir, 'config.json'), 'utf8'));
const LOG = cfg.logFile || join(dir, 'client.log');
const HOP = new Set(['connection', 'transfer-encoding', 'expect', 'content-length', 'upgrade', 'keep-alive', 'te', 'trailer']);

function log(s) {
  const line = '[' + new Date().toISOString() + '] ' + s + '\n';
  try {
    try { if (statSync(LOG).size > 2 * 1024 * 1024) renameSync(LOG, LOG + '.1'); } catch {}
    appendFileSync(LOG, line);
  } catch {}
}

let ws = null;
let backoff = 1000;
let hbTimer = null;
let lastPong = Date.now();
const activeRequests = new Map(); // requestId -> ClientRequest
const activeSockets = new Map();  // wsId -> WebSocket (local)

function send(obj) {
  if (ws && ws.readyState === 1) { try { ws.send(JSON.stringify(obj)); } catch {} }
}

function cleanupConn() {
  if (hbTimer) { clearInterval(hbTimer); hbTimer = null; }
  for (const [, req] of activeRequests) { try { req.destroy(); } catch {} }
  activeRequests.clear();
  for (const [, sock] of activeSockets) { try { sock.destroy(); } catch {} }
  activeSockets.clear();
}

function schedule() {
  const d = backoff;
  backoff = Math.min(backoff * 2, 15000);
  setTimeout(connect, d);
}

function connect() {
  const url = cfg.url + '?token=' + encodeURIComponent(cfg.token);
  log('connecting ' + cfg.url);
  ws = new WebSocket(url, { perMessageDeflate: false, handshakeTimeout: 15000, maxPayload: 64 * 1024 * 1024 });
  ws.on('open', () => {
    backoff = 1000;
    lastPong = Date.now();
    log('connected');
    hbTimer = setInterval(() => {
      if (!ws || ws.readyState !== 1) return;
      if (Date.now() - lastPong > 45000) { log('heartbeat lost, terminating'); try { ws.terminate(); } catch {} return; }
      try { ws.ping(); } catch {}
    }, 15000);
  });
  ws.on('pong', () => { lastPong = Date.now(); });
  ws.on('message', raw => {
    let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }
    try { handle(msg); } catch (e) { log('message error: ' + (e && e.stack || e)); }
  });
  ws.on('close', code => { log('disconnected code=' + code); cleanupConn(); ws = null; schedule(); });
  ws.on('error', err => { log('error ' + err.message); });
}

function handle(msg) {
  if (msg.type === 'request') return handleRequest(msg);
  if (msg.type === 'request-cancel') {
    const req = activeRequests.get(msg.requestId);
    if (req) { activeRequests.delete(msg.requestId); try { req.destroy(); } catch {} }
    return;
  }
  if (msg.type === 'ws-open') return handleWsOpen(msg);
  if (msg.type === 'ws-frame') {
    const sock = activeSockets.get(msg.wsId);
    if (sock && !sock.destroyed) { try { sock.write(Buffer.from(msg.data || '', 'base64')); } catch {} }
    return;
  }
  if (msg.type === 'ws-close') {
    const sock = activeSockets.get(msg.wsId);
    if (sock) { activeSockets.delete(msg.wsId); try { sock.destroy(); } catch {} }
    return;
  }
}

function handleRequest(msg) {
  const headers = { ...(msg.headers || {}) };
  for (const k of Object.keys(headers)) if (HOP.has(k.toLowerCase())) delete headers[k];
  const body = msg.body ? Buffer.from(msg.body, 'base64') : Buffer.alloc(0);
  if (body.length > 0 || ['POST', 'PUT', 'PATCH', 'DELETE'].includes(msg.method)) headers['content-length'] = String(body.length);
  const req = http.request({ host: '127.0.0.1', port: cfg.localPort, method: msg.method, path: msg.path, headers, agent: false });
  activeRequests.set(msg.requestId, req);
  let started = false;
  const done = () => { activeRequests.delete(msg.requestId); };
  req.on('response', res => {
    started = true;
    send({ type: 'response-start', requestId: msg.requestId, statusCode: res.statusCode, statusMessage: res.statusMessage, headers: res.headers });
    res.on('data', chunk => send({ type: 'response-chunk', requestId: msg.requestId, body: chunk.toString('base64') }));
    res.on('end', () => { done(); send({ type: 'response-end', requestId: msg.requestId }); });
    res.on('error', () => { done(); send({ type: 'response-end', requestId: msg.requestId }); });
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
  const socket = net.connect(cfg.localPort, '127.0.0.1');
  activeSockets.set(msg.wsId, socket);
  let headBuf = Buffer.alloc(0);
  let accepted = false;
  socket.on('connect', () => {
    let req = 'GET ' + msg.path + ' HTTP/1.1\r\n';
    for (const [k, v] of Object.entries(headers)) {
      if (Array.isArray(v)) for (const x of v) req += k + ': ' + x + '\r\n';
      else if (v !== undefined) req += k + ': ' + v + '\r\n';
    }
    req += '\r\n';
    socket.write(req);
  });
  socket.on('data', chunk => {
    if (accepted) { send({ type: 'ws-frame', wsId: msg.wsId, data: chunk.toString('base64') }); return; }
    headBuf = Buffer.concat([headBuf, chunk]);
    const idx = headBuf.indexOf('\r\n\r\n');
    if (idx < 0) { if (headBuf.length > 65536) socket.destroy(); return; }
    const headText = headBuf.subarray(0, idx).toString('latin1');
    const rest = headBuf.subarray(idx + 4);
    const lines = headText.split('\r\n');
    const statusLine = lines.shift() || '';
    const m = /^HTTP\/\d\.\d (\d{3})\s*(.*)$/.exec(statusLine);
    const statusCode = m ? parseInt(m[1], 10) : 502;
    const statusMessage = m ? m[2] : '';
    const replyHeaders = {};
    for (const line of lines) { const i = line.indexOf(':'); if (i > 0) replyHeaders[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
    accepted = true;
    send({ type: 'ws-accept', wsId: msg.wsId, statusCode, statusMessage, replyHeaders });
    if (statusCode === 101) {
      if (rest.length) send({ type: 'ws-frame', wsId: msg.wsId, data: rest.toString('base64') });
    } else {
      socket.end();
    }
  });
  socket.on('close', () => {
    activeSockets.delete(msg.wsId);
    if (!accepted) {
      send({ type: 'ws-accept', wsId: msg.wsId, statusCode: 502, statusMessage: 'Bad Gateway', replyHeaders: { 'Content-Type': 'text/plain', 'Content-Length': '0' } });
    }
    send({ type: 'ws-close', wsId: msg.wsId });
  });
  socket.on('error', err => { log('local ws error: ' + err.message); });
}

log('pi-relay client starting, local port ' + cfg.localPort + ' -> ' + cfg.url);
connect();
process.on('uncaughtException', e => log('uncaughtException ' + (e && e.stack || e)));
process.on('unhandledRejection', e => log('unhandledRejection ' + (e && e.stack || e)));
