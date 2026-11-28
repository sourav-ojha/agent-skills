// ui evaluator tap: two-way method allowlist, tool allowlist, caps, call log (real tap, fake browser MCP server, local static HTTP server).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { REPO } from './helpers.mjs';

const LIB = path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts');
const tap = await import(path.join(LIB, 'lib', 'tap.mjs'));
const FAKE = path.join(REPO, 'tests', 'fixtures', 'fake-browser-mcp', 'server.mjs');
const CANARY_ERR = 'FAKE_STDERR_CANARY_7f3a91';

const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-tap-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

const PAGE = '<html><title>t</title><h1>Hello World</h1><button>Add</button><p>item one</p></html>';
async function webServer(t) {
  const srv = http.createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end(PAGE); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }));
  const port = srv.address().port;
  return { port, origin: `http://127.0.0.1:${port}` };
}

// Start the real tap in-process against the fake server. Returns helpers to talk to it as the MCP client.
async function session(t, { fake = [], origin = 'http://127.0.0.1:1', probe = false, caps = {}, record = true } = {}) {
  const dir = tmp(t);
  const logDir = path.join(dir, 'tap');
  const rec = path.join(dir, 'server-record.jsonl');
  const out = path.join(dir, 'out');
  const stdin = new PassThrough(); const stdout = new PassThrough();
  const config = {
    v: 1, server: [process.execPath, FAKE, '--record', rec, '--output-dir', out, ...fake], origin, probe, logDir,
    caps: { clientMsg: 1048576, serverResult: 8388608, toModel: 262144, capture: 1048576, calls: 10000, ...caps },
  };
  const received = []; const waiters = new Map(); let buf = '';
  stdout.setEncoding('utf8');
  stdout.on('data', (d) => {
    buf += d; let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      const m = JSON.parse(line); received.push(m);
      const w = waiters.get(m.id); if (w) { waiters.delete(m.id); w(m); }
      onMessage?.(m);
    }
  });
  let onMessage = null;
  const done = tap.runTap(config, { stdin, stdout });
  t.after(() => { stdin.end(); });
  let n = 0;
  const call = (method, params, { timeout = 15000 } = {}) => new Promise((res, rej) => {
    const id = ++n; const to = setTimeout(() => rej(new Error('timeout ' + method)), timeout);
    waiters.set(id, (m) => { clearTimeout(to); res(m); });
    stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const notify = (method, params) => stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  const tool = (name, args) => call('tools/call', { name, arguments: args });
  const init = async () => { const r = await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } }); notify('notifications/initialized'); return r; };
  const serverRecord = () => (fs.existsSync(rec) ? fs.readFileSync(rec, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const setOnMessage = (fn) => { onMessage = fn; };
  return { dir, logDir, out, stdin, stdout, config, received, call, notify, tool, init, serverRecord, done, setOnMessage };
}
const txt = (r) => (r.result?.content ?? []).map((c) => c.text ?? '').join('');
const allFiles = (d) => fs.readdirSync(d, { recursive: true }).map((f) => path.join(d, f)).filter((f) => fs.statSync(f).isFile());

test('pure helpers: filterToolList, stripInitialize, constants', () => {
  assert.deepEqual(tap.CLIENT_METHODS, ['initialize', 'notifications/initialized', 'ping', 'tools/list', 'tools/call', 'notifications/cancelled']);
  assert.deepEqual(tap.SERVER_NOTIFICATIONS, ['notifications/progress']);
  assert.ok(tap.EVIDENCE_NAME.test('expect-1.png') && tap.EVIDENCE_NAME.test('step-20.png'));
  for (const bad of ['expect-0.png', 'step-100.png', '../step-1.png', 'step-1.png\n', 'x/step-1.png', 'step-1.jpg', 'expect-01.png']) assert.equal(tap.EVIDENCE_NAME.test(bad), false, bad);
  for (const n of [...tap.STATE_TOOLS, ...tap.OBSERVE_TOOLS]) assert.ok(tap.TAP_TOOLS.includes(n), n);
  assert.equal(tap.TAP_TOOLS.length, 15);
  const f = tap.filterToolList([{ name: 'browser_snapshot' }, { name: 'browser_evaluate' }, { name: 'x' }]);
  assert.deepEqual(f, [{ name: 'browser_snapshot' }]);
  const s = tap.stripInitialize({ protocolVersion: 'v', instructions: 'x', capabilities: { tools: { listChanged: true }, resources: {}, sampling: {} }, serverInfo: {} });
  assert.equal('instructions' in s, false); assert.deepEqual(s.capabilities, { tools: { listChanged: true } }); assert.equal(s.protocolVersion, 'v');
});

test('checkCall: allowlist, origin, screenshot rewrite, args', () => {
  const o = { origin: 'http://127.0.0.1:5000', probe: false };
  assert.deepEqual(tap.checkCall({ name: 'browser_evaluate', arguments: {} }, o), { ok: false, why: 'not_allowed' });
  assert.deepEqual(tap.checkCall({ name: 'browser_new_tool', arguments: {} }, o), { ok: false, why: 'not_allowed' });
  assert.deepEqual(tap.checkCall({ name: 5 }, o), { ok: false, why: 'not_allowed' });
  assert.equal(tap.checkCall({ name: 'browser_snapshot', arguments: [] }, o).why, 'bad_args');
  assert.equal(tap.checkCall({ name: 'browser_navigate', arguments: { url: 7 } }, o).why, 'bad_args');
  assert.equal(tap.checkCall({ name: 'browser_navigate', arguments: { url: 'http://127.0.0.1:5000/a?b=1' } }, o).ok, true);
  for (const url of ['http://127.0.0.1:5001', 'http://localhost:5000', 'file:///etc/hosts', 'javascript:1', 'https://127.0.0.1:5000', 'http://127.0.0.1:5000@evil.test/', 'nonsense']) assert.equal(tap.checkCall({ name: 'browser_navigate', arguments: { url } }, o).why, 'off_origin', url);
  for (const url of ['http://127.0.0.1:5001', 'http://localhost:5000']) assert.equal(tap.checkCall({ name: 'browser_navigate', arguments: { url } }, { ...o, probe: true }).ok, true, url);
  assert.equal(tap.checkCall({ name: 'browser_navigate', arguments: { url: 7 } }, { ...o, probe: true }).why, 'bad_args');
  assert.equal(tap.checkCall({ name: 'browser_evaluate', arguments: {} }, { ...o, probe: true }).why, 'not_allowed');
  const s = tap.checkCall({ name: 'browser_take_screenshot', arguments: { element: 'x', ref: 'e1', fullPage: true, type: 'jpeg', filename: 'expect-2.png' } }, o);
  assert.deepEqual(s, { ok: true, args: { type: 'png', filename: 'expect-2.png' } });
  for (const filename of ['../expect-1.png', 'expect-1.jpg', 'a.png', '/tmp/step-1.png', undefined, 5, 'step-0.png']) assert.equal(tap.checkCall({ name: 'browser_take_screenshot', arguments: { filename } }, o).why, 'bad_filename', String(filename));
  assert.deepEqual(tap.checkCall({ name: 'browser_click', arguments: { ref: 'e3', element: 'b' } }, o), { ok: true, args: { ref: 'e3', element: 'b' } });
});

test('tools/list is filtered; initialize has no instructions and only tools capability', async (t) => {
  const s = await session(t, { fake: ['--instructions'] });
  const i = await s.init();
  assert.equal('instructions' in i.result, false);
  assert.deepEqual(Object.keys(i.result.capabilities), ['tools']);
  const l = await s.call('tools/list', {});
  const names = l.result.tools.map((x) => x.name).sort();
  assert.deepEqual(names, [...tap.TAP_TOOLS].sort());
  for (const bad of ['browser_evaluate', 'browser_run_code', 'browser_run_code_unsafe']) assert.ok(!names.includes(bad));
  assert.deepEqual((await s.call('ping', {})).result, {});
});

test('methods both ways: client resources/list refused; server sampling request answered with an error and never forwarded', async (t) => {
  const s = await session(t, { fake: ['--sampling'] });
  await s.init();
  const r = await s.call('resources/list', {});
  assert.ok(r.error && r.error.code === -32601);
  s.notify('notifications/roots/list_changed');
  await sleep(300);
  assert.equal(s.received.some((m) => m.method), false, 'nothing server-initiated reaches the client');
  const rec = s.serverRecord();
  assert.ok(!rec.some((m) => m.method === 'resources/list'), 'refused request never reaches the server');
  const reply = rec.find((m) => m.id === 'srv-1' && m.method === undefined);
  assert.ok(reply && reply.error, 'the server got an error answer to its sampling request');
  const log = tap.readTapLog(s.logDir);
  assert.equal(log.ok, true);
  assert.ok(log.calls.some((c) => c.tool === 'sampling/createMessage' && c.refused), 'refused server request logged');
  assert.ok(log.calls.some((c) => c.tool === 'resources/list' && c.refused));
});

test('allowlist not deny-list: evaluate, run_code_unsafe and an invented tool are refused and logged', async (t) => {
  const s = await session(t);
  await s.init();
  for (const name of ['browser_evaluate', 'browser_run_code_unsafe', 'browser_run_code', 'browser_new_tool']) {
    const r = await s.tool(name, { function: '() => 1' });
    assert.equal(r.result.isError, true, name);
  }
  assert.equal(s.serverRecord().filter((m) => m.method === 'tools/call').length, 0);
  const log = tap.readTapLog(s.logDir);
  assert.equal(log.ok, true);
  const refused = log.calls.filter((c) => c.refused);
  assert.deepEqual(refused.map((c) => c.tool), ['browser_evaluate', 'browser_run_code_unsafe', 'browser_run_code', 'browser_new_tool']);
  assert.ok(refused.every((c) => c.ok === false && c.why === 'not_allowed'));
});

test('navigate origin: off-origin refused; probe mode lets the first two through', async (t) => {
  const w = await webServer(t);
  const other = 'http://127.0.0.1:' + (w.port + 1);
  const s = await session(t, { origin: w.origin });
  await s.init();
  for (const url of [other, `http://localhost:${w.port}`, 'file:///etc/hosts', 'javascript:1']) {
    const r = await s.tool('browser_navigate', { url });
    assert.equal(r.result.isError, true, url);
  }
  assert.equal(s.serverRecord().filter((m) => m.method === 'tools/call').length, 0);
  const ok = await s.tool('browser_navigate', { url: w.origin + '/' });
  assert.notEqual(ok.result.isError, true);
  const log = tap.readTapLog(s.logDir).calls;
  assert.deepEqual(log.map((c) => c.why ?? 'ok'), ['off_origin', 'off_origin', 'off_origin', 'off_origin', 'ok']);
  assert.equal(log.at(-1).url, w.origin + '/');

  const p = await session(t, { origin: w.origin, probe: true });
  await p.init();
  for (const url of [other, `http://localhost:${w.port}`]) await p.tool('browser_navigate', { url });
  assert.ok(tap.readTapLog(p.logDir).calls.every((c) => !c.refused), 'the tap refused neither');
  assert.equal(p.serverRecord().filter((m) => m.method === 'tools/call').length, 2, 'both reached the server in probe mode');
  assert.equal((await p.tool('browser_evaluate', {})).result.isError, true);
});

test('screenshot rewrite: element, ref, fullPage and jpeg are rewritten; bad filenames refused', async (t) => {
  const s = await session(t);
  await s.init();
  const r = await s.tool('browser_take_screenshot', { element: 'e', ref: 'e1', fullPage: true, type: 'jpeg', filename: 'expect-1.png' });
  assert.notEqual(r.result.isError, true);
  const call = s.serverRecord().find((m) => m.method === 'tools/call');
  assert.deepEqual(call.params.arguments, { type: 'png', filename: 'expect-1.png' });
  const png = fs.readFileSync(path.join(s.out, 'expect-1.png'));
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(png.readUInt32BE(16), 2); assert.equal(png.readUInt32BE(20), 2);
  for (const filename of ['../x.png', 'expect-1.jpg', 'foo.png', '/etc/x.png']) assert.equal((await s.tool('browser_take_screenshot', { filename })).result.isError, true, filename);
  assert.equal(s.serverRecord().filter((m) => m.method === 'tools/call').length, 1);
  const log = tap.readTapLog(s.logDir).calls;
  assert.equal(log[0].filename, 'expect-1.png'); assert.equal(log[0].ok, true);
  assert.deepEqual(log.slice(1).map((c) => c.why), ['bad_filename', 'bad_filename', 'bad_filename', 'bad_filename']);
});

test('snapshots have role/text/ref lines from the last fetched html; capture saved', async (t) => {
  const w = await webServer(t);
  const s = await session(t, { origin: w.origin });
  await s.init();
  await s.tool('browser_navigate', { url: w.origin + '/' });
  const r = await s.tool('browser_snapshot', {});
  assert.match(txt(r), /- heading "Hello World" \[ref=e1\]/);
  assert.match(txt(r), /- button "Add" \[ref=e2\]/);
  const log = tap.readTapLog(s.logDir).calls;
  const snap = log.at(-1);
  assert.match(snap.snap, /^snap-\d+\.txt$/);
  assert.equal(fs.readFileSync(path.join(s.logDir, snap.snap), 'utf8'), txt(r));
  assert.equal(snap.result_bytes, Buffer.byteLength(JSON.stringify(r.result)));
  assert.match(snap.result_sha256, /^[0-9a-f]{64}$/);
});

test('caps: model copy cut at 256 KiB plus marker, capture 1 MiB; over 8 MiB refused and session continues', async (t) => {
  const s = await session(t, { fake: ['--big', '2097152'] });
  await s.init();
  const r = await s.tool('browser_snapshot', {});
  const text = txt(r);
  assert.equal(text.length, 262144 + tap.TRUNCATION_MARKER.length);
  assert.ok(text.endsWith(tap.TRUNCATION_MARKER));
  const c = tap.readTapLog(s.logDir).calls.at(-1);
  assert.equal(fs.statSync(path.join(s.logDir, c.snap)).size, 1048576);
  assert.ok(c.result_bytes > 2097152);

  const b = await session(t, { fake: ['--big', '9437184'] });
  await b.init();
  const over = await b.tool('browser_snapshot', {});
  assert.equal(over.result.isError, true);
  const bl = tap.readTapLog(b.logDir).calls.at(-1);
  assert.equal(bl.refused, true); assert.equal(bl.why, 'result_too_big'); assert.equal(bl.snap, undefined);
  assert.equal((await b.tool('browser_click', { ref: 'e1' })).result.isError, undefined, 'session continues');
});

test('caps: a client message over 1 MiB closes the tap and kills the server group', async (t) => {
  const s = await session(t);
  await s.init();
  const pg = JSON.parse(fs.readFileSync(path.join(s.logDir, 'server.pgid'), 'utf8')).pgid;
  assert.ok(alive(pg));
  s.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'browser_type', arguments: { text: 'a'.repeat(1048577) } } }) + '\n');
  const code = await s.done;
  assert.notEqual(code, 0);
  await sleep(200);
  assert.equal(alive(pg), false);
});

test('log before forward: the log line is on disk when the response reaches the client', async (t) => {
  const w = await webServer(t);
  const s = await session(t, { origin: w.origin });
  await s.init();
  const seen = [];
  s.setOnMessage((m) => {
    if (m.result?.content) seen.push(fs.readFileSync(path.join(s.logDir, 'tap.jsonl'), 'utf8').split('\n').filter(Boolean).length);
  });
  await s.tool('browser_navigate', { url: w.origin + '/' });
  await s.tool('browser_snapshot', {});
  await s.tool('browser_evaluate', {});
  assert.deepEqual(seen, [1, 2, 3]);
});

test('log reader: torn tail ignored, torn middle / symlink / non-monotonic / too many refused', (t) => {
  const d = tmp(t);
  const L = (seq, extra = {}) => JSON.stringify({ seq, at: 'x', tool: 'browser_click', ok: true, refused: false, result_bytes: 1, result_sha256: 'a', ...extra });
  const w = (name, body) => { const p = path.join(d, name); fs.mkdirSync(p, { recursive: true }); fs.writeFileSync(path.join(p, 'tap.jsonl'), body); return p; };
  const torn = tap.readTapLog(w('torn', L(1) + '\n' + L(2) + '\n' + '{"seq":3,"at":'));
  assert.equal(torn.ok, true); assert.deepEqual(torn.calls.map((c) => c.seq), [1, 2]);
  assert.equal(tap.readTapLog(w('mid', L(1) + '\n{"seq":2,"at":\n' + L(3) + '\n')).ok, false);
  assert.equal(tap.readTapLog(w('mono', L(1) + '\n' + L(1) + '\n')).ok, false);
  assert.equal(tap.readTapLog(w('back', L(2) + '\n' + L(1) + '\n')).ok, false);
  assert.equal(tap.readTapLog(w('many', Array.from({ length: 10001 }, (_, i) => L(i + 1)).join('\n') + '\n')).ok, false);
  assert.equal(tap.readTapLog(w('exact', Array.from({ length: 10000 }, (_, i) => L(i + 1)).join('\n') + '\n')).ok, true);
  assert.equal(tap.readTapLog(path.join(d, 'nothing')).ok, false);
  const sl = path.join(d, 'sym'); fs.mkdirSync(sl); fs.writeFileSync(path.join(d, 'real.jsonl'), L(1) + '\n'); fs.symlinkSync(path.join(d, 'real.jsonl'), path.join(sl, 'tap.jsonl'));
  assert.equal(tap.readTapLog(sl).ok, false);
});

test('stderr discarded: the canary reaches no tap file and not the client', async (t) => {
  const s = await session(t, { fake: ['--stderr'] });
  await s.init();
  await s.tool('browser_click', { ref: 'e1' });
  await sleep(100);
  for (const f of allFiles(s.logDir)) assert.equal(fs.readFileSync(f, 'utf8').includes(CANARY_ERR), false, f);
  assert.equal(JSON.stringify(s.received).includes(CANARY_ERR), false);
});

test('no typed text: a typed canary is in no file except snap-*.txt', async (t) => {
  const w = await webServer(t);
  const s = await session(t, { origin: w.origin });
  await s.init();
  const CANARY = 'TYPED_CANARY_c0ffee42';
  await s.tool('browser_navigate', { url: w.origin + '/' });
  await s.tool('browser_type', { ref: 'e1', element: 'box', text: CANARY });
  await s.tool('browser_snapshot', {});
  const hits = allFiles(s.logDir).filter((f) => fs.readFileSync(f, 'utf8').includes(CANARY)).map((f) => path.basename(f));
  assert.equal(hits.length, 1); assert.match(hits[0], /^snap-\d+\.txt$/);
  assert.equal(fs.readFileSync(path.join(s.logDir, 'tap.jsonl'), 'utf8').includes(CANARY), false);
});

test('server.pgid is written at spawn; the server group is killed when stdin closes', async (t) => {
  const s = await session(t);
  await sleep(150);
  const rec = JSON.parse(fs.readFileSync(path.join(s.logDir, 'server.pgid'), 'utf8'));
  assert.ok(Number.isInteger(rec.pgid) && rec.pgid > 1); assert.ok(!Number.isNaN(Date.parse(rec.started)) || Number.isFinite(rec.started));
  assert.ok(alive(rec.pgid));
  s.stdin.end();
  assert.equal(await s.done, 0);
  await sleep(200);
  assert.equal(alive(rec.pgid), false);
  assert.throws(() => process.kill(-rec.pgid, 0));
});

test('a detached grandchild is outside the server group (left to the environment sweep)', async (t) => {
  const pidfile = path.join(tmp(t), 'gc.pid');
  const s = await session(t, { fake: ['--grandchild', '--pidfile', pidfile] });
  await s.init();
  const gc = Number(fs.readFileSync(pidfile, 'utf8'));
  t.after(() => { try { process.kill(gc, 'SIGKILL'); } catch { /* gone */ } });
  assert.ok(alive(gc));
  s.stdin.end(); await s.done; await sleep(200);
  assert.equal(alive(gc), true, 'the tap kills the server group only');
});
