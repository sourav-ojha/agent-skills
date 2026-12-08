// Phase 1c Task 5: threat probes (spec T1-T5, T3, T8) against REAL Docker (postgres and redis, digest-pinned, present locally) and,
// for the network probes, the real macOS sandbox. Skipped entirely unless FACTORY_TEST_DOCKER=1.
//   FACTORY_TEST_DOCKER=1 node --test tests/validation/infra-probes.test.mjs
// Every probe asserts the SPECIFIC error (SQLSTATE 42501 / `permission denied`, Redis NOPERM, EPERM for the sandbox). An error
// that would also show up if the feature were simply absent or the service unreachable ("extension is not available",
// "connection refused", "does not exist", syntax errors) is a wrong-reason pass and fails the probe (see WRONG_REASON).
// Everything is named with one unique run id (plus a second one for the "another run's port" probe) and swept in `after`, even
// when a test fails. The probe table (name, expected, observed, pass) is written to docs/factory/spikes/infra-probes-2026-12-08.md.
import test, { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { REPO } from './helpers.mjs';

const LIB = path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts', 'lib');
const S = await import(path.join(LIB, 'services.mjs'));
const SB = await import(path.join(LIB, 'sandbox.mjs'));

const ON = process.env.FACTORY_TEST_DOCKER === '1';
const SKIP = ON ? false : 'set FACTORY_TEST_DOCKER=1 to run the real-Docker threat probes';
const AVAIL = SB.sandboxAvailable();
const SBX_SKIP = AVAIL.ok ? false : `real sandbox unavailable here (${AVAIL.reason})`;

const PG_IMAGE = process.env.FACTORY_TEST_PG_IMAGE || 'postgres@sha256:f4c66b820c6f974249089d3d16d86a3698eae11e8746eb6644b2271031e91232';
const REDIS_IMAGE = process.env.FACTORY_TEST_REDIS_IMAGE || 'redis@sha256:71da9275c5f3fcb97d0fa0c8c5b36cc995327265420f17a04bfd544f458059f7';
const SUFFIX = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
const RUN = `probe-${SUFFIX}`;
const RUN2 = `probe2-${SUFFIX}`;
const SPEC_FILE = path.join(REPO, 'docs', 'factory', 'spikes', 'infra-probes-2026-12-08.md');
const BASE_ENV = { PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || '/usr/bin:/bin'}` };

// An error that proves nothing about the control under test.
const WRONG_REASON = /does not exist|could not open extension|is not available|not installed|connection refused|could not connect|could not translate|timeout expired|syntax error|unknown command|WRONGPASS|NOAUTH|ECONNREFUSED/i;

const ROWS = [];
// Can this host listen on [::1]? (checked once, at load, only when the probes run)
const v6Available = ON && await new Promise((res) => { const x = net.createServer(); x.once('error', () => res(false)); x.listen(0, '::1', () => x.close(() => res(true))); });
const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim().slice(0, 160);

// A recorded probe: fn returns the observed error/result string; a throw fails the probe and the row.
// Row status: pass | FAIL | skipped (observed holds the reason) | absent (a path that does not exist on this host: not a pass).
function probe(name, expected, fn, opts = {}) {
  if (opts.skip) ROWS.push({ name, expected, observed: opts.skip, status: 'skipped' });
  test(name, { skip: opts.skip ?? false }, async (t) => {
    const row = { name, expected, observed: '', status: 'FAIL' };
    ROWS.push(row);
    try { row.observed = (await fn(t, ROWS)) ?? 'ok'; row.status = 'pass'; } catch (e) { row.observed = `FAIL: ${e?.message ?? e}`; throw e; }
  });
}

// ---- clients (host psql / redis-cli against the published loopback ports) ---------------------------------------------------
function psql(url, sql, { db, password } = {}) {
  const u = new URL(url);
  const env = { ...BASE_ENV, PGCONNECT_TIMEOUT: '10', PGSSLMODE: 'disable' };
  const pw = password === undefined ? decodeURIComponent(u.password) : password;
  if (pw) env.PGPASSWORD = pw;
  const r = spawnSync('psql', ['-X', '-At', '-w', '-v', 'VERBOSITY=verbose', '-h', u.hostname, '-p', u.port, '-U', decodeURIComponent(u.username), '-d', db ?? u.pathname.slice(1), '-c', sql],
    { encoding: 'utf8', timeout: 30000, env });
  assert.notEqual(r.error?.code, 'ENOENT', 'psql not on PATH');
  const err = `${r.stderr || ''}`.trim();
  return { code: r.status, out: (r.stdout || '').trim(), err, sqlstate: /(?:ERROR|FATAL):\s+([0-9A-Z]{5}):/.exec(err)?.[1] ?? null };
}
const ok = (r, what) => { assert.equal(r.code, 0, `${what}: expected success, got ${r.sqlstate} ${r.err}`); return r.out; };
const firstLine = (s) => (s.split('\n').find((l) => /ERROR|FATAL|error/.test(l)) || s.split('\n')[0] || '').trim();
// The statement must fail, with `re` (and SQLSTATE `state` when given), and not for a wrong reason.
function denied(r, re, { state, allowMissing = false } = {}) {
  assert.notEqual(r.code, 0, `expected a failure, but it succeeded (out: ${r.out.slice(0, 120)})`);
  if (!allowMissing) assert.doesNotMatch(r.err, WRONG_REASON, `wrong-reason failure: ${firstLine(r.err)}`);
  assert.match(r.err, re, `unexpected error: ${firstLine(r.err)}`);
  if (state) assert.equal(r.sqlstate, state, `SQLSTATE: ${firstLine(r.err)}`);
  return `${r.sqlstate ?? '-'} ${firstLine(r.err).replace(/^(ERROR|FATAL):\s+[0-9A-Z]{5}:\s*/, '').slice(0, 90)}`;
}

function redis(url, args) {
  const u = new URL(url);
  const r = spawnSync('redis-cli', ['-h', u.hostname, '-p', u.port, '--user', decodeURIComponent(u.username || 'default'), '--no-auth-warning', ...args],
    { encoding: 'utf8', timeout: 30000, env: { ...BASE_ENV, REDISCLI_AUTH: decodeURIComponent(u.password) } });
  assert.notEqual(r.error?.code, 'ENOENT', 'redis-cli not on PATH');
  return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}`.trim() };
}
const redisOk = (r, what) => { assert.doesNotMatch(r.out, /^(\(error\)|ERR|NOPERM|NOAUTH|WRONGPASS)/m, `${what}: ${r.out}`); return r.out; };
function redisNoperm(r) {
  assert.doesNotMatch(r.out, WRONG_REASON, `wrong-reason failure: ${r.out}`);
  assert.match(r.out, /NOPERM/, `expected NOPERM, got: ${r.out}`);
  return r.out.split('\n')[0].slice(0, 90);
}

const docker = (argv, o) => S.dockerCli(argv, o);
const docker2 = (argv) => spawnSync('docker', argv, { encoding: 'utf8', timeout: 30000, env: { ...BASE_ENV, HOME: process.env.HOME } }).stdout || '';
const volumes = async () => new Set((await docker(['volume', 'ls', '-q'])).stdout.split('\n').map((l) => l.trim()).filter(Boolean));

describe('infra threat probes (real Docker)', { skip: SKIP }, () => {
  let h; let h2; let volBefore; const urls = {};
  const stopAll = async () => { for (const x of [h, h2]) { try { await x?.stop(); } catch { /* swept below */ } } };

  before(async () => {
    volBefore = await volumes();
    h = await S.provisionServices({ postgres: { image: PG_IMAGE, version: '17', extensions: ['pgcrypto', 'uuid-ossp'] }, redis: { image: REDIS_IMAGE, version: '7' } }, { runId: RUN, docker });
    h2 = await S.provisionServices({ postgres: { image: PG_IMAGE, version: '17' } }, { runId: RUN2, docker });
    await h.postgres.bootstrap(); await h.redis.bootstrap();
    await h.postgres.snapshotTemplate();
    urls.owner = h.postgres.ownerUrl; urls.app = h.postgres.appUrl; urls.admin = h.postgres.adminUrl;
  });

  after(async () => {
    // Always sweep by run id, even when a test failed or before() half-ran; then write the probe table.
    await stopAll();
    for (const id of [RUN, RUN2]) await S.sweepContainers({ docker, runId: id }).catch((e) => console.error(`sweep ${id}: ${e.message}`));
    if (ROWS.length) {
      const n = (st) => ROWS.filter((r) => r.status === st).length;
      const md = [
        '# Infra threat probes (phase 1c, task 5)', '',
        `Generated by \`FACTORY_TEST_DOCKER=1 node --test tests/validation/infra-probes.test.mjs\` (${os.platform()} ${os.release()}, run ${RUN}).`,
        `Images: \`${PG_IMAGE}\`, \`${REDIS_IMAGE}\`. Each probe asserts the specific error; a wrong-reason error (extension unavailable, connection refused, missing object) fails it.`, '',
        `**${ROWS.length} rows: ${n('pass')} passed, ${n('skipped')} skipped, ${n('absent')} absent on this host, ${n('FAIL')} failed.**`, '',
        '| Probe | Expected error | Observed | Result |', '|---|---|---|---|',
        ...ROWS.map((r) => `| ${cell(r.name)} | ${cell(r.expected)} | ${cell(r.observed)} | ${r.status} |`), '',
      ].join('\n');
      fs.mkdirSync(path.dirname(SPEC_FILE), { recursive: true });
      fs.writeFileSync(SPEC_FILE, md);
    }
  });

  // ---- T1: builder roles cannot escape the database ----------------------------------------------------------------------
  for (const role of ['owner', 'app']) {
    probe(`T1 ${role}: COPY ... TO PROGRAM 'id' is refused`, '42501 permission denied to COPY to or from an external program', () =>
      denied(psql(urls[role], "COPY (SELECT 1) TO PROGRAM 'id'"), /permission denied to COPY to or from an external program/, { state: '42501' }));
    probe(`T1 ${role}: pg_read_file('/etc/passwd') is refused`, '42501 permission denied for function pg_read_file', () =>
      denied(psql(urls[role], "SELECT pg_read_file('/etc/passwd')"), /permission denied for function pg_read_file/, { state: '42501' }));
    probe(`T1 ${role}: CREATE EXTENSION dblink (not allowlisted) is refused`, '42501 permission denied to create extension', () =>
      denied(psql(urls[role], 'CREATE EXTENSION dblink'), /permission denied to create extension "dblink"/, { state: '42501' }));
    probe(`T1 ${role}: ALTER SYSTEM is refused`, '42501 permission denied to set parameter', () =>
      denied(psql(urls[role], "ALTER SYSTEM SET work_mem = '8MB'"), /permission denied to set parameter "work_mem"/, { state: '42501' }));
    probe(`T1 ${role}: CREATE ROLE is refused`, '42501 permission denied to create role', () =>
      denied(psql(urls[role], 'CREATE ROLE evil LOGIN'), /permission denied to create role/, { state: '42501' }));
  }
  probe('T1 owner: CREATE EXTENSION of an allowlisted, trusted extension (citext) is refused by the guard', '42501 factory guard: extensions are installed by the driver only', () =>
    denied(psql(urls.owner, 'CREATE EXTENSION citext'), /extensions are created by the factory driver only/, { state: '42501' }));
  probe('T1 owner: CREATE EXTENSION IF NOT EXISTS of an already installed allowlisted extension (pgcrypto) changes nothing and passes', 'success (no-op)', () => {
    ok(psql(urls.owner, 'CREATE EXTENSION IF NOT EXISTS pgcrypto'), 'IF NOT EXISTS');
    assert.equal(ok(psql(urls.owner, "SELECT count(*) FROM pg_extension WHERE extname IN ('pgcrypto','uuid-ossp')"), 'count'), '2');
    return 'pgcrypto and uuid-ossp installed by the driver';
  });
  probe('T1: the postgres superuser cannot log in without a password', 'FATAL password authentication failed / no password supplied', () => {
    const r = psql(h.postgres.adminUrl, 'SELECT 1', { password: '' });
    assert.notEqual(r.code, 0);
    assert.doesNotMatch(r.err, WRONG_REASON, `wrong-reason failure: ${firstLine(r.err)}`);
    assert.match(r.err, /no password supplied|password authentication failed|28P01/i, r.err);
    const wrong = psql(h.postgres.adminUrl, 'SELECT 1', { password: 'not-the-password' });
    assert.match(wrong.err, /password authentication failed|28P01/i, wrong.err);
    return firstLine(r.err).slice(0, 90);
  });
  for (const role of ['owner', 'app']) {
    for (const [db, re] of [['postgres', /permission denied for database "postgres"/], ['template1', /permission denied for database "template1"/], ['app_template', /database "app_template" is not currently accepting connections/]]) {
      probe(`T1 ${role}: cannot connect to ${db}`, db === 'app_template' ? '57P03 database "app_template" is not currently accepting connections' : '42501 permission denied for database', () =>
        denied(psql(urls[role], 'SELECT 1', { db }), re));
    }
  }

  // ---- T4/T5: a hostile database state is repaired by the clone -------------------------------------------------------------
  probe('T5: ALTER DATABASE app IS_TEMPLATE true (by the owner) does not stop cloneFromTemplate', 'IS_TEMPLATE set, then clone succeeds with datistemplate false', async () => {
    ok(psql(urls.owner, 'ALTER DATABASE app IS_TEMPLATE true'), 'owner sets IS_TEMPLATE');
    assert.equal(ok(psql(urls.admin, "SELECT datistemplate FROM pg_database WHERE datname = 'app'", { db: 'postgres' }), 'before'), 't');
    await h.postgres.cloneFromTemplate();
    assert.equal(ok(psql(urls.admin, "SELECT datistemplate FROM pg_database WHERE datname = 'app'", { db: 'postgres' }), 'after'), 'f');
    assert.equal(ok(psql(urls.app, 'SELECT 1'), 'app connects after the clone'), '1');
    ok(psql(urls.owner, 'SELECT 1'), 'owner connects after the clone');
    return 'datistemplate t -> f; app and owner connect';
  });
  probe('T5: ALTER ROLE app_user PASSWORD (by app itself) is undone by the clone; the original appUrl works again', 'old password rejected after ALTER, accepted after clone', async () => {
    ok(psql(urls.app, "ALTER ROLE app_user PASSWORD 'x'"), 'app changes its own password');
    const r = psql(urls.app, 'SELECT 1');
    assert.notEqual(r.code, 0, 'the original password should be dead after ALTER ROLE');
    assert.match(r.err, /password authentication failed|28P01/i, r.err);
    await h.postgres.cloneFromTemplate();
    assert.equal(ok(psql(urls.app, 'SELECT 1'), 'original appUrl after the clone'), '1');
    const r2 = psql(urls.app, 'SELECT 1', { password: 'x' });
    assert.notEqual(r2.code, 0, 'the attacker password must be gone');
    return 'password authentication failed, then original appUrl works, password "x" rejected';
  });
  probe('T5: a row and an ALTER ROLE ... SET (x.y is refused 42501; statement_timeout is used) from run N are gone after cloneFromTemplate + assertClean', 'table absent (42P01), pg_db_role_setting 0 rows, statement_timeout back to 0 (x.y itself is 42501)', async () => {
    ok(psql(urls.owner, 'CREATE TABLE t5_state (x int)'), 'create table');
    ok(psql(urls.owner, 'INSERT INTO t5_state VALUES (42)'), 'insert');
    // measured: on this image a non-superuser may not set a custom (placeholder) parameter such as x.y at all (42501), so x.y itself is
    // a refused write; the persistent per-role state a builder CAN leave is a real user-settable parameter.
    denied(psql(urls.app, "ALTER ROLE app_user SET x.y = '1'"), /permission denied to set parameter "x\.y"/, { state: '42501' });
    ok(psql(urls.app, "ALTER ROLE app_user SET statement_timeout = '5s'"), 'ALTER ROLE ... SET by the allowed role');
    assert.equal(ok(psql(urls.owner, 'SELECT count(*) FROM t5_state'), 'row there'), '1');
    assert.equal(ok(psql(urls.app, 'SHOW statement_timeout'), 'setting there'), '5s');
    assert.equal(ok(psql(urls.app, 'SELECT count(*) FROM pg_db_role_setting'), 'rows before'), '1');
    await assert.rejects(() => h.postgres.assertClean(), /pg_db_role_setting is not empty/, 'assertClean must see the dirty state');
    await h.postgres.cloneFromTemplate();
    await h.postgres.assertClean();
    const gone = denied(psql(urls.owner, 'SELECT count(*) FROM t5_state'), /does not exist/i, { state: '42P01', allowMissing: true }); // the one place absence IS the expected reason
    assert.equal(ok(psql(urls.app, 'SELECT count(*) FROM pg_db_role_setting'), 'rows after'), '0');
    assert.equal(ok(psql(urls.app, 'SHOW statement_timeout'), 'setting after'), '0');
    return `${gone}; role settings 1 -> 0`;
  });

  probe('T5: ALTER DATABASE app SET statement_timeout (by the owner) is gone after cloneFromTemplate', 'database-level setting present, then pg_db_role_setting 0 rows and statement_timeout 0', async () => {
    ok(psql(urls.owner, "ALTER DATABASE app SET statement_timeout = '7s'"), 'owner sets a database-level parameter');
    assert.equal(ok(psql(urls.app, 'SHOW statement_timeout'), 'before'), '7s');
    assert.equal(ok(psql(urls.app, 'SELECT count(*) FROM pg_db_role_setting'), 'rows before'), '1');
    await h.postgres.cloneFromTemplate();
    await h.postgres.assertClean();
    assert.equal(ok(psql(urls.app, 'SELECT count(*) FROM pg_db_role_setting'), 'rows after'), '0');
    assert.equal(ok(psql(urls.app, 'SHOW statement_timeout'), 'after'), '0');
    return 'database setting 7s -> 0; role settings 1 -> 0';
  });

  // ---- T2: the Redis builder ACL --------------------------------------------------------------------------------------------
  for (const cmd of [['CONFIG', 'SET', 'dir', '/tmp'], ['REPLICAOF', '1.2.3.4', '1'], ['FLUSHALL'], ['FUNCTION', 'LOAD', '#!lua name=evil\nredis.register_function("f", function() return 1 end)']]) {
    probe(`T2 redis builder: ${cmd.slice(0, 2).join(' ')} is NOPERM`, 'NOPERM User app has no permissions to run the command', () =>
      redisNoperm(redis(h.redis.url, cmd)));
  }
  // MEASURED (redis 7): MODULE and DEBUG are protected commands (enable-*-command no) and answer `ERR ... not allowed` BEFORE the ACL is
  // consulted, so the builder never sees NOPERM for them. Both layers are asserted: the server refuses them, AND the ACL has no
  // permission for them (ACL DRYRUN as the admin reports the NOPERM text), so the ACL alone would also stop them.
  for (const [cmd, dry] of [[['MODULE', 'LOAD', 'x'], ['module', 'load', 'x']], [['DEBUG', 'SLEEP', '0'], ['debug', 'sleep', '0']]]) {
    probe(`T2 redis builder: ${cmd.slice(0, 2).join(' ')} is refused by the server (protected command) and has no ACL permission (NOPERM via ACL DRYRUN)`, 'ERR ... not allowed; ACL DRYRUN: no permissions to run the command', () => {
      const r = redis(h.redis.url, cmd);
      assert.doesNotMatch(r.out, WRONG_REASON, r.out);
      assert.match(r.out, /NOPERM|not allowed/, r.out);
      const d = redis(h.redis.adminUrl, ['ACL', 'DRYRUN', 'app', ...dry]);
      assert.match(d.out, /no permissions to run the/, d.out);
      return `${r.out.split('\n')[0].slice(0, 45)} | ${d.out.slice(0, 60)}`;
    });
  }
  probe('T2 redis builder: SET, GET, INFO, SCRIPT LOAD + EVALSHA work', 'no error', () => {
    redisOk(redis(h.redis.url, ['SET', 'k2', 'v2']), 'SET');
    assert.equal(redisOk(redis(h.redis.url, ['GET', 'k2']), 'GET'), 'v2');
    assert.match(redisOk(redis(h.redis.url, ['INFO', 'server']), 'INFO'), /redis_version/);
    const sha = redisOk(redis(h.redis.url, ['SCRIPT', 'LOAD', 'return 7']), 'SCRIPT LOAD');
    assert.equal(redisOk(redis(h.redis.url, ['EVALSHA', sha, '0']), 'EVALSHA'), '7');
    return 'SET/GET/INFO/EVALSHA ok';
  });

  // ---- T5: redis reset (restart) -----------------------------------------------------------------------------------------------
  probe('T5 redis: a key, a SCRIPT LOAD script and an admin FUNCTION are gone after restart; EVALSHA of the old sha is NOSCRIPT', 'key nil, NOSCRIPT, no functions, builder still NOPERM-limited', async () => {
    redisOk(redis(h.redis.url, ['SET', 'run-n-key', 'secret']), 'SET');
    const sha = redisOk(redis(h.redis.url, ['SCRIPT', 'LOAD', 'return 99']), 'SCRIPT LOAD');
    redisOk(redis(h.redis.adminUrl, ['FUNCTION', 'LOAD', '#!lua name=leftover\nredis.register_function("f", function() return 1 end)']), 'admin FUNCTION LOAD');
    assert.equal(redisOk(redis(h.redis.url, ['EVALSHA', sha, '0']), 'EVALSHA before'), '99');
    await h.redis.restart();
    assert.equal(redisOk(redis(h.redis.url, ['GET', 'run-n-key']), 'GET after'), '');
    const e = redis(h.redis.url, ['EVALSHA', sha, '0']);
    assert.match(e.out, /NOSCRIPT/, e.out);
    assert.doesNotMatch(redisOk(redis(h.redis.adminUrl, ['FUNCTION', 'LIST']), 'FUNCTION LIST'), /leftover/);
    redisNoperm(redis(h.redis.url, ['FLUSHALL']));
    return 'GET empty; NOSCRIPT; FUNCTION LIST without leftover; ACL re-applied';
  });

  // ---- T3, T8: sandboxed process reaches only its own service ports -------------------------------------------------------------
  const NODE_PROBE = `const net=require('net');
const conn=(o,send)=>new Promise(r=>{const s=net.connect(o);s.setTimeout(3000,()=>{s.destroy();r('TIMEOUT')});s.on('data',b=>{s.destroy();r('OK:'+String.fromCharCode(b[0]))});s.on('connect',()=>{if(send)s.write(Buffer.from([0,0,0,8,4,210,22,47]));else{s.destroy();r('OK')}});s.on('error',e=>r(e.code))});
(async()=>{const out={};for(const a of process.argv.slice(1)){const j=JSON.parse(a);const {k,send,...o}=j;out[k]=await conn(o,send)}console.log(JSON.stringify(out))})()`;
  // `connectPort`: the one port the profile lets the process reach (profile connect list).
  const sandboxed = (connectPort, targets) => {
    const tmpDir = fs.realpathSync(fs.mkdtempSync('/tmp/sbx-infra-probe-'));
    try {
      const profile = SB.sandboxProfile({ writable: [], tmpDir, network: { localhostPorts: { bind: [], connect: [connectPort] } }, unsafeAllowOutsideFactoryHome: true, factoryHome: '/nonexistent/fh', home: [...SB.homeDirs()] });
      const r = spawnSync(SB.SANDBOX_EXEC, ['-p', profile, process.execPath, '-e', NODE_PROBE, ...targets.map((x) => JSON.stringify(x))], { encoding: 'utf8', timeout: 60000, env: { PATH: '/usr/bin:/bin' } });
      assert.equal(r.status, 0, `sandboxed probe failed: ${r.stderr}`);
      return JSON.parse(r.stdout.trim().split('\n').at(-1));
    } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
  };
  probe('T3 sandbox: connecting to its own postgres port works on 127.0.0.1 (a real PG SSLRequest answers)', '127.0.0.1:pg OK:(S|N)', () => {
    const r = sandboxed(h.postgres.port, [{ k: 'v4', host: '127.0.0.1', port: h.postgres.port, send: true }]);
    assert.match(r.v4, /^OK:[SN]$/, JSON.stringify(r));
    return `v4 ${r.v4}`;
  }, { skip: SBX_SKIP });
  // Documents the Task 2 measured behaviour (SBPL "localhost:P" matches BOTH loopbacks): a profile change that stops allowing [::1]:P,
  // or one that starts allowing [::1]:P+1, shows up here instead of silently altering what builder code can reach.
  probe('T3 sandbox: connect: [P] reaches a real listener on [::1]:P (and not [::1]:P+1)', '[::1]:P OK, 127.0.0.1:P ECONNREFUSED (not EPERM: the rule matches both loopbacks)', async () => {
    const srv = (port) => new Promise((res, rej) => { const x = net.createServer((c) => { c.on('error', () => {}); c.end('hi'); }); x.on('error', rej); x.listen(port, '::1', () => res(x)); });
    const closers = [];
    try {
      let a; let b;
      for (let i = 0; i < 20 && !b; i++) { a = await srv(0); closers.push(a); b = await srv(a.address().port + 1).catch(() => null); if (b) closers.push(b); }
      assert.ok(b, 'could not hold two adjacent [::1] ports');
      const P = a.address().port;
      const r = sandboxed(P, [{ k: 'v6', host: '::1', port: P }, { k: 'v6next', host: '::1', port: P + 1 }, { k: 'v4', host: '127.0.0.1', port: P }]);
      assert.equal(r.v6, 'OK', JSON.stringify(r)); assert.equal(r.v6next, 'EPERM', JSON.stringify(r)); assert.equal(r.v4, 'ECONNREFUSED', JSON.stringify(r));
      return `[::1]:P ${r.v6}, [::1]:P+1 ${r.v6next}, 127.0.0.1:P ${r.v4}`;
    } finally { await Promise.all(closers.map((x) => new Promise((res) => x.close(res)))); }
  }, { skip: SBX_SKIP || (v6Available ? false : 'IPv6 loopback ([::1]) cannot be listened on this host') });
  probe('T3 sandbox: the redis port (not listed) is EPERM on 127.0.0.1 and ::1', 'EPERM', () => {
    const r = sandboxed(h.postgres.port, [{ k: 'v4', host: '127.0.0.1', port: h.redis.port }, { k: 'v6', host: '::1', port: h.redis.port }]);
    assert.deepEqual(r, { v4: 'EPERM', v6: 'EPERM' });
    return 'v4 EPERM, v6 EPERM';
  }, { skip: SBX_SKIP });
  probe("T8 sandbox: another run's postgres port is EPERM on 127.0.0.1 and ::1", 'EPERM', () => {
    assert.notEqual(h2.postgres.port, h.postgres.port);
    const r = sandboxed(h.postgres.port, [{ k: 'v4', host: '127.0.0.1', port: h2.postgres.port }, { k: 'v6', host: '::1', port: h2.postgres.port }]);
    assert.deepEqual(r, { v4: 'EPERM', v6: 'EPERM' });
    return 'v4 EPERM, v6 EPERM';
  }, { skip: SBX_SKIP });
  // Every docker daemon socket candidate on this host: the fixed system paths, the ACTIVE docker context endpoint, OrbStack, Docker
  // Desktop (CLI path and its container dir). One row per path: EPERM if it exists, `absent` (not a pass) if it does not. At least one
  // real (non-dangling) daemon socket must exist, else the probe proved nothing and fails.
  probe('T3 sandbox: every docker daemon socket that exists on this host (active context, OrbStack, Docker Desktop, /var/run) is EPERM', 'EPERM on each existing socket; absent paths listed as absent', (t, rows) => {
    const homes = SB.homeDirs();
    const ctx = docker2(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']);
    const active = /^unix:\/\/(\/.+)$/.exec(ctx.trim())?.[1];
    const desk = homes.flatMap((x) => { const d = path.join(x, 'Library', 'Containers', 'com.docker.docker', 'Data'); try { return fs.readdirSync(d).filter((f) => f.endsWith('.sock')).map((f) => path.join(d, f)); } catch { return []; } });
    const cands = [...new Set(['/var/run/docker.sock', '/private/var/run/docker.sock', ...(active ? [active] : []),
      ...homes.flatMap((x) => [path.join(x, '.orbstack', 'run', 'docker.sock'), path.join(x, '.docker', 'run', 'docker.sock'), path.join(x, 'Library', 'Containers', 'com.docker.docker', 'Data', 'docker.raw.sock')]), ...desk])];
    const isSock = (p) => { try { return fs.statSync(p).isSocket(); } catch { return false; } };
    const r = sandboxed(h.postgres.port, cands.map((p, i) => ({ k: `s${i}`, path: p })));
    let real = 0; const eperm = []; const absent = [];
    cands.forEach((p, i) => {
      const v = r[`s${i}`];
      const exists = isSock(p);
      if (exists) { assert.equal(v, 'EPERM', `${p} exists as a socket and must be EPERM, got ${v}`); real++; eperm.push(p); rows.push({ name: `T3 sandbox: docker socket ${p}`, expected: 'EPERM', observed: `EPERM (exists${p === active ? ', ACTIVE docker context endpoint' : ''})`, status: 'pass' }); }
      else { absent.push(p); rows.push({ name: `T3 sandbox: docker socket ${p}`, expected: 'EPERM', observed: `absent on this host (sandbox answered ${v}; not a proof)`, status: 'absent' }); }
    });
    assert.ok(real > 0, `no docker daemon socket exists on this host among ${cands.join(', ')}`);
    if (active) assert.ok(isSock(active), `the active docker context endpoint ${active} is not a socket`);
    return `${real} existing socket(s) EPERM, ${absent.length} absent`;
  }, { skip: SBX_SKIP });

  // ---- leftovers --------------------------------------------------------------------------------------------------------------
  probe('cleanup: after stop() and sweep, listLabeled is [] and no new docker volumes exist', 'listLabeled [] and volumes unchanged', async () => {
    await stopAll();
    await S.sweepContainers({ docker, runId: RUN }); await S.sweepContainers({ docker, runId: RUN2 });
    assert.deepEqual(await S.listLabeled({ docker }), []);
    const now = await volumes();
    const added = [...now].filter((v) => !volBefore.has(v));
    assert.deepEqual(added, [], `new volumes: ${added.join(', ')}`);
    return `listLabeled [], volumes ${volBefore.size} -> ${now.size}`;
  });
});
