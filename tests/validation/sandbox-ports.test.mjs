// Phase 1c Task 2: the multi-port network forms ({ localhostPorts: { bind, connect } } for app processes, { connectPorts } for the
// browser role) and the explicit Docker-socket denies. Profile-text tests always run; the real-enforcement tests run sandboxed node
// probes and are skipped ONLY when sandboxAvailable() is false (non-macOS, or a nested sandbox where sandbox_apply fails).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO } from './helpers.mjs';

const S = await import(path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts', 'lib', 'sandbox.mjs'));

const AVAIL = S.sandboxAvailable();
const SKIP = AVAIL.ok ? false : `real sandbox unavailable here (${AVAIL.reason}); only the profile-text tests ran`;
if (SKIP) console.log(`# sandbox-ports: SKIPPING real-sandbox tests: ${SKIP}`);

// Every environment-dependent input is injected (as in ui-evaluator-sandbox.test.mjs).
function rig(t) {
  const root = fs.realpathSync(fs.mkdtempSync('/tmp/sbx-ports-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mk = (...p) => { const d = path.join(root, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
  const r = { root, home: mk('home'), fh: mk('fh'), tools: mk('tools'), wt: mk('fh', 'work', 'wt'), tmp: mk('fh', 'tmp', 't1') };
  mk('nodepfx', 'bin'); fs.writeFileSync(path.join(root, 'nodepfx', 'bin', 'node'), '');
  r.common = { home: r.home, factoryHome: r.fh, readAllow: [r.tools], nodePaths: [path.join(root, 'nodepfx', 'bin', 'node')], userTemps: [path.join(root, 'ut0'), path.join(root, 'ut1')] };
  return r;
}
const app = (r, network) => S.sandboxProfile({ ...r.common, writable: [r.wt], tmpDir: r.tmp, network });
const browser = (r, network) => S.sandboxProfile({ ...r.common, role: 'browser', writable: [], tmpDir: r.tmp, network });
// Every network rule line of a profile (allow/deny network*), in order.
const netLines = (p) => p.split('\n').filter((l) => /^\((allow|deny) network/.test(l));
const DOCKER_NET = (home) => `(deny network-outbound (remote unix-socket (path-literal "/private/var/run/docker.sock")) (remote unix-socket (path-literal "/var/run/docker.sock")) (remote unix-socket (path-literal "${home}/.docker/run/docker.sock")) (remote unix-socket (subpath "${home}/.docker")) (remote unix-socket (subpath "${home}/.orbstack/run")) (remote unix-socket (subpath "${home}/Library/Containers/com.docker.docker")))`;

// ---- profile text: localhostPorts ---------------------------------------------------------------------------------------------
test('localhostPorts renders one outbound rule per connect port and one bind/inbound rule per bind port, nothing else', (t) => {
  const r = rig(t);
  const p = app(r, { localhostPorts: { bind: [4100], connect: [4200, 4300] } });
  assert.deepEqual(netLines(p), ['(deny network*)',
    '(allow network-outbound (remote ip "localhost:4200"))', '(allow network-outbound (remote ip "localhost:4300"))',
    '(allow network-bind network-inbound (local ip "localhost:4100"))', DOCKER_NET(r.home)]);
  assert.doesNotMatch(p, /mDNSResponder|\*:443|\*:80|unix-socket \(subpath "\/tmp|allow network[^\n]*unix-socket/);
  // bind-only and connect-only are both valid
  assert.deepEqual(netLines(app(r, { localhostPorts: { bind: [4100], connect: [] } })), ['(deny network*)',
    '(allow network-bind network-inbound (local ip "localhost:4100"))', DOCKER_NET(r.home)]);
  assert.deepEqual(netLines(app(r, { localhostPorts: { bind: [], connect: [4200] } })), ['(deny network*)',
    '(allow network-outbound (remote ip "localhost:4200"))', DOCKER_NET(r.home)]);
  // the same port may appear in both lists (a process that also calls itself)
  assert.deepEqual(netLines(app(r, { localhostPorts: { bind: [4100], connect: [4100] } })), netLines(app(r, { localhostPort: 4100 })));
});

test('localhostPorts validation: ports 1-65535 integers, no duplicates, not both empty, exactly bind+connect, not with localhostPort', (t) => {
  const r = rig(t);
  const bad = [
    { localhostPorts: { bind: [0], connect: [] } }, { localhostPorts: { bind: [], connect: [65536] } }, { localhostPorts: { bind: ['80'], connect: [] } },
    { localhostPorts: { bind: [1.5], connect: [] } }, { localhostPorts: { bind: [], connect: [-1] } }, { localhostPorts: { bind: [], connect: [NaN] } },
    { localhostPorts: { bind: [4000, 4000], connect: [] } }, { localhostPorts: { bind: [], connect: [5, 6, 5] } },
    { localhostPorts: { bind: [], connect: [] } }, { localhostPorts: { bind: [1] } }, { localhostPorts: { connect: [1] } },
    { localhostPorts: { bind: [1], connect: [2], extra: [3] } }, { localhostPorts: { bind: 1, connect: [] } }, { localhostPorts: [1, 2] },
    { localhostPorts: null }, { localhostPorts: { bind: [1], connect: [2] }, extra: 1 },
  ];
  for (const network of bad) assert.throws(() => app(r, network), /localhostPorts/, JSON.stringify(network));
  assert.throws(() => app(r, { localhostPorts: { bind: [1], connect: [2] }, localhostPort: 3 }), /localhostPorts and localhostPort cannot be combined/);
  assert.throws(() => app(r, { localhostPorts: { bind: [4000, 4000], connect: [] } }), /duplicate/);
  assert.throws(() => app(r, { localhostPorts: { bind: [], connect: [] } }), /at least one/);
  assert.throws(() => app(r, { localhostPorts: { bind: [], connect: [70000] } }), /integers 1-65535/);
});

// ---- profile text: connectPorts (browser role) ---------------------------------------------------------------------------------
test('connectPorts (browser role) renders one outbound rule per port plus the run-temp unix sockets; connectPort equals connectPorts: [p]', (t) => {
  const r = rig(t);
  const T = JSON.stringify(r.tmp);
  assert.deepEqual(netLines(browser(r, { connectPorts: [40123, 40124] })), ['(deny network*)',
    '(allow network-outbound (remote ip "localhost:40123"))', '(allow network-outbound (remote ip "localhost:40124"))',
    `(allow network-bind (local unix-socket (subpath ${T})))`, `(allow network-outbound (remote unix-socket (subpath ${T})))`, DOCKER_NET(r.home)]);
  assert.equal(browser(r, { connectPorts: [40123] }), browser(r, { connectPort: 40123 }));
  assert.doesNotMatch(browser(r, { connectPorts: [40123, 40124] }), /network-inbound|network-bind[^\n]*\(local ip/);
});

test('connectPorts validation; non-browser roles reject connectPorts; the browser role rejects localhostPorts', (t) => {
  const r = rig(t);
  for (const network of [{ connectPorts: [] }, { connectPorts: [0] }, { connectPorts: [65536] }, { connectPorts: ['80'] }, { connectPorts: [1, 1] },
    { connectPorts: 80 }, { connectPorts: [1], connectPort: 1 }, { connectPorts: [1], extra: 1 }, { localhostPorts: { bind: [1], connect: [2] } }]) {
    assert.throws(() => browser(r, network), /connectPort|browser role/, JSON.stringify(network));
  }
  assert.throws(() => browser(r, { connectPorts: [1, 1] }), /duplicate/);
  assert.throws(() => app(r, { connectPorts: [4000] }), /browser role only/);
  assert.throws(() => app(r, { connectPorts: [4000], localhostPort: 3 }), /browser role only/);
});

// ---- profile text: Docker socket denies -------------------------------------------------------------------------------------------
test('every profile denies reads of and connects to /var/run/docker.sock and ~/.docker/run/docker.sock, after every network allow', (t) => {
  const r = rig(t);
  assert.ok(S.CREDENTIAL_PATHS.includes('.docker'), '.docker stays a credential path');
  const forms = [['app', 'none'], ['app', 'registries'], ['app', { localhostPort: 4000 }], ['app', { localhostPorts: { bind: [4000], connect: [5432] } }],
    ['browser', { connectPort: 40000 }], ['browser', { connectPorts: [40000, 40001] }]];
  for (const [role, network] of forms) {
    const p = role === 'browser' ? browser(r, network) : app(r, network);
    const lines = p.trim().split('\n');
    assert.equal(lines.at(-1), DOCKER_NET(r.home), `${JSON.stringify(network)}: the docker connect deny is the last rule`);
    const readDeny = lines.filter((l) => l.startsWith('(deny file-read*')).at(-1);
    for (const lit of ['(literal "/private/var/run/docker.sock")', '(literal "/var/run/docker.sock")', `(literal "${r.home}/.docker/run/docker.sock")`, `(subpath "${r.home}/.docker")`, `(subpath "${r.home}/.orbstack/run")`, `(subpath "${r.home}/Library/Containers/com.docker.docker")`]) {
      assert.ok(readDeny.includes(lit), `${JSON.stringify(network)}: the last read deny holds ${lit}`);
    }
    assert.ok(lines.indexOf(readDeny) > lines.findLastIndex((l) => l.startsWith('(allow file-read')), 'the read deny comes after every read allow');
  }
  // every home gets its own deny (a planted HOME must not move the deny away from the real home)
  const two = S.sandboxProfile({ ...r.common, home: [r.home, path.join(r.root, 'home2')], writable: [r.wt], tmpDir: r.tmp, network: 'none' });
  assert.ok(two.includes(`(path-literal "${r.root}/home2/.docker/run/docker.sock")`) && two.includes(`(path-literal "${r.home}/.docker/run/docker.sock")`));
});

// ---- real enforcement --------------------------------------------------------------------------------------------------------
const serve = (t, port, host) => new Promise((res, rej) => {
  const s = net.createServer((c) => { c.on('error', () => {}); c.end('hi'); }); s.on('error', rej);
  s.listen(port, host, () => { t.after(() => new Promise((r) => s.close(r))); res(s.address().port); });
});
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); s.on('error', rej); });
const HEAD = `const net=require('net'),fs=require('fs');
const conn=(o)=>new Promise(r=>{const s=net.connect(o);s.setTimeout(1500,()=>{s.destroy();r('TIMEOUT')});s.on('connect',()=>{s.destroy();r('OK')});s.on('error',e=>r(e.code))});
const listen=(h,p)=>new Promise(r=>{const s=net.createServer();s.on('error',e=>r(e.code));s.listen(p,h,()=>{s.close();r('OK')})});
const t=(f)=>{try{f();return 'OK'}catch(e){return e.code}};const A=process.argv.slice(1);\n`;
// Runs `node -e` under the given profile; the probe prints one JSON line.
function probe(profile, code, args = []) {
  const r = spawnSync(S.SANDBOX_EXEC, ['-p', profile, process.execPath, '-e', HEAD + code, ...args.map(String)], { encoding: 'utf8', timeout: 30000, env: { PATH: '/usr/bin:/bin' } });
  assert.equal(r.status, 0, `probe failed: ${r.stderr}`);
  return JSON.parse(r.stdout.trim().split('\n').at(-1));
}
const realProfile = (t, network, extra = {}) => {
  const tmpDir = fs.realpathSync(fs.mkdtempSync('/tmp/sbx-ports-rt-')); t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  return S.sandboxProfile({ writable: [], tmpDir, network, unsafeAllowOutsideFactoryHome: true, factoryHome: '/nonexistent/fh', ...extra });
};
const v6Available = (t) => new Promise((res) => { const s = net.createServer(); s.once('error', () => res(false)); s.listen(0, '::1', () => s.close(() => res(true))); });

// MEASURED (macOS 26.6, sandbox-exec): SBPL `(remote ip "localhost:P")` matches BOTH loopbacks. A process with connect: [P] reaches a
// listener on 127.0.0.1:P AND one on [::1]:P; it cannot reach 127.0.0.1:P+1 (EPERM, a real listener is there) nor [::1]:P+1, and an
// IPv4-mapped [::ffff:127.0.0.1]:P is EPERM. So the sandbox alone does NOT pin connects to 127.0.0.1: a different process listening on
// [::1]:P (port squatting next to a service the driver published on 127.0.0.1:P) is reachable. The driver must keep checking both
// loopbacks on every run port (spec: "both loopbacks are checked on every run port") and emit 127.0.0.1 in placeholders.
test('real: connect: [P] reaches 127.0.0.1:P, not P+1; [::1]:P is reached too (measured: localhost matches both loopbacks)', { skip: SKIP }, async (t) => {
  let P, P1;
  for (let i = 0; i < 20 && !P1; i++) {
    P = await serve(t, 0, '127.0.0.1');
    P1 = await serve(t, P + 1, '127.0.0.1').catch(() => null);
  }
  assert.ok(P1, 'could not hold two adjacent loopback ports');
  const v6 = await v6Available(t);
  const v6P = v6 ? await serve(t, P, '::1').then(() => true, () => false) : false;
  const v6P1 = v6 ? await serve(t, P + 1, '::1').then(() => true, () => false) : false;
  const prof = realProfile(t, { localhostPorts: { bind: [], connect: [P] } });
  const r = probe(prof, `(async()=>console.log(JSON.stringify({ p: await conn({host:'127.0.0.1',port:+A[0]}), p1: await conn({host:'127.0.0.1',port:+A[0]+1}),
    v6p: A[1]==='1'?await conn({host:'::1',port:+A[0]}):'skip', v6p1: A[2]==='1'?await conn({host:'::1',port:+A[0]+1}):'skip',
    mapped: await conn({host:'::ffff:127.0.0.1',port:+A[0]}), listen: await listen('127.0.0.1',0) })))()`, [P, v6P ? 1 : 0, v6P1 ? 1 : 0]);
  assert.equal(r.p, 'OK'); assert.equal(r.p1, 'EPERM'); assert.equal(r.mapped, 'EPERM'); assert.equal(r.listen, 'EPERM', 'no bind right');
  if (v6P) assert.equal(r.v6p, 'OK', 'measured: localhost:P also matches [::1]:P'); else t.diagnostic('::1 listener unavailable; the [::1]:P check was skipped');
  if (v6P1) assert.equal(r.v6p1, 'EPERM');
});

// MEASURED: a bind rule `(local ip "localhost:B")` lets the process listen on 127.0.0.1:B, [::1]:B AND the wildcards 0.0.0.0:B and
// [::]:B (i.e. on every interface). It cannot listen on any other port and gets no connect right from bind alone.
test('real: bind: [B] listens on B only (both loopbacks and the wildcard address, measured); no other port, no connect right', { skip: SKIP }, async (t) => {
  const B = await freePort(); const other = await freePort();
  const v6 = await v6Available(t);
  const prof = realProfile(t, { localhostPorts: { bind: [B], connect: [] } });
  const r = probe(prof, `(async()=>console.log(JSON.stringify({ v4: await listen('127.0.0.1',+A[0]), v6: A[2]==='1'?await listen('::1',+A[0]):'skip',
    any: await listen('0.0.0.0',+A[0]), other: await listen('127.0.0.1',+A[1]) })))()`, [B, other, v6 ? 1 : 0]);
  assert.deepEqual(r, { v4: 'OK', v6: v6 ? 'OK' : 'skip', any: 'OK', other: 'EPERM' });
  const held = await serve(t, other, '127.0.0.1');
  const c = probe(prof, `(async()=>console.log(JSON.stringify({ c: await conn({host:'127.0.0.1',port:+A[0]}) })))()`, [held]);
  assert.equal(c.c, 'EPERM');
});

test('real: a sandboxed process cannot connect to or stat ~/.docker/run/docker.sock, even if a later allow covered unix sockets', { skip: SKIP }, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync('/tmp/sbx-dk-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'h'); fs.mkdirSync(path.join(home, '.docker', 'run'), { recursive: true });
  const sock = path.join(home, '.docker', 'run', 'docker.sock');
  const srv = net.createServer((c) => c.end('hi')); await new Promise((res) => srv.listen(sock, res)); t.after(() => new Promise((r) => srv.close(r)));
  const link = path.join(root, 'link.sock'); fs.symlinkSync(sock, link);
  const homes = [...S.homeDirs(), home];
  const base = realProfile(t, { localhostPorts: { bind: [], connect: [5432] } }, { home: homes });
  const code = `(async()=>console.log(JSON.stringify({ sock: await conn({path:A[0]}), link: await conn({path:A[1]}), stat: t(()=>fs.statSync(A[0])) })))()`;
  assert.deepEqual(probe(base, code, [sock, link]), { sock: 'EPERM', link: 'EPERM', stat: 'EPERM' });
  // An allow for every unix socket placed just before the docker deny (as a future widening would be) does not re-open the socket.
  const lines = base.trim().split('\n');
  const widen = '(allow network-outbound (remote unix-socket))';
  const widened = [...lines.slice(0, -1), widen, lines.at(-1)].join('\n');
  const w = probe(widened, code, [sock, link]);
  assert.equal(w.sock, 'EPERM'); assert.equal(w.link, 'EPERM');
  // Control: without the docker deny line the same widened profile reaches the socket (proves the line is what blocks it).
  const control = probe([...lines.slice(0, -1), widen].join('\n'), code, [sock, link]);
  assert.equal(control.sock, 'OK', 'control: the widened profile without the docker deny should connect');
});

// Task 5 review: the real daemon on this class of host is OrbStack (~/.orbstack/run/docker.sock) or Docker Desktop, not ~/.docker/run.
test('real: a sandboxed process cannot connect to a socket under ~/.orbstack/run or ~/Library/Containers/com.docker.docker', { skip: SKIP }, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync('/tmp/sbx-ob-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'h');
  const socks = ['.orbstack/run/docker.sock', 'Library/Containers/com.docker.docker/Data/docker.raw.sock'].map((r) => path.join(home, r));
  for (const sock of socks) {
    fs.mkdirSync(path.dirname(sock), { recursive: true });
    const srv = net.createServer((c) => c.end('hi')); await new Promise((res) => srv.listen(sock, res)); t.after(() => new Promise((r) => srv.close(r)));
  }
  const prof = realProfile(t, { localhostPorts: { bind: [], connect: [5432] } }, { home: [...S.homeDirs(), home] });
  const code = `(async()=>console.log(JSON.stringify(await Promise.all(A.map(async p=>[await conn({path:p}), t(()=>fs.statSync(p))])))))()`;
  assert.deepEqual(probe(prof, code, socks), [['EPERM', 'EPERM'], ['EPERM', 'EPERM']]);
  // control: with a unix-socket allow and WITHOUT the docker deny line the same sockets are reachable (the deny line is what blocks them)
  const lines = prof.trim().split('\n');
  const control = [...lines.slice(0, -1), '(allow network-outbound (remote unix-socket))'].join('\n');
  assert.deepEqual(probe(control, `(async()=>console.log(JSON.stringify(await Promise.all(A.map(p=>conn({path:p}))))))()`, socks), ['OK', 'OK'], 'control');
});
