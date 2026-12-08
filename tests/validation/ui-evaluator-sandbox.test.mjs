// ui evaluator sandbox: the app role is byte-identical to the stored golden, the browser role's mach/network/IPC rules.
// Real-sandbox confinement of node and Chromium needs the measured constants (gate G-A) and is not in this file.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REPO } from './helpers.mjs';

const S = await import(path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts', 'lib', 'sandbox.mjs'));
const GOLDEN = path.join(REPO, 'tests', 'fixtures', 'sandbox', 'app-profile-golden.json');

// Every environment-dependent input is injected; paths are replaced by <ROOT> so the golden is machine independent.
function rig(t) {
  const root = fs.realpathSync(fs.mkdtempSync('/tmp/ui-sbx-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mk = (...p) => { const d = path.join(root, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
  const r = { root, home: mk('home'), fh: mk('fh'), tools: mk('tools'), wt: mk('fh', 'work', 'wt'), caseDir: mk('fh', 'work', 'case'), tmp: mk('fh', 'tmp', 't1') };
  mk('nodepfx', 'bin'); fs.writeFileSync(path.join(root, 'nodepfx', 'bin', 'node'), '');
  r.common = { home: r.home, factoryHome: r.fh, readAllow: [r.tools], nodePaths: [path.join(root, 'nodepfx', 'bin', 'node')], userTemps: [path.join(root, 'ut0'), path.join(root, 'ut1')] };
  r.norm = (s) => s.split(root).join('<ROOT>');
  return r;
}

test('app role golden: api, setup and cli profiles are byte-identical to the stored text', (t) => {
  const r = rig(t);
  const got = {
    api: S.sandboxProfile({ ...r.common, writable: [r.wt], tmpDir: r.tmp, network: { localhostPort: 3111 } }),
    setup: S.sandboxProfile({ ...r.common, writable: [r.wt], tmpDir: r.tmp, network: 'registries' }),
    cli: S.sandboxProfile({ ...r.common, writable: [r.caseDir], readOnly: [r.wt], tmpDir: r.tmp, network: 'none' }),
  };
  const text = Object.fromEntries(Object.entries(got).map(([k, v]) => [k, r.norm(v)]));
  if (process.env.UPDATE_SANDBOX_GOLDEN === '1') {
    // final review M10: never rewrite the golden under CI, where a stray variable would silently accept a widened profile
    assert.ok(!process.env.CI, 'UPDATE_SANDBOX_GOLDEN is refused under CI: update the golden locally and review the diff');
    fs.writeFileSync(GOLDEN, `${JSON.stringify(text, null, 2)}\n`);
  }
  const golden = JSON.parse(fs.readFileSync(GOLDEN, 'utf8'));
  for (const k of Object.keys(golden)) assert.equal(text[k], golden[k], `${k} profile changed`);
  assert.equal(S.sandboxProfile({ ...r.common, role: 'app', writable: [r.wt], tmpDir: r.tmp, network: 'registries' }), got.setup);
});

const browser = (r, extra = {}) => S.sandboxProfile({ ...r.common, role: 'browser', writable: [], tmpDir: r.tmp, network: { connectPort: 40123 }, ...extra });

test('browser role: connectPort is outbound only, unix sockets only in the run temp', (t) => {
  const r = rig(t);
  const p = browser(r);
  assert.match(p, /\(allow network-outbound \(remote ip "localhost:40123"\)\)/);
  assert.doesNotMatch(p, /network-inbound/);
  assert.doesNotMatch(p, /network-bind[^\n]*\(local ip/);
  // every unix-socket ALLOW is confined to the run temp (the last line is the Docker-socket DENY, which grants nothing)
  for (const l of p.split('\n').filter((x) => /^\(allow[^\n]*unix-socket/.test(x))) assert.ok(l.includes(`(subpath "${r.tmp}")`), l);
  assert.match(p.trim().split('\n').at(-1), /^\(deny network-outbound \(remote unix-socket \(path-literal "\/private\/var\/run\/docker\.sock"\)\)/);
  assert.match(p, /\(deny ipc-posix-shm\*\)/);
});

test('browser role refuses other network forms; app refuses connectPort; unknown role throws', (t) => {
  const r = rig(t);
  for (const network of ['none', 'registries', { localhostPort: 3000 }, undefined, { connectPort: 0 }, { connectPort: 1, localhostPort: 2 }]) {
    assert.throws(() => browser(r, { network }), /connectPort|browser role/, JSON.stringify(network));
  }
  assert.throws(() => S.sandboxProfile({ ...r.common, writable: [r.wt], tmpDir: r.tmp, network: { connectPort: 4000 } }), /browser role only/);
  assert.throws(() => S.sandboxProfile({ ...r.common, role: 'root', network: 'none' }), /unknown sandbox role/);
});

test('browser role mach list: exact names only, nothing forbidden in either direction; placeholders fail closed', (t) => {
  const r = rig(t);
  const p = browser(r);
  for (const n of S.BROWSER_MACH_ALLOW) assert.ok(p.includes(`(global-name "${n}")`), n);
  const prefixes = [...p.matchAll(/global-name-prefix "([^"]*)"/g)].map((m) => m[1]);
  assert.deepEqual(prefixes.sort(), [...S.BROWSER_MACH_PREFIXES].sort());
  const F = S.BROWSER_MACH_FORBIDDEN;
  const allowed = [...S.MACH_ALLOW, ...S.BROWSER_MACH_ALLOW];
  for (const a of allowed) {
    assert.ok(!F.names.some((n) => a === n || a.startsWith(n)), `${a} is forbidden`);
    assert.ok(!F.prefixes.some((n) => a.startsWith(n)), `${a} is under a forbidden prefix`);
  }
  for (const pre of S.BROWSER_MACH_PREFIXES) {
    assert.ok(![...F.names, ...F.prefixes].some((f) => f.startsWith(pre) || pre.startsWith(f)), `prefix ${pre} covers a forbidden name`);
  }
  // Measured in Slice 0 (docs/factory/spikes/browser-sandbox.md): no browser-only names, one rendezvous prefix, IPC denied.
  assert.deepEqual([...S.BROWSER_MACH_ALLOW], []);
  assert.deepEqual([...S.BROWSER_MACH_PREFIXES], ['org.chromium.Chromium.MachPortRendezvousServer.']);
  assert.ok(p.includes('(global-name-prefix "org.chromium.Chromium.MachPortRendezvousServer.")'));
  assert.deepEqual({ ...S.BROWSER_IPC }, { shm: 'deny', sem: 'deny' });
});

test('browser role keeps the default toolchain read list when given defaultReadAllow plus the tools dir', (t) => {
  const r = rig(t);
  const nvm = path.join(r.home, '.nvm'); fs.mkdirSync(nvm);
  const toolsDir = r.tools;
  const p = browser(r, { readAllow: [...S.defaultReadAllow([r.home]), toolsDir] });
  assert.ok(p.includes(`(subpath "${nvm}")`));
  assert.ok(p.includes(`(subpath "${toolsDir}")`));
  assert.deepEqual(S.defaultReadAllow(['/h']), S.TOOLCHAIN_PATHS.map((x) => `/h/${x}`));
});

test('renderCanonicalBrowserProfile is stable and holds no real path', () => {
  const a = S.renderCanonicalBrowserProfile(), b = S.renderCanonicalBrowserProfile();
  assert.equal(a, b);
  assert.match(a, /localhost:40000/);
  assert.ok(!a.includes(os.homedir()), 'no real home in the canonical text');
  assert.doesNotMatch(a, /browser-canon-/);
});
