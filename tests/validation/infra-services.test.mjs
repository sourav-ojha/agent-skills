// Phase 1c Task 3: the Docker service provider (services.mjs) against an in-memory docker CLI. No Docker needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { REPO } from './helpers.mjs';

const LIB = path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts', 'lib');
const S = await import(path.join(LIB, 'services.mjs'));
const { createFakeDocker } = await import(path.join(REPO, 'tests', 'fixtures', 'fake-docker.mjs'));

const PG = `postgres@sha256:${'a'.repeat(64)}`;
const RD = `redis@sha256:${'b'.repeat(64)}`;
const SPECS = { postgres: { image: PG, version: '17', extensions: ['pgcrypto'] }, redis: { image: RD, version: '7' } };
const RUN = 'run-20261208-abc';
const SECRET = 'c'.repeat(48);
const HOME = 'a1b2c3d4e5f60718';

// A clock that advances only when the provider sleeps, so polling tests are instant and deterministic.
const clock = () => { let t = 0; return { now: () => t, sleep: async (ms) => { t += ms; } }; };
const provision = (fake, specs = SPECS, extra = {}) => S.provisionServices(specs, { runId: RUN, docker: fake.docker, ...clock(), ...extra });
const flagValues = (argv, flag) => argv.flatMap((a, i) => (a === flag ? [argv[i + 1]] : []));
const secretsOf = (h) => [h.postgres?.adminPassword, h.redis?.adminPassword].filter(Boolean);
const rejectsInfra = async (p, re) => {
  let err;
  try { await p; } catch (e) { err = e; }
  assert.ok(err, 'expected a rejection');
  assert.ok(err instanceof S.InfraFault, `expected InfraFault, got ${err?.name}: ${err?.message}`);
  assert.equal(err.name, 'InfraFault');
  if (re) assert.match(err.message, re);
  return err;
};

test('dockerRunArgv (postgres): every fixed flag, digest image, loopback publish, tmpfs data, /tmp and socket dir', () => {
  const a = S.dockerRunArgv(SPECS.postgres, { runId: RUN, name: 'postgres', secret: SECRET, home: HOME });
  assert.equal(a[0], 'run');
  assert.ok(a.includes('-d'));
  assert.deepEqual(flagValues(a, '--user'), ['postgres'], 'runs as the image user (cap-drop ALL leaves no setuid)');
  assert.deepEqual(flagValues(a, '--cap-drop'), ['ALL']);
  assert.deepEqual(flagValues(a, '--security-opt'), ['no-new-privileges']);
  assert.deepEqual(flagValues(a, '--pids-limit'), ['512']);
  assert.ok(a.includes('--read-only'));
  assert.deepEqual(flagValues(a, '--memory'), [S.LIMITS.postgres.memory]);
  assert.deepEqual(flagValues(a, '--cpus'), [S.LIMITS.postgres.cpus]);
  assert.deepEqual(flagValues(a, '--label'), [`factory.run=${RUN}`, `factory.home=${HOME}`]);
  assert.deepEqual(flagValues(a, '-p'), ['127.0.0.1::5432']);
  const tmpfs = flagValues(a, '--tmpfs').map((t) => t.split(':')[0]);
  for (const p of ['/var/lib/postgresql/data', '/tmp', '/var/run/postgresql']) assert.ok(tmpfs.includes(p), `tmpfs ${p} missing: ${tmpfs}`);
  const env = flagValues(a, '-e');
  const pgdata = env.find((e) => e.startsWith('PGDATA='))?.slice(7);
  assert.ok(pgdata && tmpfs.some((t) => pgdata === t || pgdata.startsWith(t + '/')), `PGDATA ${pgdata} must be on a tmpfs`);
  assert.ok(env.includes('POSTGRES_PASSWORD'), 'password passed by name only; the value goes through the client env');
  // the image is the digest from config, verbatim, and the command keeps listen_addresses inside the container
  const img = a.indexOf(PG);
  assert.ok(img > 0);
  assert.deepEqual(a.slice(img + 1), ['postgres', '-c', 'listen_addresses=*']);
  for (const bad of ['-v', '--volume', '--mount', '--privileged', '--network', '--net', 'host', '--cap-add', '--device', '--pid', '--ipc']) assert.ok(!a.includes(bad), `forbidden ${bad}`);
  assert.ok(!a.some((x) => /^--(network|net)=/.test(x) || /^-v/.test(x) || /^--(volume|mount)=/.test(x)));
  assert.deepEqual(a.filter((x) => x.includes(SECRET)), [], 'the postgres secret never appears in argv');
  assert.deepEqual(flagValues(a, '--pull'), ['never']);
});

test('dockerRunArgv (redis): fixed flags, requirepass only as command arg, debug and module commands off, no --user ACL', () => {
  const a = S.dockerRunArgv(SPECS.redis, { runId: RUN, name: 'redis', secret: SECRET, home: HOME });
  for (const f of [['--cap-drop', 'ALL'], ['--security-opt', 'no-new-privileges'], ['--pids-limit', '512'], ['--memory', S.LIMITS.redis.memory], ['--cpus', S.LIMITS.redis.cpus], ['-p', '127.0.0.1::6379']]) {
    assert.deepEqual(flagValues(a, f[0]), [f[1]], f[0]);
  }
  assert.deepEqual(flagValues(a, '--label'), [`factory.run=${RUN}`, `factory.home=${HOME}`]);
  assert.ok(a.includes('--read-only'));
  const tmpfs = flagValues(a, '--tmpfs').map((t) => t.split(':')[0]);
  for (const p of ['/data', '/tmp']) assert.ok(tmpfs.includes(p), `tmpfs ${p} missing`);
  const img = a.indexOf(RD);
  assert.deepEqual(a.slice(img + 1), ['redis-server', '--requirepass', SECRET, '--enable-debug-command', 'no', '--enable-module-command', 'no']);
  assert.deepEqual(flagValues(a.slice(0, img), '--user'), ['redis'], 'runs as the image user (cap-drop ALL leaves no setuid)');
  assert.ok(!a.slice(img + 1).includes('--user'), 'no ACL --user on the command line (Task 4 sets ACLs)');
  assert.deepEqual(a.filter((x) => x.includes(SECRET)), [SECRET]);
  assert.deepEqual(flagValues(a, '--pull'), ['never']);
  for (const bad of ['-v', '--volume', '--mount', '--privileged', '--network']) assert.ok(!a.includes(bad));
});

test('dockerRunArgv refuses programmer misuse with a plain Error: tag image, bad run id, unknown service, bad secret', () => {
  const ok = { runId: RUN, name: 'postgres', secret: SECRET, home: HOME };
  for (const [spec, o] of [
    [{ image: 'postgres:17', version: '17' }, ok],
    [{ image: `postgres@sha256:${'a'.repeat(63)}`, version: '17' }, ok],
    [SPECS.postgres, { ...ok, runId: 'x y' }],
    [SPECS.postgres, { ...ok, runId: '--privileged' }],
    [SPECS.postgres, { ...ok, name: 'mysql' }],
    [SPECS.postgres, { ...ok, name: 'constructor' }],
    [SPECS.postgres, { ...ok, name: '__proto__' }],
    [SPECS.postgres, { ...ok, name: 'toString' }],
    [SPECS.postgres, { ...ok, secret: 'short' }],
    [SPECS.postgres, { ...ok, home: undefined }],
    [SPECS.postgres, { ...ok, home: '../x' }],
  ]) {
    assert.throws(() => S.dockerRunArgv(spec, o), (e) => e instanceof Error && !(e instanceof S.InfraFault));
  }
});

test('newSecret: two calls give different hex passwords', () => {
  const a = S.newSecret(); const b = S.newSecret();
  assert.match(a, /^[0-9a-f]{48}$/); assert.notEqual(a, b);
});

test('provisionServices: starts both, reads the loopback port back, waits ready, exposes admin info; stop removes with rm -f -v', async () => {
  const fake = createFakeDocker();
  const h = await provision(fake);
  const pg = h.postgres; const rd = h.redis;
  assert.equal(pg.port, 49153); assert.equal(rd.port, 49154);
  assert.equal(pg.ownerUrl, null); assert.equal(pg.appUrl, null); assert.equal(rd.url, null);
  assert.equal(pg.adminUrl, `postgres://postgres:${pg.adminPassword}@127.0.0.1:49153/postgres`);
  assert.equal(rd.adminUrl, `redis://:${rd.adminPassword}@127.0.0.1:49154`);
  assert.match(pg.containerId, /^[0-9a-f]{64}$/); assert.match(rd.containerId, /^[0-9a-f]{64}$/);
  assert.notEqual(pg.adminPassword, rd.adminPassword);
  const argvs = fake.calls.map((c) => c.argv);
  assert.ok(argvs.some((a) => a.join(' ') === `port ${pg.containerId} 5432/tcp`));
  assert.ok(argvs.some((a) => a.join(' ') === `exec ${pg.containerId} pg_isready -U postgres -h 127.0.0.1`));
  const rexec = fake.calls.filter((c) => c.argv[0] === 'exec' && c.argv.includes('redis-cli') && c.opts.input === undefined); // not the version check
  assert.ok(rexec.length >= 2, 'redis readiness polled');
  for (const c of rexec) {
    assert.deepEqual(c.argv, ['exec', '-e', 'REDISCLI_AUTH', rd.containerId, 'redis-cli', 'ping']);
    assert.equal(c.opts.env.REDISCLI_AUTH, rd.adminPassword);
  }
  assert.equal(fake.containers.size, 2);
  await h.stop();
  assert.equal(fake.containers.size, 0);
  const rms = fake.calls.filter((c) => c.argv[0] === 'rm').map((c) => c.argv.join(' '));
  assert.deepEqual(rms.sort(), [`rm -f -v ${pg.containerId}`, `rm -f -v ${rd.containerId}`].sort());
  await h.stop(); // idempotent: nothing more to remove, no throw
  assert.equal(fake.calls.filter((c) => c.argv[0] === 'rm').length, 2);
});

test('provisionServices: only the services configured are started', async () => {
  const fake = createFakeDocker();
  const h = await provision(fake, { redis: SPECS.redis });
  assert.equal(h.postgres, undefined); assert.ok(h.redis);
  assert.equal(fake.containers.size, 1);
  await h.stop();
});

test('passwords: different per run, never in labels, exec argv, other docker argv or JSON of the handles', async () => {
  const fake = createFakeDocker();
  const h1 = await provision(fake); const h2 = await provision(fake);
  const all = [...secretsOf(h1), ...secretsOf(h2)];
  assert.equal(new Set(all).size, 4);
  for (const c of fake.containers.values()) for (const [k, v] of Object.entries(c.labels)) for (const s of all) assert.ok(!k.includes(s) && !v.includes(s), 'secret in label');
  for (const c of fake.calls) {
    // only the redis run argv carries its own password (--requirepass), as asserted in the dockerRunArgv tests
    const allowed = c.argv[0] === 'run' && c.argv.includes(RD) ? c.argv[c.argv.indexOf('--requirepass') + 1] : null;
    for (const s of all) if (s !== allowed) assert.ok(!c.argv.some((a) => a.includes(s)), `secret in argv of ${c.argv[0]}`);
  }
  // postgres gets its password through the client env of `docker run`, by name in argv
  const pgRuns = fake.calls.filter((c) => c.argv[0] === 'run' && c.argv.includes(PG));
  assert.deepEqual(pgRuns.map((c) => c.opts.env.POSTGRES_PASSWORD), [h1.postgres.adminPassword, h2.postgres.adminPassword]);
  const json = JSON.stringify(h1);
  for (const s of secretsOf(h1)) assert.ok(!json.includes(s), 'secret in JSON of handles');
  const { inspect } = await import('node:util');
  for (const s of secretsOf(h1)) assert.ok(!inspect(h1, { depth: 5 }).includes(s), 'secret in inspect of handles');
  for (const k of ['postgres', 'redis']) {
    const spread = { ...h1[k] };
    assert.equal(spread.adminPassword, undefined); assert.equal(spread.adminUrl, undefined);
    assert.ok(!Object.keys(h1[k]).includes('adminPassword'));
    assert.match(h1[k].adminUrl, /@127\.0\.0\.1:/); // still readable by the driver
  }
  await h1.stop(); await h2.stop();
});

test('a docker run failure is an InfraFault, redacted, and the already started service is removed (all or nothing)', async () => {
  const fake = createFakeDocker({ failRun: ['redis'] });
  const err = await rejectsInfra(provision(fake), /redis/);
  assert.equal(fake.containers.size, 0, 'postgres container removed after redis failed');
  const pgRun = fake.calls.find((c) => c.argv[0] === 'run' && c.argv.includes(PG));
  const rdRun = fake.calls.find((c) => c.argv[0] === 'run' && c.argv.includes(RD));
  const pw = [pgRun.opts.env.POSTGRES_PASSWORD, rdRun.argv[rdRun.argv.indexOf('--requirepass') + 1]];
  for (const s of pw) { assert.ok(!err.message.includes(s), 'secret in error message'); assert.ok(!String(err.stack).includes(s)); }
  assert.match(err.message, /\[redacted\]/);
  assert.ok(fake.calls.some((c) => c.argv[0] === 'rm' && c.argv.join(' ').startsWith('rm -f -v ')));
});

test('a container that exits early is an InfraFault with its redacted log tail, and is removed', async () => {
  const fake = createFakeDocker({ exitEarly: ['postgres'] });
  const err = await rejectsInfra(provision(fake), /postgres.*exited/);
  assert.ok(fake.calls.some((c) => c.argv[0] === 'logs' && c.argv.includes('--tail') && c.argv.includes('20')));
  assert.match(err.message, /gave up/);
  assert.match(err.message, /\[redacted\]/);
  const run = fake.calls.find((c) => c.argv[0] === 'run');
  const pw = run.opts.env.POSTGRES_PASSWORD;
  assert.ok(!err.message.includes(pw));
  assert.equal(fake.containers.size, 0);
  assert.equal(fake.calls.filter((c) => c.argv[0] === 'run').length, 1, 'redis is not started after postgres failed');
});

test('readiness that never comes times out as InfraFault after the configured timeout, polling on the injected clock', async () => {
  const fake = createFakeDocker({ neverReady: ['redis'] });
  const c = clock();
  const err = await rejectsInfra(S.provisionServices(SPECS, { runId: RUN, docker: fake.docker, ...c, readyTimeoutMs: 5000, pollMs: 250 }), /redis.*not ready.*5 s/);
  assert.ok(c.now() >= 5000 && c.now() < 6000, `clock ${c.now()}`);
  const polls = fake.calls.filter((x) => x.argv.includes('redis-cli')).length;
  assert.ok(polls >= 15 && polls <= 22, `polls ${polls}`);
  assert.equal(fake.containers.size, 0, 'both removed');
  const rdArgv = fake.calls.find((x) => x.argv.includes(RD)).argv;
  const pw = rdArgv[rdArgv.indexOf('--requirepass') + 1];
  assert.ok(!err.message.includes(pw));
});

test('a port published on anything but 127.0.0.1 is refused as InfraFault and the container is removed', async () => {
  const fake = createFakeDocker({ portHost: '0.0.0.0' });
  await rejectsInfra(provision(fake), /127\.0\.0\.1/);
  assert.equal(fake.containers.size, 0);
  assert.equal(S.parsePublishedPort('127.0.0.1:49153\n'), 49153);
  for (const bad of ['0.0.0.0:49153', '127.0.0.1:49153\n[::]:49153', '[::1]:49153', '', 'garbage', '127.0.0.1:0', '127.0.0.1:99999']) assert.equal(S.parsePublishedPort(bad), null, bad);
});

test('a docker seam that throws (CLI missing) becomes an InfraFault', async () => {
  const docker = async () => { throw Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' }); };
  await rejectsInfra(S.provisionServices(SPECS, { runId: RUN, docker, ...clock() }), /ENOENT/);
});

test('stop() after a partial rm failure reports InfraFault and a retry removes what is left', async () => {
  const fake = createFakeDocker();
  const h = await provision(fake);
  fake.cfg.rmFails.add(h.redis.containerId);
  await rejectsInfra(h.stop(), /redis/);
  assert.equal(fake.containers.size, 1);
  fake.cfg.rmFails.clear();
  await h.stop();
  assert.equal(fake.containers.size, 0);
});

test('stop() treats an already removed container as removed', async () => {
  const fake = createFakeDocker();
  const h = await provision(fake);
  fake.containers.clear();
  await h.stop();
});

test('sweepContainers removes every labeled container and only those; runId narrows it', async () => {
  const fake = createFakeDocker();
  const a = fake.add({ labels: { 'factory.run': 'run-a' } });
  const b = fake.add({ labels: { 'factory.run': 'run-b' }, status: 'exited' });
  const other = fake.add({ labels: { 'com.example': 'x' } });
  const plain = fake.add();
  const one = await S.sweepContainers({ docker: fake.docker, runId: 'run-a' });
  assert.deepEqual(one.removed, [a.slice(0, 12)]);
  assert.ok(fake.calls.some((c) => c.argv.join(' ') === 'ps -aq --filter label=factory.run=run-a'));
  const rest = await S.sweepContainers({ docker: fake.docker });
  assert.deepEqual(rest.removed, [b.slice(0, 12)]);
  assert.ok(fake.calls.some((c) => c.argv.join(' ') === 'ps -aq --filter label=factory.run'));
  assert.ok(fake.calls.filter((c) => c.argv[0] === 'rm').every((c) => c.argv[1] === '-f' && c.argv[2] === '-v'));
  assert.deepEqual([...fake.containers.keys()].sort(), [other, plain].sort());
  assert.deepEqual(await S.sweepContainers({ docker: fake.docker }), { removed: [] });
  await assert.rejects(S.sweepContainers({ docker: fake.docker, runId: 'a b' }), (e) => !(e instanceof S.InfraFault));
});

test('listLabeled returns labeled containers, running or not', async () => {
  const fake = createFakeDocker();
  const a = fake.add({ labels: { 'factory.run': 'r1' } });
  const b = fake.add({ labels: { 'factory.run': 'r2' }, status: 'exited' });
  fake.add();
  assert.deepEqual((await S.listLabeled({ docker: fake.docker })).sort(), [a.slice(0, 12), b.slice(0, 12)].sort());
  const broken = async () => ({ code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' });
  await rejectsInfra(S.listLabeled({ docker: broken }), /Docker daemon/);
});

// Review fix: a container that was created but whose id never came back is still removed, by the run label.
for (const [label, inject, specs] of [
  ['created but failed to start', { failStart: ['postgres'] }, SPECS],
  ['the docker client timed out (seam throws)', { runThrows: ['postgres'] }, SPECS],
  ['exit 0 with stdout that is not an id', { runGarbage: ['postgres'] }, SPECS],
  ['the second service fails to start after the first is up', { failStart: ['redis'] }, SPECS],
  ['the second service times out after the first is up', { runThrows: ['redis'] }, SPECS],
]) {
  test(`all or nothing: ${label} leaves nothing labeled behind`, async () => {
    const fake = createFakeDocker(inject);
    fake.add({ labels: { 'factory.run': 'another-run' } });
    const unrelated = fake.add();
    await rejectsInfra(provision(fake, specs));
    assert.deepEqual(fake.calls.filter((c) => c.argv[0] === 'ps').map((c) => c.argv.join(' ')), [`ps -aq --filter label=factory.run=${RUN}`]);
    const left = [...fake.containers.values()];
    assert.equal(left.filter((c) => c.labels['factory.run'] === RUN).length, 0);
    assert.equal(left.length, 2, 'another run and unlabeled containers are left alone');
    assert.ok(fake.containers.has(unrelated));
  });
}

test('a cleanup failure is appended to the fault message, not swallowed', async () => {
  const fake = createFakeDocker({ failStart: ['postgres'] });
  const docker = async (argv, opts) => (argv[0] === 'ps' ? { code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' } : fake.docker(argv, opts));
  await rejectsInfra(S.provisionServices(SPECS, { runId: RUN, docker, ...clock() }), /cleanup: .*Docker daemon/);
});

test('a missing image (run --pull never) is an InfraFault that says to run deliver prepare', async () => {
  const fake = createFakeDocker({ missing: ['redis'] });
  const err = await rejectsInfra(provision(fake), /redis.*not present locally.*deliver prepare/);
  assert.ok(err.message.includes(RD));
  assert.equal(fake.containers.size, 0);
});

test('dockerCli: allowlisted env plus opts.env only, output cap, timeout', async (t) => {
  const fs = await import('node:fs'); const os = await import('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docker-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, 'fake-cli.mjs');
  fs.writeFileSync(script, `const [mode] = process.argv.slice(2);
if (mode === 'env') process.stdout.write(JSON.stringify(process.env));
if (mode === 'big') process.stdout.write('x'.repeat(100000));
if (mode === 'hang') setTimeout(() => {}, 60000);
if (mode === 'exit') { process.stderr.write('bad'); process.exit(3); }
`);
  const prev = { FOO_SECRET: process.env.FOO_SECRET, DOCKER_CONTEXT: process.env.DOCKER_CONTEXT };
  process.env.FOO_SECRET = 'leak-me'; process.env.DOCKER_CONTEXT = 'ctx-1';
  t.after(() => { for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  const r = await S.dockerCli([script, 'env'], { bin: process.execPath, env: { REDISCLI_AUTH: 'given' } });
  assert.equal(r.code, 0);
  const env = JSON.parse(r.stdout);
  assert.equal(env.FOO_SECRET, undefined, 'non-allowlisted var is not forwarded');
  assert.equal(env.REDISCLI_AUTH, 'given');
  assert.equal(env.DOCKER_CONTEXT, 'ctx-1');
  assert.equal(env.PATH, process.env.PATH);
  for (const k of Object.keys(env)) assert.ok(S.DOCKER_ENV_ALLOW.includes(k) || k === 'REDISCLI_AUTH' || /^__CF|^LC_CTYPE$/.test(k), `unexpected env ${k}`);
  const big = await S.dockerCli([script, 'big'], { bin: process.execPath, maxOutput: 1000 });
  assert.equal(big.stdout.length, 1000);
  const ex = await S.dockerCli([script, 'exit'], { bin: process.execPath });
  assert.deepEqual([ex.code, ex.stderr], [3, 'bad']);
  const t0 = Date.now();
  const hang = await S.dockerCli([script, 'hang'], { bin: process.execPath, timeoutMs: 300 });
  assert.equal(hang.code, 124); assert.match(hang.stderr, /timed out/);
  assert.ok(Date.now() - t0 < 5000);
});

// Final review I-1: app.services.*.version is enforced against the running server after it is ready.
test('version: the configured version must match the server (postgres SHOW server_version, redis INFO server); a mismatch is an InfraFault and nothing is left', async () => {
  assert.equal(S.versionMatches('17', '17.2'), true);
  assert.equal(S.versionMatches('17', '16.4'), false);
  assert.equal(S.versionMatches('17', '170'), false);
  assert.equal(S.versionMatches('7.2', '7.2.5'), true);
  assert.equal(S.versionMatches('7.2', '7.4.1'), false);
  assert.equal(S.versionMatches('17.2', '17'), false, 'a more specific pin needs that component');
  assert.equal(S.versionMatches('17', null), false, 'unreadable: no match');
  // matching versions: provisioned, and the checks ran against the real admin channels
  const good = createFakeDocker();
  const h = await provision(good);
  await h.stop();
  for (const [svc, want] of [['postgres', 'SHOW server_version;\n'], ['redis', 'INFO server\n']]) {
    assert.ok(good.calls.some((c) => c.argv.includes(svc === 'postgres' ? 'psql' : 'redis-cli') && c.opts.input === want), `${svc} version asked`);
  }
  // postgres 16 behind a digest configured as 17
  const pg16 = createFakeDocker({ serverVersion: { postgres: '16.4 (Debian 16.4-1.pgdg120+2)' } });
  const e1 = await rejectsInfra(provision(pg16), /postgres: the server reports version 16\.4, but app\.services\.postgres\.version is "17"/);
  assert.equal(e1.service, 'postgres');
  assert.equal([...pg16.containers.values()].length, 0, 'every container removed');
  // redis 6 configured as 7: postgres was started first and is removed too
  const rd6 = createFakeDocker({ serverVersion: { redis: '6.2.14' } });
  await rejectsInfra(provision(rd6), /redis: the server reports version 6\.2\.14, but app\.services\.redis\.version is "7"/);
  assert.equal([...rd6.containers.values()].length, 0);
  // no secret in the message
  for (const c of rd6.calls) for (const v of Object.values(c.opts?.env || {})) assert.ok(!String(e1.message).includes(v));
});

// Final review I-4: the home tag, and provisionServices labelling every container with its FACTORY_HOME's tag.
test('home tag: a 16-hex hash of the canonical FACTORY_HOME (never the path); provisioned containers carry it', async () => {
  const t = S.homeTag('/tmp/some/factory-home');
  assert.match(t, /^[0-9a-f]{16}$/);
  assert.equal(S.homeTag('/tmp/some/factory-home'), t);
  assert.notEqual(S.homeTag('/tmp/some/other-home'), t);
  const fake = createFakeDocker();
  const h = await provision(fake, SPECS, { home: HOME });
  for (const c of fake.containers.values()) assert.equal(c.labels['factory.home'], HOME);
  await h.stop();
  const dflt = createFakeDocker();
  const h2 = await provision(dflt);
  for (const c of dflt.containers.values()) assert.equal(c.labels['factory.home'], S.homeTag(), 'default: this process\'s FACTORY_HOME');
  await h2.stop();
});
