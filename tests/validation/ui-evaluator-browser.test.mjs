// ui evaluator browser tooling: tools manifest, install check, server argv, saved probe, the machine self-test (fake MCP server, no real
// browser) and `factory browser --check`. Held for gate G-A: a real run against the pinned Playwright MCP and Chromium.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { REPO } from './helpers.mjs';
import { world } from './factory-world.mjs';

const CORE = path.join(REPO, 'skills', 'delivery-orchestrator', 'core');
const B = await import(path.join(CORE, 'scripts', 'lib', 'browser.mjs'));
const S = await import(path.join(CORE, 'scripts', 'lib', 'sandbox.mjs'));
const FAKE = path.join(REPO, 'tests', 'fixtures', 'fake-browser-mcp', 'server.mjs');

const tmp = (t) => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ui-browser-'))); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const put = (file, text, mode = 0o644) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode }); fs.chmodSync(file, mode); };

// A pinned lockfile and an installed tools tree for version 1.2.3.
function install(t, { version = '1.2.3', installed = version, shell = true } = {}) {
  const fh = tmp(t);
  const lockfile = path.join(fh, 'lock.json');
  put(lockfile, JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/@playwright/mcp': { version } } }));
  const dir = path.join(fh, 'tools', 'browser', version);
  const mcp = path.join(dir, 'node_modules', '@playwright', 'mcp');
  put(path.join(mcp, 'package.json'), JSON.stringify({ name: '@playwright/mcp', version: installed, bin: { 'mcp-server-playwright': 'cli.js' } }));
  put(path.join(mcp, 'cli.js'), '// cli\n');
  put(path.join(dir, 'node_modules', 'playwright-core', 'cli.js'), '// pw\n');
  fs.mkdirSync(path.join(dir, 'node_modules', '.bin'), { recursive: true });
  fs.symlinkSync('../playwright-core/cli.js', path.join(dir, 'node_modules', '.bin', 'playwright'));
  if (shell) put(path.join(dir, 'ms-playwright', 'chromium_headless_shell-1200', 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell'), 'bin', 0o755);
  return { fh, dir, lockfile, mcp };
}

test('toolsManifest: stable, a changed byte changes the sha, in-tree symlinks are fine, outside ones and writable dirs are errors', (t) => {
  const { dir } = install(t);
  const a = B.toolsManifest(dir), b = B.toolsManifest(dir);
  assert.ok(a.sha256 && a.entries.length > 3);
  assert.equal(a.sha256, b.sha256);
  assert.deepEqual(a.entries, [...a.entries].sort((x, y) => (x[0] < y[0] ? -1 : 1)));
  assert.ok(a.entries.some((e) => e[1] === '->' && e[0].endsWith('.bin/playwright')));
  const f = path.join(dir, 'node_modules', 'playwright-core', 'cli.js');
  fs.writeFileSync(f, '// pX\n');
  assert.notEqual(B.toolsManifest(dir).sha256, a.sha256);
  fs.writeFileSync(f, '// pw\n');
  assert.equal(B.toolsManifest(dir).sha256, a.sha256);
  fs.symlinkSync('/etc', path.join(dir, 'escape'));
  assert.match(B.toolsManifest(dir).error, /leaves the tools tree/);
  fs.rmSync(path.join(dir, 'escape'));
  fs.symlinkSync('missing-target', path.join(dir, 'dangling'));
  assert.match(B.toolsManifest(dir).error, /dangling/);
  fs.rmSync(path.join(dir, 'dangling'));
  fs.chmodSync(path.join(dir, 'node_modules'), 0o775);
  assert.match(B.toolsManifest(dir).error, /writable/);
  fs.chmodSync(path.join(dir, 'node_modules'), 0o755);
  assert.equal(B.toolsManifest(dir).sha256, a.sha256);
  fs.chmodSync(f, 0o666);
  assert.match(B.toolsManifest(dir).error, /writable/);
  assert.ok(B.toolsManifest(path.join(dir, 'nope')).error);
});

test('checkBrowserTools: ok with the lockfile version; mismatch, missing browser and unpinned fail with a reason', (t) => {
  const ok = install(t);
  const r = B.checkBrowserTools(ok.fh, { lockfile: ok.lockfile });
  assert.equal(r.ok, true);
  assert.equal(r.dir, ok.dir);
  assert.equal(r.nodeBin, process.execPath);
  assert.equal(r.mcpEntry, path.join(ok.mcp, 'cli.js'));
  assert.equal(r.browsersPath, path.join(ok.dir, 'ms-playwright'));
  assert.equal(r.shellPath, path.join(ok.dir, 'ms-playwright', 'chromium_headless_shell-1200', 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell'));
  assert.ok(r.manifest.sha256);
  const bad = install(t, { installed: '1.2.4' });
  const m = B.checkBrowserTools(bad.fh, { lockfile: bad.lockfile });
  assert.equal(m.ok, false); assert.match(m.why, /1\.2\.4.*pins 1\.2\.3/);
  const noShell = install(t, { shell: false });
  assert.match(B.checkBrowserTools(noShell.fh, { lockfile: noShell.lockfile }).why, /not installed/);
  const noExe = install(t, { shell: false });
  fs.mkdirSync(path.join(noExe.dir, 'ms-playwright', 'chromium_headless_shell-1200'), { recursive: true });
  assert.match(B.checkBrowserTools(noExe.fh, { lockfile: noExe.lockfile }).why, /executable is missing/);
  assert.match(B.checkBrowserTools(tmp(t), { lockfile: ok.lockfile }).why, /not installed/);
  assert.match(B.checkBrowserTools(ok.fh, { lockfile: path.join(ok.fh, 'missing.json') }).why, /not pinned/);
  fs.chmodSync(path.join(ok.mcp, 'cli.js'), 0o666);
  assert.match(B.checkBrowserTools(ok.fh, { lockfile: ok.lockfile }).why, /not trusted/);
});

test('placeholders fail closed: no lockfile is committed, so the version is unpinned and the status is needs browser', (t) => {
  assert.equal(B.BROWSER_TOOLS.mcpPackage, '@playwright/mcp');
  assert.equal(B.BROWSER_TOOLS.browser, 'chrome-headless-shell');
  assert.equal(B.BROWSER_TOOLS.mcpVersion, fs.existsSync(B.BROWSER_LOCKFILE) ? B.readLockVersion() : 'unpinned');
  if (B.BROWSER_TOOLS.mcpVersion === 'unpinned') {
    const fh = tmp(t);
    assert.deepEqual(B.browserStatus(fh), { ok: false, why: 'needs browser' });
    assert.equal(B.checkBrowserTools(fh).ok, false);
    assert.match(B.installFix(fh), /not pinned/);
  }
  assert.equal(B.readLockVersion('/nonexistent/lock.json'), 'unpinned');
});

test('browserServerArgv: inline -p profile, env -i, evidence dir and origin from the driver only; * only in probe mode', () => {
  const tools = { nodeBin: '/n/node', mcpEntry: '/t/cli.js', browsersPath: '/t/ms-playwright', shellPath: '/t/ms-playwright/s/chrome-headless-shell' };
  const a = B.browserServerArgv({ tools, profileText: '(version 1)\n', brun: '/b/run', origin: 'http://127.0.0.1:4100', viewport: 'mobile' });
  assert.deepEqual(a.slice(0, 6), ['/usr/bin/sandbox-exec', '-p', '(version 1)\n', '/usr/bin/env', '-i', 'PATH=/usr/bin:/bin']);
  assert.ok(!a.includes('-f'));
  assert.ok(a.includes('HOME=/b/run/home') && a.includes('TMPDIR=/b/run') && a.includes('PLAYWRIGHT_BROWSERS_PATH=/t/ms-playwright'));
  const at = (flag) => a[a.indexOf(flag) + 1];
  assert.equal(at('--output-dir'), '/b/run/evidence');
  assert.equal(at('--allowed-origins'), 'http://127.0.0.1:4100');
  assert.equal(at('--viewport-size'), '390x844');
  assert.equal(at('--image-responses'), 'omit');
  assert.equal(at('--executable-path'), '/t/ms-playwright/s/chrome-headless-shell');
  assert.equal(at('--browser'), 'chromium');
  for (const f of ['--headless', '--isolated', '--no-sandbox', '--no-webmcp']) assert.ok(a.includes(f), f);
  // Slice 0: no headless shell path, or a run temp too long for Playwright's socket, fails closed before the server starts.
  assert.throws(() => B.browserServerArgv({ tools: { ...tools, shellPath: undefined }, profileText: 'x', brun: '/b', origin: 'http://127.0.0.1:1', viewport: 'desktop' }), /headless shell/);
  assert.throws(() => B.browserServerArgv({ tools, profileText: 'x', brun: `/${'r'.repeat(B.BRUN_MAX_BYTES)}`, origin: 'http://127.0.0.1:1', viewport: 'desktop' }), /longer than 63 bytes/);
  assert.ok(B.browserServerArgv({ tools, profileText: 'x', brun: `/${'r'.repeat(B.BRUN_MAX_BYTES - 1)}`, origin: 'http://127.0.0.1:1', viewport: 'desktop' }));
  const p = B.browserServerArgv({ tools, profileText: 'x', brun: '/b', origin: 'http://127.0.0.1:1', viewport: 'desktop', probe: true });
  assert.equal(p[p.indexOf('--allowed-origins') + 1], '*');
  assert.equal(p[p.indexOf('--viewport-size') + 1], '1280x800');
  assert.throws(() => B.browserServerArgv({ tools, profileText: 'x', brun: '/b', origin: 'http://127.0.0.1:1', viewport: 'huge' }), /viewport/);
  assert.throws(() => B.browserServerArgv({ tools, profileText: 'x', brun: '/b', origin: 'http://x.test --evil', viewport: 'desktop' }), /origin/);
  assert.equal(a.filter((x) => x === '--allowed-origins').length, 1);
});

test('browserProfileText builds the browser role profile with the tools dir readable and only the run temp writable', (t) => {
  const root = tmp(t);
  const fh = path.join(root, 'fh'), home = path.join(root, 'home'), tools = path.join(fh, 'tools', 'x');
  for (const d of [fh, home, tools, path.join(fh, 'tmp', 'b1'), path.join(home, '.nvm')]) fs.mkdirSync(d, { recursive: true });
  fs.mkdirSync(path.join(root, 'np', 'bin'), { recursive: true }); fs.writeFileSync(path.join(root, 'np', 'bin', 'node'), '');
  const brun = path.join(fh, 'tmp', 'b1');
  const text = B.browserProfileText({ brun, port: 41234, tools: { dir: tools }, sandbox: { home, factoryHome: fh, userTemps: [path.join(root, 'ut')], nodePaths: [path.join(root, 'np', 'bin', 'node')] } });
  assert.match(text, /localhost:41234/);
  assert.ok(text.includes(`(subpath "${tools}")`));
  assert.ok(text.includes(`(subpath "${path.join(home, '.nvm')}")`), 'default toolchain dirs are kept');
  assert.equal([...text.matchAll(/\(allow file-read\* file-write\* ([^\n]*)\)/g)].map((m) => m[1]).join('|'), `(subpath "${brun}")`);
});

// ---- the saved probe ----
function probed(t, extra = {}) {
  const i = install(t);
  const m = B.toolsManifest(i.dir);
  B.saveBrowserProbe(i.fh, { manifestSha: m.sha256, version: '1.2.3' });
  return { ...i, m, ...extra };
}
const probePath = (fh) => path.join(fh, 'probes', 'browser.json');
const status = (fh, o = {}) => B.browserStatus(fh, { version: '1.2.3', ...o });
const edit = (fh, fn) => { const p = probePath(fh); const d = JSON.parse(fs.readFileSync(p, 'utf8')); fn(d); fs.writeFileSync(p, JSON.stringify(d)); };

test('browserStatus: true when current; false for missing, stale shas, wrong version, ok false, symlink, oversize', (t) => {
  assert.deepEqual(status(tmp(t)), { ok: false, why: 'needs browser' });
  const p = probed(t);
  assert.deepEqual(status(p.fh), { ok: true });
  const doc = JSON.parse(fs.readFileSync(probePath(p.fh), 'utf8'));
  assert.deepEqual(Object.keys(doc).sort(), ['mcp_version', 'ok', 'profile_sha256', 'settings_sha256', 'tap_sha256', 'tools_manifest_sha256', 'ts']);
  for (const k of ['profile_sha256', 'tap_sha256', 'settings_sha256', 'mcp_version']) {
    const q = probed(t);
    edit(q.fh, (d) => { d[k] = 'stale'; });
    assert.equal(status(q.fh).ok, false, k);
  }
  const ko = probed(t); edit(ko.fh, (d) => { d.ok = false; });
  assert.equal(status(ko.fh).ok, false);
  const sym = probed(t);
  fs.renameSync(probePath(sym.fh), path.join(sym.fh, 'real.json')); fs.symlinkSync(path.join(sym.fh, 'real.json'), probePath(sym.fh));
  assert.equal(status(sym.fh).ok, false);
  const big = probed(t); edit(big.fh, (d) => { d.pad = 'x'.repeat(70 * 1024); });
  assert.equal(status(big.fh).ok, false);
  const gar = probed(t); fs.writeFileSync(probePath(gar.fh), '{not json');
  assert.equal(status(gar.fh).ok, false);
});

test('probedToolsSha: the saved probe\'s tools manifest sha, or null (final review M1)', (t) => {
  assert.equal(B.probedToolsSha(tmp(t)), null);
  const p = probed(t);
  assert.equal(B.probedToolsSha(p.fh), JSON.parse(fs.readFileSync(probePath(p.fh), 'utf8')).tools_manifest_sha256);
  edit(p.fh, (d) => { d.tools_manifest_sha256 = 7; });
  assert.equal(B.probedToolsSha(p.fh), null);
});

test('browserStatus: a changed tools tree is seen only with rehash', (t) => {
  const p = probed(t);
  fs.writeFileSync(path.join(p.mcp, 'cli.js'), '// tampered\n');
  assert.equal(status(p.fh).ok, true, 'Slice 1 checks the manifest at factory browser --check only');
  assert.deepEqual(status(p.fh, { rehash: true }), { ok: false, why: 'needs browser' });
  const q = probed(t);
  assert.equal(status(q.fh, { rehash: true }).ok, true);
});

// ---- the machine self-test, against the fake MCP server ----
const fakeSeams = (t, { chromium = 'blocked', extra = {} } = {}) => {
  const fh = tmp(t);
  return { fh, seams: {
    tools: { ok: true, manifest: { sha256: 'm'.repeat(64) }, version: '9.9.9' },
    serverArgv: ({ brun }) => [process.execPath, FAKE, '--output-dir', path.join(brun, 'evidence'), '--chromium', chromium],
    timeoutMs: 20000, ...extra } };
};
const leftoverTemps = (fh) => { try { return fs.readdirSync(path.join(fh, 'tmp')); } catch { return []; } };

test('browserCheck passes when every probe reports blocked and the listener saw nothing; run temps are removed', async (t) => {
  const { fh, seams } = fakeSeams(t);
  const r = await B.browserCheck({ fh }, seams);
  assert.deepEqual(r.problems, []);
  assert.equal(r.ok, true);
  assert.equal(r.manifestSha, 'm'.repeat(64));
  assert.deepEqual(leftoverTemps(fh), []);
  assert.equal(fs.existsSync(path.join(fh, 'probes', '.browser-check-sentinel')), false);
  assert.equal(fs.existsSync(path.join(fh, 'probes', 'browser.json')), false, 'the check itself saves nothing; the command does');
});

for (const name of ['fetch_port', 'img_port', 'fetch_public', 'file_fetch', 'file_nav']) {
  test(`browserCheck fails when probe ${name} reports reached`, async (t) => {
    const { fh, seams } = fakeSeams(t, { chromium: `leak:${name}` });
    const r = await B.browserCheck({ fh }, seams);
    assert.equal(r.ok, false);
    assert.ok(r.problems.some((p) => p.id === `probe:${name}`), JSON.stringify(r.problems));
    assert.ok(r.problems.every((p) => p.why && p.fix));
    if (name.endsWith('port')) assert.ok(r.problems.some((p) => p.id === 'probe:listener'), 'the listener saw the connection');
  });
}

test('browserCheck fails when the tap lets browser_evaluate through, and when the tools are not ready', async (t) => {
  // A tap that forwards everything: the confinement probes at the tap layer must notice.
  const leaky = (config, { stdin, stdout }) => new Promise((resolve) => {
    const child = spawn(config.server[0], config.server.slice(1), { stdio: ['pipe', 'pipe', 'ignore'] });
    stdin.pipe(child.stdin); child.stdout.pipe(stdout);
    child.on('exit', () => resolve(0)); stdin.on('end', () => child.kill());
  });
  const { fh, seams } = fakeSeams(t, { extra: { runTap: leaky } });
  const r = await B.browserCheck({ fh }, { ...seams, tools: { ok: true, manifest: { sha256: 'x' }, version: '9.9.9' }, serverArgv: ({ brun }) => [process.execPath, FAKE, '--output-dir', path.join(brun, 'evidence')] });
  assert.equal(r.ok, false);
  assert.ok(r.problems.some((p) => p.id === 'tap:evaluate'), JSON.stringify(r.problems));
  const none = await B.browserCheck({ fh: tmp(t) }, { tools: { ok: false, why: 'the browser tools are not installed (x 1)' } });
  assert.equal(none.ok, false);
  assert.equal(none.problems[0].id, 'tools');
  assert.match(none.problems[0].fix, /npm ci|not pinned/);
});

// ---- factory browser --check ----
test('factory browser --check: ok prints one line and saves the probe; not ready prints a fix per problem and exits 1', (t) => {
  const w = world(t);
  const run = (cfg) => w.factory(['browser', '--check'], { FACTORY_TEST: JSON.stringify({ browserCheck: cfg }) });
  const bad = run({ ok: false, problems: [{ id: 'tools', why: 'the browser tools are not installed', fix: 'npm ci x' }, { id: 'probe:fetch_port', why: 'probe reached', fix: 'fix the sandbox' }] });
  assert.equal(bad.code, 1);
  assert.deepEqual(bad.out.trim().split('\n'), ['browser: not ready', 'problem: the browser tools are not installed', 'fix: npm ci x', 'problem: probe reached', 'fix: fix the sandbox']);
  assert.equal(fs.existsSync(path.join(w.fhome, 'probes', 'browser.json')), false);
  const ok = run({ ok: true, version: '9.9.9' });
  assert.equal(ok.code, 0);
  assert.equal(ok.out.trim(), 'browser: ok (mcp 9.9.9)');
  const saved = JSON.parse(fs.readFileSync(path.join(w.fhome, 'probes', 'browser.json'), 'utf8'));
  assert.equal(saved.ok, true); assert.equal(saved.mcp_version, '9.9.9'); assert.equal(saved.tools_manifest_sha256, 'a'.repeat(64));
  assert.ok(saved.profile_sha256 && saved.tap_sha256 && saved.settings_sha256 && saved.ts);
  const noflag = w.factory(['browser']);
  assert.equal(noflag.code, 1); assert.match(noflag.out, /refused/);
});

test('factory browser --check with no tools installed (real check, unpinned placeholder) is not ready with an install fix and exit 1', (t) => {
  const w = world(t);
  const r = w.factory(['browser', '--check']);
  assert.equal(r.code, 1);
  assert.match(r.out, /^browser: not ready\nproblem: /);
  assert.equal((r.out.match(/^fix: /gm) || []).length, 1);
});

test('the sandbox placeholders in use are the fail-closed ones', () => {
  assert.deepEqual([...S.BROWSER_MACH_ALLOW], []);
});
