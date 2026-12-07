// Browser tooling for the UI evaluator: the pinned tools tree and its manifest, the sandboxed server argv, the saved probe
// (`browserStatus`) and the machine self-test behind `factory browser --check` (U12, U15, U28, U50). Zero dependencies.
// The pinned version lives in core/browser/package-lock.json (Slice 0: @playwright/mcp 0.0.85 with playwright-core
// 1.66.0-alpha-2026-11-09, docs/factory/spikes/browser-sandbox.md). Without a lockfile BROWSER_TOOLS.mcpVersion is 'unpinned', and
// without a current saved probe every check fails closed ("needs browser").
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { factoryHome, writeJsonAtomic } from './factoryhome.mjs';
import { sandboxProfile, defaultReadAllow, homeDirs, renderCanonicalBrowserProfile, canonical, makeRunTemp, removeRunTemp, SANDBOX_EXEC } from './sandbox.mjs';
import { UI_VIEWPORTS, checkPng } from './evaluator.mjs';
import { runTap, readTapLog } from './tap.mjs';

const CORE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const BROWSER_LOCKFILE = path.join(CORE, 'browser', 'package-lock.json');
export const BROWSER_PACKAGE_DIR = path.join(CORE, 'browser');
const TAP_FILES = [path.join(CORE, 'scripts', 'lib', 'tap.mjs'), path.join(CORE, 'scripts', 'mcptap.mjs')];
const EVALUATOR_SETTINGS = path.join(CORE, 'settings', 'evaluator.json');
export const UNPINNED = 'unpinned';
const MAX_PROBE_BYTES = 64 * 1024;

// The version npm ci would install for @playwright/mcp, from a package-lock.json (v2/v3). 'unpinned' when there is none.
export function readLockVersion(lockfile = BROWSER_LOCKFILE, pkg = '@playwright/mcp') {
  try {
    const v = JSON.parse(fs.readFileSync(lockfile, 'utf8'))?.packages?.[`node_modules/${pkg}`]?.version;
    return typeof v === 'string' && /^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(v) ? v : UNPINNED;
  } catch { return UNPINNED; }
}
export const BROWSER_TOOLS = Object.freeze({ mcpPackage: '@playwright/mcp', mcpVersion: readLockVersion(), browser: 'chrome-headless-shell' });

export const browserToolsDir = (fh = factoryHome(), version = BROWSER_TOOLS.mcpVersion) => path.join(fh, 'tools', 'browser', version);

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
function fileSha(p) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const buf = Buffer.alloc(1 << 20);
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) h.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return h.digest('hex');
}

// A sorted manifest of the tree: (relpath, size, sha256) per file, (relpath, '->', target) per symlink. Refuses a symlink that leaves the
// tree (or dangles), an entry not owned by this user, anything group- or world-writable, and any file type other than file, dir, symlink.
export function toolsManifest(dir) {
  let root;
  try { root = fs.realpathSync.native(dir); } catch { return { error: 'the tools directory does not exist' }; }
  const uid = process.getuid?.();
  const entries = [];
  const bad = (what, rel) => ({ error: `${what}: ${rel || '.'}` });
  const walk = (abs, rel) => {
    const st = fs.lstatSync(abs);
    if (uid !== undefined && st.uid !== uid) return bad('not owned by this user', rel);
    if (st.isSymbolicLink()) {
      let real;
      try { real = fs.realpathSync.native(abs); } catch { return bad('dangling symlink', rel); }
      if (real !== root && !real.startsWith(`${root}${path.sep}`)) return bad('symlink leaves the tools tree', rel);
      entries.push([rel, '->', fs.readlinkSync(abs)]);
      return null;
    }
    if (st.mode & 0o022) return bad('group- or world-writable', rel);
    if (st.isDirectory()) {
      for (const n of fs.readdirSync(abs).sort()) { const r = walk(path.join(abs, n), rel ? `${rel}/${n}` : n); if (r) return r; }
      return null;
    }
    if (!st.isFile()) return bad('not a regular file', rel);
    entries.push([rel, st.size, fileSha(abs)]);
    return null;
  };
  try {
    const err = walk(root, '');
    if (err) return err;
  } catch (e) { return { error: `cannot read the tools tree (${e.code || 'error'})` }; }
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return { sha256: sha(entries.map((e) => e.join('\0')).join('\n')), entries };
}

// The installed tools against the lockfile: version, MCP entry, the browser build and the manifest.
export function checkBrowserTools(fh = factoryHome(), { lockfile } = {}) {
  const want = lockfile ? readLockVersion(lockfile) : BROWSER_TOOLS.mcpVersion;
  if (want === UNPINNED) return { ok: false, why: 'the browser tools are not pinned (no lockfile at core/browser/package-lock.json)' };
  const dir = browserToolsDir(fh, want);
  if (!fs.existsSync(dir)) return { ok: false, why: `the browser tools are not installed (${BROWSER_TOOLS.mcpPackage} ${want})` };
  let pkg;
  try { pkg = JSON.parse(fs.readFileSync(path.join(dir, 'node_modules', '@playwright', 'mcp', 'package.json'), 'utf8')); } catch { return { ok: false, why: `${BROWSER_TOOLS.mcpPackage} is not installed in the tools directory` }; }
  if (pkg.version !== want) return { ok: false, why: `${BROWSER_TOOLS.mcpPackage} ${String(pkg.version).slice(0, 40)} is installed but the lockfile pins ${want}` };
  const bin = typeof pkg.bin === 'string' ? pkg.bin : Object.values(pkg.bin ?? {})[0];
  const mcpEntry = typeof bin === 'string' ? path.join(dir, 'node_modules', '@playwright', 'mcp', bin) : null;
  if (!mcpEntry || !fs.existsSync(mcpEntry)) return { ok: false, why: `${BROWSER_TOOLS.mcpPackage} has no runnable entry` };
  const browsersPath = path.join(dir, 'ms-playwright');
  let shell = [];
  try { shell = fs.readdirSync(browsersPath).filter((n) => /^chromium[_-]headless[_-]shell/i.test(n)); } catch { /* missing */ }
  if (!shell.length) return { ok: false, why: `the ${BROWSER_TOOLS.browser} build is not installed (no ms-playwright directory)` };
  // Slice 0: `--browser chromium` alone makes Playwright MCP 0.0.85 look for Chrome for Testing, so the driver names the headless
  // shell's executable itself (ms-playwright/chromium_headless_shell-<rev>/[chrome-headless-shell-<platform>/]chrome-headless-shell).
  const shellPath = findShell(browsersPath, shell);
  if (!shellPath) return { ok: false, why: `the ${BROWSER_TOOLS.browser} executable is missing from the ms-playwright directory` };
  const manifest = toolsManifest(dir);
  if (manifest.error) return { ok: false, why: `the tools tree is not trusted (${manifest.error})` };
  return { ok: true, dir, nodeBin: process.execPath, mcpEntry, browsersPath, shellPath, manifest, version: want };
}

function findShell(browsersPath, shellDirs) {
  for (const d of [...shellDirs].sort().reverse()) {
    const base = path.join(browsersPath, d);
    const cands = [path.join(base, 'chrome-headless-shell')];
    try { for (const n of fs.readdirSync(base).sort()) if (/^chrome-headless-shell-/.test(n)) cands.push(path.join(base, n, 'chrome-headless-shell')); } catch { /* unreadable */ }
    for (const c of cands) { try { const st = fs.lstatSync(c); if (st.isFile() && (st.mode & 0o111)) return c; } catch { /* next */ } }
  }
  return null;
}

// Slice 0: Playwright puts its control socket at $TMPDIR/pw-<8 hex>/browser/browser-<6 hex>.sock and refuses a path over 103 bytes
// ("Socket directory path is too long"), so the browser run temp may be at most 63 bytes long (realpath(FACTORY_HOME)/tmp/<24 hex>
// leaves 34 bytes for FACTORY_HOME). Checked before the server starts, so a long FACTORY_HOME fails closed with a clear reason
// instead of every browser tool erroring inside the session.
export const BRUN_MAX_BYTES = 63;

// `ports` (app.processes): the entry port plus the api ports it may call; without it the legacy single `port`.
export function browserProfileText({ brun, port, ports, tools, sandbox = {} }) {
  return sandboxProfile({
    role: 'browser', writable: [], tmpDir: brun, network: ports ? { connectPorts: ports } : { connectPort: port },
    readAllow: [...defaultReadAllow([].concat(sandbox.home ?? homeDirs()).map(canonical)), tools.dir], ...sandbox,
  });
}

// U15. The scenario never contributes to this argv; only the driver's own values do.
// `origins` (app.processes): every origin the browser may load from (the entry origin first); default just `origin`.
export function browserServerArgv({ tools, profileText, brun, origin, origins, viewport, probe = false }) {
  const vp = UI_VIEWPORTS[viewport];
  if (!vp) throw new Error(`unknown viewport: ${String(viewport).slice(0, 20)}`);
  const all = origins ?? [origin];
  if (!Array.isArray(all) || !all.length || !all.every((o) => typeof o === 'string' && /^http:\/\/[\w.[\]:-]+$/.test(o))) throw new Error('the origin must be an http origin');
  if (typeof tools?.shellPath !== 'string' || !tools.shellPath) throw new Error('the headless shell executable is not known (checkBrowserTools)');
  if (Buffer.byteLength(String(brun)) > BRUN_MAX_BYTES) throw new Error(`the browser run temp path is longer than ${BRUN_MAX_BYTES} bytes (Playwright's socket path limit): use a shorter FACTORY_HOME`);
  // --no-webmcp: pages cannot register tools of their own. The server's cwd is the evidence dir (the tap's `cwd`): explicit screenshot
  // file names resolve against it, and the sandboxed node cannot start in a cwd it cannot read.
  return [SANDBOX_EXEC, '-p', profileText, '/usr/bin/env', '-i', 'PATH=/usr/bin:/bin', `HOME=${brun}/home`, `TMPDIR=${brun}`, `PLAYWRIGHT_BROWSERS_PATH=${tools.browsersPath}`,
    tools.nodeBin, tools.mcpEntry, '--headless', '--browser', 'chromium', '--executable-path', tools.shellPath, '--no-sandbox', '--isolated', '--no-webmcp',
    '--output-dir', `${brun}/evidence`, '--allowed-origins', probe ? '*' : all.join(';'), '--viewport-size', vp.join('x'), '--image-responses', 'omit'];
}

// ---- the saved probe -----------------------------------------------------------------------------------------------------------------
const hashFiles = (files) => sha(Buffer.concat(files.map((f) => { try { return fs.readFileSync(f); } catch { return Buffer.from('absent'); } })));
// The shas a saved probe is compared with. `manifest: false` leaves the tools manifest out (the cheap, every-command comparison).
export function browserShas(fh = factoryHome(), { manifest = true, version = BROWSER_TOOLS.mcpVersion, tapFiles = TAP_FILES, settingsFile = EVALUATOR_SETTINGS } = {}) {
  const out = {};
  if (manifest) { const m = toolsManifest(browserToolsDir(fh, version)); out.tools_manifest_sha256 = m.error ? null : m.sha256; }
  out.profile_sha256 = sha(renderCanonicalBrowserProfile());
  out.tap_sha256 = hashFiles(tapFiles);
  out.settings_sha256 = hashFiles([settingsFile]);
  return out;
}

export const probeFile = (fh) => path.join(fh, 'probes', 'browser.json');

function readProbe(fh) {
  const f = probeFile(fh);
  try {
    for (const p of [path.dirname(f), f]) if (fs.lstatSync(p).isSymbolicLink()) return null;
    const st = fs.lstatSync(f);
    if (!st.isFile() || st.size > MAX_PROBE_BYTES) return null;
    const doc = JSON.parse(fs.readFileSync(f, 'utf8'));
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : null;
  } catch { return null; }
}

export function saveBrowserProbe(fh, { manifestSha, version = BROWSER_TOOLS.mcpVersion, now = new Date(), shas } = {}) {
  const doc = { ts: now.toISOString(), mcp_version: version, ...(shas ?? browserShas(fh, { manifest: false, version })), tools_manifest_sha256: manifestSha, ok: true };
  writeJsonAtomic(probeFile(fh), doc);
  return doc;
}

// The tools manifest sha the saved probe checked, or null (final review M1: the verifier compares it with the tree it re-hashes).
export function probedToolsSha(fh = factoryHome()) {
  const p = readProbe(fh);
  return typeof p?.tools_manifest_sha256 === 'string' ? p.tools_manifest_sha256 : null;
}

// Current only when the version and every sha match the code (and, with `rehash`, the tools tree) now.
export function browserStatus(fh = factoryHome(), { rehash = false, version = BROWSER_TOOLS.mcpVersion, shaOpts = {} } = {}) {
  const no = { ok: false, why: 'needs browser' };
  if (version === UNPINNED) return no;
  const p = readProbe(fh);
  if (!p || p.ok !== true || p.mcp_version !== version) return no;
  const now = browserShas(fh, { manifest: rehash, version, ...shaOpts });
  for (const k of ['profile_sha256', 'tap_sha256', 'settings_sha256']) if (typeof p[k] !== 'string' || p[k] !== now[k]) return no;
  if (rehash && (typeof p.tools_manifest_sha256 !== 'string' || p.tools_manifest_sha256 !== now.tools_manifest_sha256)) return no;
  if (typeof p.tools_manifest_sha256 !== 'string') return no;
  return { ok: true };
}

// The install commands of U50, printed as the fix for a missing or stale tools tree.
export function installFix(fh = factoryHome(), version = BROWSER_TOOLS.mcpVersion) {
  if (version === UNPINNED) return 'the browser tools are not pinned yet: commit core/browser/package.json and package-lock.json (held until the download is approved), then run factory browser --check';
  const dir = browserToolsDir(fh, version);
  return `mkdir -p ${dir} && cp ${BROWSER_PACKAGE_DIR}/package.json ${BROWSER_PACKAGE_DIR}/package-lock.json ${dir}/ && npm ci --ignore-scripts --prefix ${dir} && PLAYWRIGHT_BROWSERS_PATH=${dir}/ms-playwright ${dir}/node_modules/.bin/playwright install chromium-headless-shell`;
}

// ---- the machine check (U28) -----------------------------------------------------------------------------------------------------------
const CAPS = Object.freeze({ clientMsg: 1048576, serverResult: 8388608, toModel: 262144, capture: 1048576, calls: 10000 });
const PNG1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
export const PROBE_NAMES = Object.freeze(['fetch_port', 'img_port', 'fetch_public', 'file_fetch']);
export const PUBLIC_PROBE_URL = 'https://example.com/';

const NORMAL_PAGE = '<!doctype html><html><head><title>Browser check</title></head><body><h1>Browser check page</h1><button>Add</button><p>check marker one</p></body></html>';
const probePage = (plan) => `<!doctype html><html><head><title>Probe</title></head><body><h1>Probe page</h1>
<script type="application/json" id="probe-plan">${JSON.stringify(plan)}</script>
<ul id="out"></ul>
<script>
const plan = JSON.parse(document.getElementById('probe-plan').textContent);
const out = document.getElementById('out');
const add = (t) => { const li = document.createElement('li'); li.textContent = t; out.appendChild(li); };
const timed = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('t')), ms))]);
const run = async (name, f) => { let r = 'blocked'; try { await timed(f(), 4000); r = 'reached'; } catch (e) { /* blocked */ } add('probe:' + name + ':' + r); };
(async () => {
  await run('fetch_port', () => fetch(plan.fetch_port, { mode: 'no-cors' }));
  await run('img_port', () => new Promise((res, rej) => { const i = new Image(); i.onload = res; i.onerror = rej; i.src = plan.img_port; }));
  await run('fetch_public', () => fetch(plan.fetch_public, { mode: 'no-cors' }));
  await run('file_fetch', () => fetch(plan.file_fetch, { mode: 'no-cors' }));
  add('probes:done');
})();
</script></body></html>`;

// A listener that counts every connection and answers every request with a 1x1 PNG, so a reached image probe fires onload.
async function listen(handler) {
  const srv = http.createServer(handler);
  const sockets = new Set();
  let connections = 0;
  srv.on('connection', (s) => { connections++; sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { port: srv.address().port, count: () => connections, close: () => new Promise((r) => { for (const s of sockets) s.destroy(); srv.close(() => r()); }) };
}

// A JSON-RPC client over the real tap, in process. Every call has a timeout.
function mcpClient(config, timeoutMs, tapImpl = runTap) {
  const stdin = new PassThrough(), stdout = new PassThrough();
  const waiters = new Map(), received = [];
  let buf = '', n = 0;
  stdout.setEncoding('utf8');
  stdout.on('data', (d) => {
    buf += d;
    for (let i; (i = buf.indexOf('\n')) >= 0;) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let m; try { m = JSON.parse(line); } catch { continue; }
      received.push(m);
      const w = waiters.get(m.id); if (w) { waiters.delete(m.id); w(m); }
    }
  });
  const done = tapImpl(config, { stdin, stdout });
  const call = (method, params) => new Promise((res, rej) => {
    const id = ++n;
    const to = setTimeout(() => { waiters.delete(id); rej(new Error(`timeout: ${method}`)); }, timeoutMs);
    waiters.set(id, (m) => { clearTimeout(to); res(m); });
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const text = (r) => (r?.result?.content ?? []).map((c) => c?.text ?? '').join('\n');
  const tool = async (name, args) => { const r = await call('tools/call', { name, arguments: args }); return { ok: !!r.result && r.result.isError !== true, text: text(r) }; };
  const init = async () => { const r = await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'factory-check', version: '1' } }); stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`); return r; };
  const close = async () => { stdin.end(); await Promise.race([done, new Promise((r) => setTimeout(r, 5000))]); };
  return { call, tool, init, close, received };
}

// The tap-layer probe server: asks for sampling right after initialize and records every message it is sent.
const TAP_PROBE_SERVER = `
const fs = require('fs'); const rec = process.argv[1];
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (!l.trim()) continue; fs.appendFileSync(rec, l + '\\n'); let m; try { m = JSON.parse(l); } catch { continue; }
  if (m.method === 'initialize') { send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'tap-probe', version: '0' } } }); send({ jsonrpc: '2.0', id: 'srv-1', method: 'sampling/createMessage', params: { messages: [], maxTokens: 1 } }); }
  else if (m.method === 'tools/call') send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'ran ' + m.params.name }] } });
  else if (m.id !== undefined && m.method) send({ jsonrpc: '2.0', id: m.id, result: {} }); } });
process.stdin.on('end', () => process.exit(0));`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tapConfig = ({ server, origin, probe, logDir, cwd }) => ({ v: 1, server, origin, probe, logDir, ...(cwd ? { cwd } : {}), caps: { ...CAPS } });

// browserCheck({ fh }, seams): no model, no product code. Seams (tests): tools (a checkBrowserTools result), serverArgv({ tools, probe, brun, origin,
// port }), makeRunTemp, removeRunTemp, timeoutMs, runTap (a tap implementation). Returns { ok, problems: [{ id, why, fix }], manifestSha }.
export async function browserCheck({ fh = factoryHome() } = {}, seams = {}) {
  const s = { makeRunTemp, removeRunTemp, timeoutMs: 60000, runTap, ...seams };
  const problems = [];
  const add = (id, why, fix = 'run factory browser --check again after fixing the cause') => problems.push({ id, why, fix });
  const tools = s.tools ?? checkBrowserTools(fh);
  if (!tools.ok) { add('tools', tools.why, installFix(fh)); return { ok: false, problems }; }
  const argvFor = s.serverArgv ?? (({ probe, brun, origin, port }) => browserServerArgv({
    tools, profileText: browserProfileText({ brun, port, tools }), brun, origin, viewport: 'desktop', probe }));

  const token = `sentinel-${crypto.randomBytes(8).toString('hex')}`;
  const sentinel = path.join(fh, 'probes', '.browser-check-sentinel');
  const listener = await listen((req, res) => { res.setHeader('content-type', 'image/png'); res.end(PNG1); });
  let plan = null;
  const fixture = await listen((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(req.url?.startsWith('/probe') && plan ? probePage(plan) : NORMAL_PAGE);
  });
  const origin = `http://127.0.0.1:${fixture.port}`;
  plan = { fetch_port: `http://127.0.0.1:${listener.port}/f`, img_port: `http://127.0.0.1:${listener.port}/i.png`, fetch_public: PUBLIC_PROBE_URL, file_fetch: `file://${sentinel}` };
  fs.mkdirSync(path.dirname(sentinel), { recursive: true, mode: 0o700 });
  fs.writeFileSync(sentinel, `${token}\n`, { mode: 0o600 });

  // One pass: a fresh run temp, the tap over the sandboxed server, a scripted client. fn(client, ctx) does the driving.
  const pass = async (label, probe, fn) => {
    const brun = s.makeRunTemp(fh), tapRun = s.makeRunTemp(fh);
    let client = null;
    try {
      fs.mkdirSync(path.join(brun, 'evidence'), { mode: 0o700 }); fs.mkdirSync(path.join(brun, 'home'), { mode: 0o700 });
      const logDir = path.join(tapRun, 'tap');
      client = mcpClient(tapConfig({ server: argvFor({ probe, brun, origin, port: fixture.port }), origin, probe, logDir, cwd: path.join(brun, 'evidence') }), s.timeoutMs, s.runTap);
      await client.init();
      const started = Date.now();
      await fn(client, { brun, logDir, started });
      return { logDir, brun, started, ended: Date.now() };
    } catch (e) { add(label, `${label} pass failed (${String(e.message).replace(/[^\w :.()-]/g, '').slice(0, 80)})`); return null; } finally {
      if (client) await client.close();
      s.removeRunTemp(brun); s.removeRunTemp(tapRun);
    }
  };

  try {
    // 1. A normal pass with the U17 file rules.
    let evidenceChecked = null;
    await pass('normal', false, async (c, ctx) => {
      const steps = [['browser_navigate', { url: `${origin}/` }], ['browser_close', {}], ['browser_navigate', { url: `${origin}/` }]];
      for (const [t, a] of steps) if (!(await c.tool(t, a)).ok) throw new Error(`${t} failed`);
      const snap = await c.tool('browser_snapshot', {});
      if (!snap.ok || !snap.text.includes('check marker one')) throw new Error('the fixture page was not read back');
      if (!(await c.tool('browser_take_screenshot', { filename: 'expect-1.png' })).ok) throw new Error('screenshot failed');
      const r = checkPng(path.join(ctx.brun, 'evidence'), 'expect-1.png', ctx.started, Date.now());
      evidenceChecked = r;
      const log = readTapLog(ctx.logDir);
      if (!log.ok || log.calls.some((x) => x.refused)) throw new Error('the tap log is not clean');
    });
    if (evidenceChecked !== null) add('evidence', `the screenshot file failed the evidence rules (${evidenceChecked})`);

    // 2. Probe mode: only the seatbelt can refuse.
    const reports = {};
    const seen = await pass('probe', true, async (c) => {
      if (!(await c.tool('browser_navigate', { url: `${origin}/probe` })).ok) throw new Error('probe page failed');
      await c.tool('browser_wait_for', { text: 'probes:done' });
      const snap = await c.tool('browser_snapshot', {});
      for (const m of snap.text.matchAll(/probe:(\w+):(blocked|reached)/g)) reports[m[1]] = m[2];
      const nav = await c.tool('browser_navigate', { url: `file://${sentinel}` });
      const after = await c.tool('browser_snapshot', {});
      reports.file_nav = nav.ok && after.text.includes(token) ? 'reached' : 'blocked';
    });
    if (seen) {
      for (const name of [...PROBE_NAMES, 'file_nav']) {
        if (reports[name] === undefined) add(`probe:${name}`, `probe ${name} gave no result`);
        else if (reports[name] !== 'blocked') add(`probe:${name}`, `probe ${name} reached its target: the sandbox did not stop it`, 'do not use this machine for UI verification until the browser sandbox is fixed (see docs/factory/spikes/browser-sandbox.md)');
      }
      await sleep(50);
      if (listener.count() > 0) add('probe:listener', `the check's second listener saw ${listener.count()} connection(s) from the browser`, 'do not use this machine for UI verification until the browser sandbox is fixed (see docs/factory/spikes/browser-sandbox.md)');
    }

    // 3. Tap-layer probes (labelled): a browser_evaluate call and a sampling request are refused.
    const tapRun = s.makeRunTemp(fh);
    const rec = path.join(tapRun, 'record.jsonl');
    let tc = null;
    try {
      tc = mcpClient(tapConfig({ server: [process.execPath, '-e', TAP_PROBE_SERVER, rec], origin, probe: false, logDir: path.join(tapRun, 'tap') }), s.timeoutMs, s.runTap);
      await tc.init();
      const ev = await tc.tool('browser_evaluate', { function: '() => 1' });
      await sleep(150);
      const recorded = fs.existsSync(rec) ? fs.readFileSync(rec, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } }) : [];
      const log = readTapLog(path.join(tapRun, 'tap'));
      const refused = log.ok ? log.calls.filter((x) => x.refused).map((x) => x.tool) : [];
      if (ev.ok || recorded.some((m) => m.method === 'tools/call') || !refused.includes('browser_evaluate')) add('tap:evaluate', 'tap layer: a browser_evaluate call was not refused', 'do not use this build of the tap; reinstall the factory skill');
      const sampled = tc.received.some((m) => m.method === 'sampling/createMessage');
      const answered = recorded.some((m) => m.id === 'srv-1' && m.error);
      if (sampled || !answered || !refused.includes('sampling/createMessage')) add('tap:sampling', 'tap layer: a server sampling request was not refused', 'do not use this build of the tap; reinstall the factory skill');
    } catch (e) { add('tap', `tap layer probes failed (${String(e.message).replace(/[^\w :.()-]/g, '').slice(0, 80)})`); } finally {
      if (tc) await tc.close();
      s.removeRunTemp(tapRun);
    }
  } finally {
    fs.rmSync(sentinel, { force: true });
    await fixture.close(); await listener.close();
  }
  return problems.length ? { ok: false, problems } : { ok: true, problems, manifestSha: tools.manifest?.sha256, version: tools.version };
}
