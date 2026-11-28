// MCP tap: a stdio proxy between the evaluator session (client) and the browser MCP server.
// Both directions run on allowlists (methods, tools). It caps every message, strips what the model must not see,
// and writes one call-log line per tools/call BEFORE the response is forwarded. Only JSON.parse, capped buffers, no eval, no network.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn as nodeSpawn } from 'node:child_process';

export const TAP_TOOLS = Object.freeze(['browser_navigate', 'browser_navigate_back', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_fill_form',
  'browser_select_option', 'browser_press_key', 'browser_hover', 'browser_wait_for', 'browser_handle_dialog', 'browser_take_screenshot',
  'browser_console_messages', 'browser_network_requests', 'browser_close']);
// Calls that change the page or its storage.
export const STATE_TOOLS = Object.freeze(['browser_navigate', 'browser_navigate_back', 'browser_click', 'browser_type', 'browser_fill_form',
  'browser_select_option', 'browser_press_key', 'browser_handle_dialog', 'browser_close']);
// Calls that only look.
export const OBSERVE_TOOLS = Object.freeze(['browser_snapshot', 'browser_take_screenshot', 'browser_console_messages', 'browser_network_requests', 'browser_hover', 'browser_wait_for']);
export const EVIDENCE_NAME = /^(expect|step)-[1-9]\d?\.png$/;
export const CLIENT_METHODS = Object.freeze(['initialize', 'notifications/initialized', 'ping', 'tools/list', 'tools/call', 'notifications/cancelled']);
export const SERVER_NOTIFICATIONS = Object.freeze(['notifications/progress']);
export const TRUNCATION_MARKER = '\n[tap: result truncated]';
export const LOG_FILE = 'tap.jsonl';
export const PGID_FILE = 'server.pgid';
const MAX_LOG_CALLS = 10000;
const MAX_LOG_BYTES = 16 * 1024 * 1024;

export const filterToolList = (tools) => (Array.isArray(tools) ? tools.filter((t) => t && TAP_TOOLS.includes(t.name)) : []);

export function stripInitialize(result) {
  const { instructions, capabilities, ...rest } = result && typeof result === 'object' ? result : {};
  void instructions;
  return { ...rest, capabilities: capabilities && typeof capabilities === 'object' && 'tools' in capabilities ? { tools: capabilities.tools } : {} };
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function checkCall(params, { origin, probe = false } = {}) {
  const name = params?.name;
  if (typeof name !== 'string' || !TAP_TOOLS.includes(name)) return { ok: false, why: 'not_allowed' };
  const args = params.arguments ?? {};
  if (!isObj(args)) return { ok: false, why: 'bad_args' };
  if (name === 'browser_navigate') {
    if (typeof args.url !== 'string') return { ok: false, why: 'bad_args' };
    if (!probe) {
      let u;
      try { u = new URL(args.url); } catch { return { ok: false, why: 'off_origin' }; }
      if (u.protocol !== 'http:' || u.origin !== origin) return { ok: false, why: 'off_origin' };
    }
  }
  if (name === 'browser_take_screenshot') {
    if (typeof args.filename !== 'string' || !EVIDENCE_NAME.test(args.filename)) return { ok: false, why: 'bad_filename' };
    return { ok: true, args: { type: 'png', filename: args.filename } };
  }
  return { ok: true, args };
}

// Reads newline-delimited messages from a byte stream with a hard cap per line. An over-long line is discarded as it arrives.
function lineReader(stream, cap, onLine, onOverflow) {
  let chunks = [], len = 0, discard = false;
  const reset = () => { chunks = []; len = 0; discard = false; };
  const piece = (buf) => {
    if (discard) return;
    if (len + buf.length > cap) { chunks = []; len = 0; discard = true; onOverflow(); return; }
    chunks.push(buf); len += buf.length;
  };
  stream.on('data', (d) => {
    let b = Buffer.isBuffer(d) ? d : Buffer.from(d);
    let i;
    while ((i = b.indexOf(10)) >= 0) {
      piece(b.subarray(0, i));
      if (!discard) { const line = Buffer.concat(chunks).toString('utf8'); reset(); if (line.trim()) onLine(line); } else reset();
      b = b.subarray(i + 1);
    }
    if (b.length) piece(b);
  });
}

const cutForModel = (result, limit) => {
  if (Buffer.byteLength(JSON.stringify(result)) <= limit) return result;
  let left = limit; const content = [];
  for (const item of Array.isArray(result?.content) ? result.content : []) {
    if (item?.type !== 'text' || typeof item.text !== 'string' || left <= 0) continue;
    const b = Buffer.from(item.text, 'utf8');
    const cut = b.length > left ? b.subarray(0, left).toString('utf8') : item.text;
    left -= Math.min(b.length, left);
    content.push({ type: 'text', text: cut });
  }
  if (content.length) content.at(-1).text += TRUNCATION_MARKER; else content.push({ type: 'text', text: TRUNCATION_MARKER.trim() });
  return { content, ...(result?.isError ? { isError: true } : {}) };
};

const textOf = (result) => (Array.isArray(result?.content) ? result.content.filter((c) => c?.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('\n') : '');
const refusedResult = (why) => ({ content: [{ type: 'text', text: `tap refused this call: ${why}` }], isError: true });
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

// config: { v:1, server:[cmd,...args], origin, probe, logDir, caps:{clientMsg,serverResult,toModel,capture,calls} }
// io: { stdin, stdout, spawn, signal }. Resolves with an exit code once the session ends.
export function runTap(config, { stdin, stdout, spawn = nodeSpawn, signal } = {}) {
  return new Promise((resolve) => {
    const { server, origin, probe = false, logDir, caps } = config;
    fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
    const fd = fs.openSync(path.join(logDir, LOG_FILE), fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
    let child;
    try { child = spawn(server[0], server.slice(1), { detached: true, stdio: ['pipe', 'pipe', 'ignore'], env: process.env }); } catch { fs.closeSync(fd); return resolve(1); }
    let closed = false, seq = 0;
    const pending = new Map();
    const killGroup = () => { if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } } };
    const shutdown = (code) => {
      if (closed) return; closed = true;
      killGroup();
      try { fs.closeSync(fd); } catch { /* already closed */ }
      resolve(code);
    };
    if (child.pid) fs.writeFileSync(path.join(logDir, PGID_FILE), JSON.stringify({ pgid: child.pid, started: Date.now() }), { mode: 0o600 });
    child.on('error', () => shutdown(1));
    child.on('exit', () => shutdown(1));
    child.stdin.on('error', () => {});
    signal?.addEventListener('abort', () => shutdown(143), { once: true });

    const toClient = (o) => { if (!closed) stdout.write(JSON.stringify(o) + '\n'); };
    const toServer = (o) => { if (!closed) child.stdin.write(JSON.stringify(o) + '\n'); };
    const key = (id) => JSON.stringify(id);

    // One synchronous O_APPEND write per line. Returns false (and ends the session) when the call cap is breached.
    const log = (entry) => {
      if (seq >= (caps.calls ?? MAX_LOG_CALLS)) { shutdown(2); return false; }
      const line = { seq: ++seq, at: new Date().toISOString(), ...entry };
      fs.writeSync(fd, JSON.stringify(line) + '\n');
      return true;
    };
    const logRefused = (tool, why, extra = {}) => log({ tool, ok: false, refused: true, why, ...extra, result_bytes: 0, result_sha256: null });

    const onClient = (line) => {
      let m;
      try { m = JSON.parse(line); } catch { return toClient(rpcError(null, -32700, 'parse error')); }
      if (!isObj(m)) return toClient(rpcError(null, -32600, 'invalid request'));
      const hasId = m.id !== undefined && m.id !== null;
      if (typeof m.method !== 'string') return; // a client response: nothing it could answer was forwarded
      if (!CLIENT_METHODS.includes(m.method)) {
        if (!logRefused(m.method.slice(0, 80), 'not_allowed')) return;
        return hasId ? toClient(rpcError(m.id, -32601, 'method not allowed')) : undefined;
      }
      if (m.method === 'ping') return hasId ? toClient({ jsonrpc: '2.0', id: m.id, result: {} }) : undefined;
      if (m.method === 'tools/call') {
        const c = checkCall(m.params, { origin, probe });
        const tool = typeof m.params?.name === 'string' ? m.params.name.slice(0, 80) : '(invalid)';
        const extra = {};
        if (tool === 'browser_navigate' && typeof m.params?.arguments?.url === 'string') extra.url = m.params.arguments.url.slice(0, 2048);
        if (tool === 'browser_take_screenshot' && typeof m.params?.arguments?.filename === 'string') extra.filename = m.params.arguments.filename.slice(0, 64);
        if (!c.ok) {
          if (!logRefused(tool, c.why, extra)) return;
          return hasId ? toClient({ jsonrpc: '2.0', id: m.id, result: refusedResult(c.why) }) : undefined;
        }
        if (!hasId) return;
        if (pending.has(key(m.id))) return toClient(rpcError(m.id, -32600, 'duplicate id'));
        pending.set(key(m.id), { kind: 'call', tool, extra });
        return toServer({ jsonrpc: '2.0', id: m.id, method: 'tools/call', params: { name: m.params.name, arguments: c.args } });
      }
      if (hasId) pending.set(key(m.id), { kind: m.method });
      toServer({ jsonrpc: '2.0', ...(hasId ? { id: m.id } : {}), method: m.method, ...(m.params !== undefined ? { params: m.params } : {}) });
    };

    const finishCall = (id, p, msg, bytes) => {
      if (msg.error || !isObj(msg.result)) {
        if (!log({ tool: p.tool, ok: false, refused: false, ...p.extra, result_bytes: bytes, result_sha256: crypto.createHash('sha256').update(JSON.stringify(msg.error ?? null)).digest('hex') })) return;
        return toClient({ jsonrpc: '2.0', id, error: { code: Number(msg.error?.code) || -32603, message: String(msg.error?.message ?? 'server error').slice(0, 1024) } });
      }
      const full = JSON.stringify(msg.result);
      const entry = { tool: p.tool, ok: msg.result.isError !== true, refused: false, ...p.extra, result_bytes: Buffer.byteLength(full), result_sha256: crypto.createHash('sha256').update(full).digest('hex') };
      if (p.tool === 'browser_snapshot') {
        const name = `snap-${seq + 1}.txt`;
        fs.writeFileSync(path.join(logDir, name), Buffer.from(textOf(msg.result), 'utf8').subarray(0, caps.capture), { mode: 0o600 });
        entry.snap = name;
      }
      if (!log(entry)) return;
      toClient({ jsonrpc: '2.0', id, result: cutForModel(msg.result, caps.toModel) });
    };

    const refuseTooBig = (id, p) => {
      pending.delete(key(id));
      if (p.kind !== 'call') return toClient(rpcError(id, -32603, 'server result too large'));
      if (!logRefused(p.tool, 'result_too_big', p.extra)) return;
      toClient({ jsonrpc: '2.0', id, result: refusedResult('result_too_big') });
    };

    const onServer = (line) => {
      let m;
      try { m = JSON.parse(line); } catch { return; }
      if (!isObj(m)) return;
      if (typeof m.method === 'string') {
        if (m.id !== undefined && m.id !== null) { // a server request: never forwarded
          if (!logRefused(m.method.slice(0, 80), 'not_allowed')) return;
          return toServer(rpcError(m.id, -32601, 'method not allowed'));
        }
        if (SERVER_NOTIFICATIONS.includes(m.method)) return toClient({ jsonrpc: '2.0', method: m.method, ...(m.params !== undefined ? { params: m.params } : {}) });
        return void logRefused(m.method.slice(0, 80), 'not_allowed');
      }
      const k = key(m.id), p = pending.get(k);
      if (!p) return;
      pending.delete(k);
      if (p.kind === 'call') return finishCall(m.id, p, m, Buffer.byteLength(line));
      if (m.error) return toClient({ jsonrpc: '2.0', id: m.id, error: m.error });
      let result = m.result;
      if (p.kind === 'initialize') result = stripInitialize(result);
      else if (p.kind === 'tools/list') result = { ...result, tools: filterToolList(result?.tools) };
      toClient({ jsonrpc: '2.0', id: m.id, result });
    };

    lineReader(stdin, caps.clientMsg, onClient, () => shutdown(2));
    stdin.on('end', () => shutdown(0));
    stdin.on('error', () => shutdown(1));
    lineReader(child.stdout, caps.serverResult, onServer, () => {
      const first = pending.entries().next().value;
      if (first) refuseTooBig(JSON.parse(first[0]), first[1]);
    });
  });
}

// Reads the call log. A torn final line (no newline) is ignored; everything else must parse and keep seq increasing.
export function readTapLog(logDir) {
  try {
    const p = path.join(logDir, LOG_FILE);
    const st = fs.lstatSync(p);
    if (!st.isFile() || st.size > MAX_LOG_BYTES) return { ok: false };
    const lines = fs.readFileSync(p, 'utf8').split('\n');
    lines.pop(); // the final segment: empty if the log ends in a newline, otherwise a torn tail
    if (lines.length > MAX_LOG_CALLS) return { ok: false };
    const calls = []; let prev = 0;
    for (const l of lines) {
      const c = JSON.parse(l);
      if (!isObj(c) || !Number.isInteger(c.seq) || c.seq <= prev || typeof c.tool !== 'string') return { ok: false };
      prev = c.seq; calls.push(c);
    }
    return { ok: true, calls };
  } catch { return { ok: false }; }
}
