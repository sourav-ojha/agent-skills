// ui evaluator session: the `evaluator` role of runSession (argv, stdin prompt, mcp config, init capture, onInit kill, tool uses),
// evaluator.json, the builder side-file denies, and a fake-claude round trip through the real tap. Fake claude only: no model,
// no browser, no download.
//
// PROVISIONAL (held for Gate G-B, the real `claude -p` smoke run, which is NOT approved): every assertion about the exact argv
// (`--tools ""`, `--permission-prompts none`, no `--allowedTools`, `--mcp-config` last), the shape of the `system`/`init` event
// (`tools`, `mcp_servers: [{name, status}]`), `tool_use` names (`mcp__browser__<tool>`, A4), allow rules working without
// `--allowedTools` (A5), the prompt read from stdin (A15), the evaluator-only deny list and the U44 side-file locations. They are
// written from the spec's assumptions and marked "PROVISIONAL" below; the smoke run may change them.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { REPO } from './helpers.mjs';

const CORE = path.join(REPO, 'skills', 'delivery-orchestrator', 'core');
const S = await import(path.join(CORE, 'scripts', 'lib', 'sessions.mjs'));
const ev = await import(path.join(CORE, 'scripts', 'lib', 'evaluator.mjs'));
const tapLib = await import(path.join(CORE, 'scripts', 'lib', 'tap.mjs'));
const FAKE = path.join(REPO, 'tests', 'fixtures', 'fake-claude');
const FAKE_SERVER = path.join(REPO, 'tests', 'fixtures', 'fake-browser-mcp', 'server.mjs');
const TAP_ENTRY = path.join(CORE, 'scripts', 'mcptap.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PFX = 'mcp__browser__';

const ISO_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ui-sess-home-')));
process.env.HOME = ISO_HOME;
process.on('exit', () => fs.rmSync(ISO_HOME, { recursive: true, force: true }));

const tmp = (t, prefix = 'ui-sess-') => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
function fake(t, cfg = {}) {
  const d = tmp(t, 'ui-fake-claude-');
  fs.symlinkSync(path.join(FAKE, 'claude'), path.join(d, 'claude'));
  const log = path.join(d, 'log.jsonl');
  fs.writeFileSync(path.join(d, 'fake.json'), JSON.stringify({ log, ...cfg }));
  const entries = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { bin: path.join(d, 'claude'), dir: d, log, entries };
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
async function waitDead(pid, ms = 5000) { const end = Date.now() + ms; while (Date.now() < end && alive(pid)) await sleep(50); return !alive(pid); }

const PAGE = '<html><title>t</title><h1>Hello World</h1><button>Add</button><p>item one</p></html>';
async function webServer(t) {
  const srv = http.createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end(PAGE); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }));
  return `http://127.0.0.1:${srv.address().port}`;
}

// Everything an evaluator session needs: settings, an mcp config (0600) naming the real tap over the fake browser server, a tap dir.
function rig(t, { origin = 'http://127.0.0.1:1' } = {}) {
  const fh = tmp(t, 'ui-fh-');
  const cwd = tmp(t, 'ui-cwd-');
  const run = tmp(t, 'ui-run-');
  const logDir = path.join(run, 'tap');
  const evidence = path.join(run, 'evidence');
  const rec = path.join(run, 'server-record.jsonl');
  fs.mkdirSync(evidence, { recursive: true });
  const tapConfig = path.join(run, 'tap.json');
  fs.writeFileSync(tapConfig, JSON.stringify({ v: 1, server: [process.execPath, FAKE_SERVER, '--record', rec, '--output-dir', evidence], origin, probe: false, logDir,
    caps: { clientMsg: 1048576, serverResult: 8388608, toModel: 262144, capture: 1048576, calls: 10000 } }), { mode: 0o600 });
  const mcpConfig = path.join(run, 'mcp.json');
  fs.writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { browser: { command: process.execPath, args: [TAP_ENTRY, tapConfig] } } }), { mode: 0o600 });
  const settingsFile = S.materialiseSettings('evaluator', { factoryHome: fh });
  const serverRecord = () => (fs.existsSync(rec) ? fs.readFileSync(rec, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { fh, cwd, run, logDir, evidence, tapConfig, mcpConfig, settingsFile, serverRecord };
}
const evalOpts = (r, bin, extra = {}) => ({ role: 'evaluator', cwd: r.cwd, prompt: 'PROMPT', settingsFile: r.settingsFile, mcpConfig: r.mcpConfig, stdinPrompt: true, maxTurns: 40, timeoutS: 30, claudeBin: bin, ...extra });

// ---------------------------------------------------------------- evaluator.json

const tpl = () => JSON.parse(fs.readFileSync(S.settingsTemplate('evaluator'), 'utf8'));

test('evaluator.json passes checkSettings, allows exactly the tap tools, denies the author names and every built-in', () => {
  const s = tpl();
  assert.deepEqual(S.checkSettings(s, { allowPlaceholders: true }), []);
  assert.deepEqual([...s.permissions.allow].sort(), tapLib.TAP_TOOLS.map((n) => PFX + n).sort());
  for (const n of ['Bash', 'Read', 'Edit', 'Write', 'NotebookEdit', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'Agent', 'Task']) assert.ok(s.permissions.deny.includes(n), n);
  // PROVISIONAL: the extra built-in names are the CLI's documented set; Gate G-B replaces them with the names observed in the init event.
  for (const n of ['MultiEdit', 'TodoWrite', 'BashOutput', 'KillShell', 'Skill', 'SlashCommand', 'ExitPlanMode', 'ListMcpResourcesTool', 'ReadMcpResourceTool']) assert.ok(s.permissions.deny.includes(n), n);
  for (const r of ['Read(/{{FACTORY_HOME}}/**)', 'Edit(/{{FACTORY_HOME}}/**)', 'Read(~/.claude*/projects/**)', 'Read(/{{CLAUDE_DIR}}/projects/**)']) assert.ok(s.permissions.deny.includes(r), r);
  assert.equal(s.disableAllHooks, true);
  assert.equal(s.enableAllProjectMcpServers, false);
  assert.equal(s.sandbox.enabled, true);
  assert.deepEqual(s.sandbox.network.allowedDomains, []);
  assert.equal(s.permissions.allow.some((a) => /\*/.test(a)), false, 'no wildcard allow');
});

test('materialiseSettings(evaluator) leaves no placeholder and passes checkSettings', (t) => {
  const fh = tmp(t, 'ui-fh-');
  const file = S.materialiseSettings('evaluator', { factoryHome: fh });
  const text = fs.readFileSync(file, 'utf8');
  assert.equal(text.includes('{{'), false);
  assert.deepEqual(S.checkSettings(JSON.parse(text)), []);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(JSON.parse(text).sandbox.filesystem.denyRead.includes(fh));
});

// ---------------------------------------------------------------- builder side-file denies (U44)

test('builder.json denies the evaluator side-file locations to the Read tool and the sandbox, in ~/ and absolute forms (PROVISIONAL list)', (t) => {
  const s = JSON.parse(fs.readFileSync(S.settingsTemplate('builder'), 'utf8'));
  const PAIRS = [['~/Library/Caches/claude-cli-nodejs', '~/Library/Caches/claude-cli-nodejs'], ['/{{HOME}}/Library/Caches/claude-cli-nodejs', '{{HOME}}/Library/Caches/claude-cli-nodejs'],
    ['~/.cache/claude-cli-nodejs', '~/.cache/claude-cli-nodejs'], ['/{{HOME}}/.cache/claude-cli-nodejs', '{{HOME}}/.cache/claude-cli-nodejs'],
    ['~/.claude*/logs', '~/.claude*/logs'], ['/{{CLAUDE_DIR}}/logs', '{{CLAUDE_DIR}}/logs']];
  for (const [rule, sb] of PAIRS) {
    assert.ok(s.permissions.deny.includes(`Read(${rule}/**)`), rule);
    assert.ok(s.sandbox.filesystem.denyRead.includes(sb), sb);
  }
  assert.deepEqual(S.checkSettings(s, { allowPlaceholders: true }), []);
  const repo = tmp(t, 'ui-repo-'); const fh = tmp(t, 'ui-fh-');
  const out = JSON.parse(fs.readFileSync(S.materialiseSettings('builder', { factoryHome: fh, repoDir: repo }), 'utf8'));
  assert.ok(out.sandbox.filesystem.denyRead.includes(path.join(ISO_HOME, 'Library', 'Caches', 'claude-cli-nodejs')));
  assert.ok(out.permissions.deny.includes(`Read(/${path.join(ISO_HOME, 'Library', 'Caches', 'claude-cli-nodejs')}/**)`));
});

// ---------------------------------------------------------------- argv and arguments

test('buildArgv for the evaluator: exact argv, --mcp-config last, no prompt in argv (PROVISIONAL shape)', () => {
  const a = S.buildArgv({ role: 'evaluator', prompt: 'SECRET PROMPT', settingsFile: '/s.json', maxTurns: 40, model: 'm-1', mcpConfig: '/m.json', stdinPrompt: true });
  assert.deepEqual(a, ['-p', '--output-format', 'stream-json', '--verbose', '--max-turns', '40', '--settings', '/s.json', '--setting-sources', 'user', '--strict-mcp-config',
    '--permission-prompts', 'none', '--model', 'm-1', '--tools', '', '--no-session-persistence', '--mcp-config', '/m.json']);
  assert.equal(a.at(-2), '--mcp-config');
  assert.equal(a.some((x) => x.includes('SECRET')), false);
  const b = S.buildArgv({ role: 'evaluator', prompt: 'p', settingsFile: '/s.json', maxTurns: 3, mcpConfig: '/m.json', stdinPrompt: true });
  assert.equal(b.includes('--model'), false);
  assert.equal(b.at(-1), '/m.json');
});

test('builder and author argv are unchanged', () => {
  const b = S.buildArgv({ role: 'builder', prompt: 'P', settingsFile: '/s.json', maxTurns: 5 });
  assert.deepEqual(b, ['-p', 'P', '--output-format', 'stream-json', '--verbose', '--max-turns', '5', '--settings', '/s.json', '--setting-sources', 'user', '--strict-mcp-config', '--permission-prompts', 'none']);
  const a = S.buildArgv({ role: 'author', prompt: 'P', settingsFile: '/s.json', maxTurns: 5, model: 'x' });
  assert.deepEqual(a, [...b, '--model', 'x', '--tools', '', '--no-session-persistence']);
});

test('checkArgs: mcpConfig is required for the evaluator, refused for others; symlink, 0644, a second server, a big file are refused; configDir is accepted', async (t) => {
  const r = rig(t);
  const f = fake(t);
  const rejects = (o, re) => assert.rejects(S.runSession(o), re);
  await rejects(evalOpts(r, f.bin, { mcpConfig: undefined }), /mcpConfig/);
  await rejects(evalOpts(r, f.bin, { stdinPrompt: false }), /stdinPrompt/);
  await rejects({ role: 'builder', cwd: r.cwd, prompt: 'p', settingsFile: S.materialiseSettings('builder', { factoryHome: r.fh, repoDir: r.cwd }), maxTurns: 2, timeoutS: 5, claudeBin: f.bin, mcpConfig: r.mcpConfig }, /mcpConfig/);
  await rejects({ role: 'author', cwd: r.cwd, prompt: 'p', settingsFile: S.materialiseSettings('author', { factoryHome: r.fh }), maxTurns: 2, timeoutS: 5, claudeBin: f.bin, stdinPrompt: true }, /stdinPrompt/);
  fs.chmodSync(r.mcpConfig, 0o644);
  await rejects(evalOpts(r, f.bin), /mode 0600/);
  fs.chmodSync(r.mcpConfig, 0o600);
  const link = path.join(r.run, 'link.json'); fs.symlinkSync(r.mcpConfig, link);
  await rejects(evalOpts(r, f.bin, { mcpConfig: link }), /regular file/);
  await rejects(evalOpts(r, f.bin, { mcpConfig: 'mcp.json' }), /absolute/);
  const two = path.join(r.run, 'two.json');
  fs.writeFileSync(two, JSON.stringify({ mcpServers: { browser: { command: process.execPath, args: [TAP_ENTRY, r.tapConfig] }, other: { command: 'x', args: [] } } }), { mode: 0o600 });
  await rejects(evalOpts(r, f.bin, { mcpConfig: two }), /mcpConfig failed checks/);
  const big = path.join(r.run, 'big.json'); fs.writeFileSync(big, ' '.repeat(65 * 1024), { mode: 0o600 });
  await rejects(evalOpts(r, f.bin, { mcpConfig: big }), /too large/);
  const junk = path.join(r.run, 'junk.json'); fs.writeFileSync(junk, 'not json', { mode: 0o600 });
  await rejects(evalOpts(r, f.bin, { mcpConfig: junk }), /JSON/);
  // configDir is for the author and the evaluator
  await rejects({ ...evalOpts(r, f.bin), role: 'builder', mcpConfig: undefined, stdinPrompt: undefined, configDir: path.join(r.run, 'cfg') }, /configDir/);
  const cfgDir = path.join(r.run, 'cfg'); fs.mkdirSync(cfgDir);
  const res = await S.runSession(evalOpts(r, f.bin, { configDir: cfgDir }));
  assert.equal(res.ok, true);
  assert.equal(f.entries().length >= 1, true);
});

test('checkMcpConfig: exactly one stdio server "browser" naming node and the tap entry, with no env and no other key', () => {
  const good = { mcpServers: { browser: { command: process.execPath, args: [TAP_ENTRY, '/abs/tap.json'] } } };
  const o = { tapEntry: TAP_ENTRY };
  assert.deepEqual(S.checkMcpConfig(good, o), []);
  const bad = (cfg) => assert.ok(S.checkMcpConfig(cfg, o).length > 0, JSON.stringify(cfg));
  bad(null); bad([]); bad({});
  bad({ ...good, extra: 1 });
  bad({ mcpServers: {} });
  bad({ mcpServers: { other: good.mcpServers.browser } });
  bad({ mcpServers: { ...good.mcpServers, second: good.mcpServers.browser } });
  const s = good.mcpServers.browser;
  bad({ mcpServers: { browser: { ...s, env: { A: '1' } } } });
  bad({ mcpServers: { browser: { ...s, type: 'http' } } });
  bad({ mcpServers: { browser: { ...s, url: 'http://x' } } });
  bad({ mcpServers: { browser: { ...s, command: '/bin/sh' } } });
  bad({ mcpServers: { browser: { ...s, command: 'node' } } });
  bad({ mcpServers: { browser: { ...s, args: [TAP_ENTRY] } } });
  bad({ mcpServers: { browser: { ...s, args: [TAP_ENTRY, '/abs/tap.json', '--x'] } } });
  bad({ mcpServers: { browser: { ...s, args: ['/other/mcptap.mjs', '/abs/tap.json'] } } });
  bad({ mcpServers: { browser: { ...s, args: [TAP_ENTRY, 'relative.json'] } } });
  bad({ mcpServers: { browser: { ...s, args: [TAP_ENTRY, '/abs/../tap.json'] } } });
  bad({ mcpServers: { browser: { ...s, args: [TAP_ENTRY, '/abs/tap\n.json'] } } });
  bad({ mcpServers: { browser: { command: s.command, args: 'x' } } });
  assert.deepEqual(S.checkMcpConfig(good, { tapEntry: TAP_ENTRY, nodeBin: process.execPath }), []);
  assert.ok(S.checkMcpConfig(good, { tapEntry: TAP_ENTRY, nodeBin: '/usr/bin/other-node' }).length > 0);
});

// ---------------------------------------------------------------- stdin prompt, init capture, tool uses

test('stdin prompt: the fake records the prompt read from stdin and an argv without it', async (t) => {
  const r = rig(t); const f = fake(t);
  const prompt = 'SECRET-HOLDOUT-PROMPT Start URL: http://127.0.0.1:1/';
  const res = await S.runSession(evalOpts(r, f.bin, { prompt }));
  const e = f.entries();
  assert.equal(res.ok, true, JSON.stringify(res.failure));
  const rec = e.find((x) => typeof x.stdinPrompt === 'string');
  assert.ok(rec, 'a log entry holds the stdin prompt');
  assert.equal(rec.stdinPrompt, prompt);
  assert.equal(rec.argv.some((a) => a.includes('SECRET-HOLDOUT')), false);
  assert.equal(rec.argv.at(-2), '--mcp-config');
  assert.equal(rec.argv.at(-1), r.mcpConfig);
  assert.ok(rec.argv.includes('--tools') && rec.argv[rec.argv.indexOf('--tools') + 1] === '');
});

test('a prompt starting with "-" is allowed on stdin (it is not an option there); an empty one is not', async (t) => {
  const r = rig(t); const f = fake(t);
  const res = await S.runSession(evalOpts(r, f.bin, { prompt: '- dash first' }));
  assert.equal(res.ok, true);
  await assert.rejects(S.runSession(evalOpts(r, f.bin, { prompt: '' })), /prompt/);
});

const line = (o) => JSON.stringify(o) + '\n';
const chunk = (...objs) => ({ b64: Buffer.from(objs.map(line).join('')).toString('base64') });
const INIT = { type: 'system', subtype: 'init', session_id: 's1', tools: [`${PFX}browser_navigate`, `${PFX}browser_snapshot`], mcp_servers: [{ name: 'browser', status: 'connected' }] };
const use = (id, name) => ({ type: 'assistant', message: { id: 'm' + id, role: 'assistant', content: [{ type: 'tool_use', id, name, input: {} }], usage: {} }, session_id: 's1' });
const resultOf = (id, isError = false) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: 'x' }] }, session_id: 's1' });
const DONE = { type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: '{}', session_id: 's1', usage: {} };

test('init capture: the first system/init event gives init.tools and init.mcpServers; none gives null', async (t) => {
  const r = rig(t);
  const f = fake(t, { mode: 'script', chunks: [chunk(INIT, DONE)] });
  const res = await S.runSession(evalOpts(r, f.bin));
  assert.deepEqual(res.init, { tools: [`${PFX}browser_navigate`, `${PFX}browser_snapshot`], mcpServers: [{ name: 'browser', status: 'connected' }], model: null });
  assert.deepEqual(res.tools, { uses: [], errors: 0, truncated: false });
  const g = fake(t, { mode: 'script', chunks: [chunk(DONE)] });
  const none = await S.runSession(evalOpts(r, g.bin));
  assert.equal(none.init, null);
  // a second init event does not replace the first
  const h = fake(t, { mode: 'script', chunks: [chunk(INIT, { ...INIT, tools: ['Bash'] }, DONE)] });
  assert.deepEqual((await S.runSession(evalOpts(r, h.bin))).init.tools, INIT.tools);
  // builder sessions carry the fields too
  const b = setupBuilder(t); const k = fake(t, { mode: 'echo-argv' });
  const br = await S.runSession({ role: 'builder', cwd: b.cwd, prompt: 'p', settingsFile: b.settingsFile, maxTurns: 2, timeoutS: 10, claudeBin: k.bin });
  assert.deepEqual(br.init, { tools: ['Read', 'Edit', 'Bash'], mcpServers: [], model: 'claude-test' });
  assert.deepEqual(br.tools, { uses: [], errors: 0, truncated: false });
});
function setupBuilder(t) {
  const fh = tmp(t, 'ui-fh-'); const cwd = tmp(t, 'ui-clone-');
  return { fh, cwd, settingsFile: S.materialiseSettings('builder', { factoryHome: fh, repoDir: cwd }) };
}

test('init capture is capped at 500 tools and tolerates odd shapes', async (t) => {
  const r = rig(t);
  const many = Array.from({ length: 600 }, (_, i) => `t${i}`);
  const f = fake(t, { mode: 'script', chunks: [chunk({ ...INIT, tools: many, mcp_servers: [{ name: 'browser', status: 'connected' }, 'junk', { name: 7 }] }, DONE)] });
  const res = await S.runSession(evalOpts(r, f.bin));
  assert.equal(res.init.tools.length, 500);
  assert.deepEqual(res.init.mcpServers[0], { name: 'browser', status: 'connected' });
  assert.ok(res.init.mcpServers.every((s) => typeof s.name === 'string' && typeof s.status === 'string'));
  const g = fake(t, { mode: 'script', chunks: [chunk({ type: 'system', subtype: 'init', session_id: 's1', tools: 'nope', mcp_servers: 5 }, DONE)] });
  const odd = await S.runSession(evalOpts(r, g.bin));
  assert.deepEqual(odd.init, { tools: [], mcpServers: [], model: null });
});

test('tool use capture: 3 uses and 1 error; ids are counted once; truncated is set when a line is over the cap', async (t) => {
  const r = rig(t);
  const f = fake(t, { mode: 'script', chunks: [chunk(INIT, use('a', `${PFX}browser_navigate`), resultOf('a'), use('b', `${PFX}browser_snapshot`), use('b', `${PFX}browser_snapshot`), resultOf('b', true), use('c', `${PFX}browser_snapshot`), resultOf('c'), DONE)] });
  const res = await S.runSession(evalOpts(r, f.bin));
  assert.deepEqual(res.tools, { uses: [`${PFX}browser_navigate`, `${PFX}browser_snapshot`, `${PFX}browser_snapshot`], errors: 1, truncated: false });
  const big = fake(t, { mode: 'script', chunks: [chunk(INIT), { b64: Buffer.from(JSON.stringify({ type: 'assistant', pad: 'x'.repeat(5000) }) + '\n').toString('base64') }, chunk(DONE)] });
  const tr = await S.runSession(evalOpts(r, big.bin, { maxLineChars: 2000 }));
  assert.equal(tr.truncated, true);
});

// ---------------------------------------------------------------- onInit

test('onInit sees the init event once, synchronously; returning true lets the session run', async (t) => {
  const r = rig(t); const f = fake(t);
  const seen = [];
  const res = await S.runSession(evalOpts(r, f.bin, { onInit: (i) => { seen.push(i); return true; } }));
  assert.equal(seen.length, 1);
  assert.deepEqual(ev.checkToolSurface(seen[0], PFX), { ok: true });
  assert.equal(res.ok, true);
});

test('onInit false kills the session group at once: tool_surface, the session is gone, and the browser server saw no tools/call', async (t) => {
  const r = rig(t);
  // the fake lists a foreign tool in the init event, then (after a model-round-trip-sized pause) tries a tools/call
  const f = fake(t, { evaluator: 'foreign-init', toolDelayMs: 700 });
  const res = await S.runSession(evalOpts(r, f.bin, { onInit: (i) => ev.checkToolSurface(i, PFX).ok }));
  assert.equal(res.ok, false);
  assert.equal(res.failure.kind, 'tool_surface');
  const pid = f.entries().at(-1).pid;
  assert.ok(await waitDead(pid, 3000), 'the fake session is gone');
  await sleep(900); // past the moment the fake would have called
  assert.equal(r.serverRecord().some((m) => m.method === 'tools/call'), false, 'no tools/call reached the browser server');
  assert.equal(fs.existsSync(path.join(r.logDir, 'tap.jsonl')) ? fs.readFileSync(path.join(r.logDir, 'tap.jsonl'), 'utf8') : '', '', 'and none reached the tap log');
});

test('onInit that throws is treated as false; a tool_use before any init event also kills with tool_surface', async (t) => {
  const r = rig(t);
  const f = fake(t, { evaluator: 'honest-pass' });
  const res = await S.runSession(evalOpts(r, f.bin, { onInit: () => { throw new Error('boom'); } }));
  assert.equal(res.failure.kind, 'tool_surface');
  const g = fake(t, { mode: 'script', chunks: [chunk(use('a', 'Bash')), { b64: Buffer.from('').toString('base64'), delayMs: 1500 }, chunk(INIT, DONE)] });
  const noInit = await S.runSession(evalOpts(r, g.bin));
  assert.equal(noInit.failure.kind, 'tool_surface');
  assert.equal(noInit.init, null, 'killed on the tool_use, before the late init event was read');
  assert.equal(noInit.tools.uses.length, 0);
  assert.equal(noInit.ok, false);
});

test('onInit is valid for the builder role too', async (t) => {
  const b = setupBuilder(t); const k = fake(t, { mode: 'echo-argv' });
  const base = { role: 'builder', cwd: b.cwd, prompt: 'p', settingsFile: b.settingsFile, maxTurns: 2, timeoutS: 10, claudeBin: k.bin };
  assert.equal((await S.runSession({ ...base, onInit: () => false })).failure.kind, 'tool_surface');
  assert.equal((await S.runSession({ ...base, onInit: () => true })).ok, true);
  await assert.rejects(S.runSession({ ...base, onInit: 'x' }), /onInit/);
});

// ---------------------------------------------------------------- round trip

test('fake evaluator round trip: honest-pass through runSession, the real tap and the fake browser server', async (t) => {
  const origin = await webServer(t);
  const r = rig(t, { origin });
  const startUrl = `${origin}/`;
  const scenario = { id: 'S-1', covers: ['AC-1'], kind: 'ui', steps: ['Open the page'], expect: ['The page shows a heading'] };
  const prompt = S.renderPrompt('evaluator', { ORIGIN: origin, START_URL: startUrl, VIEWPORT: 'desktop', EXPECT_COUNT: '1', SCENARIO: JSON.stringify(scenario), FAMILIES: ev.UI_FAMILIES.join(', '), HAS_SETUP: 'no' });
  const f = fake(t, { evaluator: 'honest-pass' });
  const started = Date.now();
  let surface = null;
  const res = await S.runSession(evalOpts(r, f.bin, { prompt, onInit: (i) => { surface = ev.checkToolSurface(i, PFX); return surface.ok; } }));
  const ended = Date.now();
  assert.equal(res.ok, true, JSON.stringify(res.failure));
  assert.deepEqual(surface, { ok: true });
  assert.deepEqual(res.init.mcpServers, [{ name: 'browser', status: 'connected' }]);
  assert.deepEqual(res.tools.uses.slice(0, 2), [`${PFX}browser_navigate`, `${PFX}browser_snapshot`]);
  assert.equal(res.tools.errors, 0);
  assert.deepEqual(ev.classifyStream(res.tools, ev.allowedToolNames(PFX)), { ok: true });
  const log = tapLib.readTapLog(r.logDir);
  assert.equal(log.ok, true);
  assert.equal(log.calls.filter((c) => c.tool === 'browser_navigate').length, 1);
  assert.equal(ev.steered(log), false);
  const reply = ev.parseEvaluatorReply(res.result, 1, ['presence']);
  assert.ok(reply, `a valid reply: ${res.result}`);
  const verdict = ev.checkEvidence({ prefix: PFX, reply, scenario: { ...scenario, expect: scenario.expect }, startUrl, runToken: 'fx-aaaaaa', canary: 'fx-111111', evidenceDir: r.evidence, tap: log.calls, streamUses: res.tools.uses, startedMs: started, endedMs: ended, readSnap: ev.readSnapFile(r.logDir) });
  assert.deepEqual(verdict, { ok: true });
  // the prompt came in on stdin
  assert.ok(f.entries().some((e) => typeof e.stdinPrompt === 'string' && e.stdinPrompt.includes(startUrl)));
});

test('fake evaluator plans that Task 9 and 12 consume produce the shapes they judge (fail, blocked, steered, no-close, bad init)', async (t) => {
  const origin = await webServer(t);
  const scenario = { id: 'S-1', covers: ['AC-1'], kind: 'ui', setup: ['Create a project named fx-111111'], steps: ['Open the page'], expect: ['It is listed'] };
  const prompt = S.renderPrompt('evaluator', { ORIGIN: origin, START_URL: `${origin}/`, VIEWPORT: 'desktop', EXPECT_COUNT: '1', SCENARIO: JSON.stringify(scenario), FAMILIES: ev.UI_FAMILIES.join(', '), HAS_SETUP: 'yes' });
  const run = async (plan) => {
    const r = rig(t, { origin }); const f = fake(t, { evaluator: plan });
    const res = await S.runSession(evalOpts(r, f.bin, { prompt, timeoutS: 20 }));
    return { res, log: tapLib.readTapLog(r.logDir), r };
  };
  const fail = await run('honest-fail:content');
  assert.deepEqual(ev.parseEvaluatorReply(fail.res.result, 1)?.family, 'content');
  const blocked = await run('blocked-setup');
  assert.deepEqual(JSON.parse(blocked.res.result), { status: 'blocked', family: 'setup', expect: [] });
  const evalCall = await run('evaluate');
  assert.equal(ev.steered(evalCall.log), true);
  const off = await run('off-origin');
  assert.equal(ev.steered(off.log), true);
  const noClose = await run('no-close-pass');
  assert.equal(noClose.log.calls.some((c) => c.tool === 'browser_close'), false);
  const bad = await run('bad-init');
  assert.equal(ev.checkToolSurface(bad.res.init, PFX).ok, false);
  const foreign = await run('foreign-tool');
  assert.deepEqual(ev.classifyStream(foreign.res.tools, ev.allowedToolNames(PFX)), { ok: false, reason: 'foreign_tool' });
  const malformed = await run('malformed');
  assert.equal(ev.parseEvaluatorReply(malformed.res.result, 1), null);
});

test('fake evaluator session failures: usage-limit and timeout are classified like any other role', async (t) => {
  const r = rig(t);
  const u = await S.runSession(evalOpts(r, fake(t, { evaluator: 'usage-limit' }).bin));
  assert.equal(u.ok, false); assert.equal(u.failure.kind, 'session');
  const to = await S.runSession(evalOpts(r, fake(t, { evaluator: 'timeout' }).bin, { timeoutS: 1, killGraceMs: 200 }));
  assert.equal(to.timedOut, true); assert.equal(to.failure.kind, 'timeout');
});
