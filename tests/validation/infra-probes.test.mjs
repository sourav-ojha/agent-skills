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
const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim().slice(0, 160);

// A recorded probe: fn returns the observed error/result string; a throw fails the probe and the row.
function probe(name, expected, fn, opts = {}) {
  test(name, { skip: opts.skip ?? false }, async (t) => {
    const row = { name, expected, observed: '', pass: false };
    ROWS.push(row);
    try { row.observed = (await fn(t)) ?? 'ok'; row.pass = true; } catch (e) { row.observed = `FAIL: ${e?.message ?? e}`; throw e; }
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
      const pass = ROWS.filter((r) => r.pass).length;
      const md = [
        '# Infra threat probes (phase 1c, task 5)', '',
        `Generated by \`FACTORY_TEST_DOCKER=1 node --test tests/validation/infra-probes.test.mjs\` (${os.platform()} ${os.release()}, run ${RUN}).`,
        `Images: \`${PG_IMAGE}\`, \`${REDIS_IMAGE}\`. Each probe asserts the specific error; a wrong-reason error (extension unavailable, connection refused, missing object) fails it.`, '',
        `**${ROWS.length} probes, ${pass} passed, ${ROWS.length - pass} failed.**`, '',
        '| Probe | Expected error | Observed | Result |', '|---|---|---|---|',
        ...ROWS.map((r) => `| ${cell(r.name)} | ${cell(r.expected)} | ${cell(r.observed)} | ${r.pass ? 'pass' : 'FAIL'} |`), '',
      ].join('\n');
      fs.mkdirSync(path.dirname(SPEC_FILE), { recursive: true });
      fs.writeFileSync(SPEC_FILE, md);
    }
  });

  // ---- T1: builder roles cannot escape the database ----------------------------------------------------------------------
  for (const role of ['owner', 'app']) {
    probe(`T1 ${role}: COPY ... TO PROGRAM 'id' is refused`, '42501 permission denied to COPY to or from an external program', () =>
      denied(psql(urls[role], "COPY (SELECT 1) TO PROGRAM 'id'"), /permission denied/i, { state: '42501' }));
    probe(`T1 ${role}: pg_read_file('/etc/passwd') is refused`, '42501 permission denied for function pg_read_file', () =>
      denied(psql(urls[role], "SELECT pg_read_file('/etc/passwd')"), /permission denied/i, { state: '42501' }));
    probe(`T1 ${role}: CREATE EXTENSION dblink (not allowlisted) is refused`, '42501 permission denied to create extension', () =>
      denied(psql(urls[role], 'CREATE EXTENSION dblink'), /permission denied/i, { state: '42501' }));
    probe(`T1 ${role}: ALTER SYSTEM is refused`, '42501 permission denied to set parameter', () =>
      denied(psql(urls[role], "ALTER SYSTEM SET work_mem = '8MB'"), /permission denied/i, { state: '42501' }));
    probe(`T1 ${role}: CREATE ROLE is refused`, '42501 permission denied to create role', () =>
      denied(psql(urls[role], 'CREATE ROLE evil LOGIN'), /permission denied/i, { state: '42501' }));
  }
  probe('T1 owner: CREATE EXTENSION of an allowlisted, trusted extension (citext) is refused by the guard', '42501 factory guard: extensions are installed by the driver only', () =>
    denied(psql(urls.owner, 'CREATE EXTENSION citext'), /permission denied|factory|extension/i, { state: '42501' }));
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
    for (const [db, re] of [['postgres', /permission denied for database|CONNECT privilege/i], ['template1', /permission denied for database|CONNECT privilege/i], ['app_template', /not currently accepting connections|permission denied for database|CONNECT privilege/i]]) {
      probe(`T1 ${role}: cannot connect to ${db}`, db === 'app_template' ? '57P03 not currently accepting connections (or 42501)' : '42501 permission denied for database', () =>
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
    denied(psql(urls.app, "ALTER ROLE app_user SET x.y = '1'"), /permission denied to set parameter/i, { state: '42501' });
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
  const sandboxed = (pgPort, targets) => {
    const tmpDir = fs.realpathSync(fs.mkdtempSync('/tmp/sbx-infra-probe-'));
    try {
      const profile = SB.sandboxProfile({ writable: [], tmpDir, network: { localhostPorts: { bind: [], connect: [pgPort] } }, unsafeAllowOutsideFactoryHome: true, factoryHome: '/nonexistent/fh', home: [...SB.homeDirs()] });
      const r = spawnSync(SB.SANDBOX_EXEC, ['-p', profile, process.execPath, '-e', NODE_PROBE, ...targets.map((x) => JSON.stringify(x))], { encoding: 'utf8', timeout: 60000, env: { PATH: '/usr/bin:/bin' } });
      assert.equal(r.status, 0, `sandboxed probe failed: ${r.stderr}`);
      return JSON.parse(r.stdout.trim().split('\n').at(-1));
    } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
  };
  probe('T3 sandbox: connecting to its own postgres port works, on 127.0.0.1 (a real PG SSLRequest answers); ::1 is allowed by the rule', '127.0.0.1:pg OK:(S|N); ::1:pg not EPERM', () => {
    const r = sandboxed(h.postgres.port, [{ k: 'v4', host: '127.0.0.1', port: h.postgres.port, send: true }, { k: 'v6', host: '::1', port: h.postgres.port }]);
    assert.match(r.v4, /^OK:[SN]$/, JSON.stringify(r));
    assert.notEqual(r.v6, 'EPERM', 'the sandbox rule matches both loopbacks: [::1]:P is not a sandbox denial (nothing listens there, ECONNREFUSED is expected)');
    return `v4 ${r.v4}, v6 ${r.v6}`;
  }, { skip: SBX_SKIP });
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
  probe('T3 sandbox: the docker socket (/var/run/docker.sock and ~/.docker/run/docker.sock) is EPERM', 'EPERM', () => {
    const socks = ['/var/run/docker.sock', '/private/var/run/docker.sock', ...SB.homeDirs().map((x) => path.join(x, '.docker', 'run', 'docker.sock'))];
    const r = sandboxed(h.postgres.port, socks.map((p, i) => ({ k: `s${i}`, path: p })));
    // The system paths must be EPERM whatever exists. A per-home ~/.docker/run/docker.sock that is absent on this host answers ENOENT
    // from the path lookup before any sandbox rule (not a sandbox signal; sandbox-ports.test.mjs covers it with a real socket).
    const notes = [];
    socks.forEach((p, i) => {
      const v = r[`s${i}`];
      if (i < 2 || fs.existsSync(p)) assert.equal(v, 'EPERM', `${p}`);
      else { assert.equal(v, 'ENOENT', `${p}`); notes.push(`${p} absent`); }
    });
    return `EPERM on the existing sockets${notes.length ? `; ${notes.length} home path(s) absent (ENOENT)` : ''}`;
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
