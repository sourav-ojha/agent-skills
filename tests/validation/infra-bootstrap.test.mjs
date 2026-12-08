// Phase 1c Task 4: database bootstrap, the protected template, per-scenario-run reset and the Redis builder ACL (services.mjs).
// Statement-text tests for the pure builders, then handle methods against the in-memory docker CLI. No Docker needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { REPO } from './helpers.mjs';

const LIB = path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts', 'lib');
const S = await import(path.join(LIB, 'services.mjs'));
const { createFakeDocker } = await import(path.join(REPO, 'tests', 'fixtures', 'fake-docker.mjs'));

const PG = `postgres@sha256:${'a'.repeat(64)}`;
const RD = `redis@sha256:${'b'.repeat(64)}`;
const SPECS = { postgres: { image: PG, version: '17', extensions: ['pgcrypto', 'uuid-ossp'] }, redis: { image: RD, version: '7' } };
const RUN = 'run-20261208-boot';
const OWNER_PW = 'd'.repeat(48);
const APP_PW = 'e'.repeat(48);
const NAMES = { db: 'app', owner: 'app_owner', app: 'app_user' };
const clock = () => { let t = 0; return { now: () => t, sleep: async (ms) => { t += ms; } }; };
const provision = (fake, specs = SPECS) => S.provisionServices(specs, { runId: RUN, docker: fake.docker, ...clock() });
const norm = (s) => s.replace(/\s+/g, ' ').trim();
const HOSTILE = ['x; DROP', 'App', '"x"', "x'y", '', '1abc', 'a'.repeat(32), 'a-b', 'a b', 'x\u0000', 'é'];

const rejectsInfra = async (p, re) => {
  let err;
  try { await p; } catch (e) { err = e; }
  assert.ok(err, 'expected a rejection');
  assert.ok(err instanceof S.InfraFault, `expected InfraFault, got ${err?.name}: ${err?.message}`);
  if (re) assert.match(err.message, re);
  return err;
};

// ---- pure builders -------------------------------------------------------------------------------------------------------

test('postgresBootstrapSql: owner and app are NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS login roles', () => {
  const sql = S.postgresBootstrapSql({ ...NAMES, extensions: [], ownerPassword: OWNER_PW, appPassword: APP_PW }).map(norm);
  for (const [role, pw] of [['app_owner', OWNER_PW], ['app_user', APP_PW]]) {
    const create = sql.filter((s) => s.startsWith(`CREATE ROLE "${role}" `));
    assert.equal(create.length, 1, role);
    for (const flag of ['LOGIN', 'NOSUPERUSER', 'NOCREATEROLE', 'NOCREATEDB', 'NOREPLICATION', 'NOBYPASSRLS']) assert.match(create[0], new RegExp(`\\b${flag}\\b`), `${role} ${flag}`);
    assert.ok(create[0].includes(`PASSWORD '${pw}'`), 'per-run password as a quoted literal');
  }
  // no role is ever granted anything that widens it
  assert.ok(!sql.some((s) => /\bGRANT\b.*\b(pg_execute_server_program|pg_read_server_files|pg_write_server_files|pg_signal_backend|postgres)\b/.test(s)));
  assert.ok(!sql.some((s) => /\b(SUPERUSER|CREATEROLE|CREATEDB|REPLICATION|BYPASSRLS)\b/.test(s.replace(/\bNO(SUPERUSER|CREATEROLE|CREATEDB|REPLICATION|BYPASSRLS)\b/g, ''))));
});

test('postgresBootstrapSql: owner owns the working database; app is a non-owner with CONNECT and table privileges via default privileges', () => {
  const sql = S.postgresBootstrapSql({ ...NAMES, extensions: [] }).map(norm);
  assert.ok(sql.includes('CREATE DATABASE "app" OWNER "app_owner";'));
  assert.ok(!sql.some((s) => /OWNER (TO )?"app_user"/.test(s)), 'app owns nothing');
  assert.ok(sql.includes('REVOKE ALL ON DATABASE "app" FROM PUBLIC;'), 'only owner and app connect');
  assert.ok(sql.includes('GRANT CONNECT, TEMPORARY ON DATABASE "app" TO "app_user";'));
  assert.ok(sql.includes('REVOKE CREATE ON SCHEMA public FROM PUBLIC;'));
  assert.ok(sql.includes('ALTER DEFAULT PRIVILEGES FOR ROLE "app_owner" GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "app_user";'));
  assert.ok(sql.includes('ALTER DEFAULT PRIVILEGES FOR ROLE "app_owner" GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO "app_user";'));
  assert.ok(sql.includes('ALTER DEFAULT PRIVILEGES FOR ROLE "app_owner" GRANT USAGE ON SCHEMAS TO "app_user";'));
  // the owner is never granted CREATE on the database (it already owns it; nothing extra for extensions)
  assert.ok(!sql.some((s) => /GRANT .*CREATE.* ON DATABASE/.test(s)));
  // no password literal when none is given: the role cannot log in by password
  assert.ok(sql.some((s) => s.startsWith('CREATE ROLE "app_owner"') && s.includes('PASSWORD NULL')));
});

test('postgresBootstrapSql: allowlisted extensions are created by the driver in the fresh database; owner is denied CREATE/ALTER EXTENSION', () => {
  const sql = S.postgresBootstrapSql({ ...NAMES, extensions: ['pgcrypto', 'uuid-ossp', 'citext'] }).map(norm);
  const connects = sql.filter((s) => s.startsWith('\\'));
  assert.deepEqual(connects, ['\\connect app'], 'one \\connect, to the freshly created working database, before any builder phase');
  const at = sql.indexOf('\\connect app');
  const exts = sql.filter((s) => s.startsWith('CREATE EXTENSION'));
  assert.deepEqual(exts, ['CREATE EXTENSION IF NOT EXISTS "pgcrypto";', 'CREATE EXTENSION IF NOT EXISTS "uuid-ossp";', 'CREATE EXTENSION IF NOT EXISTS "citext";']);
  for (const e of exts) assert.ok(sql.indexOf(e) > at, 'extensions are created inside the working database');
  // the guard: an event trigger owned by the superuser that rejects CREATE/ALTER EXTENSION by any non-superuser with 42501
  const trig = sql.find((s) => s.startsWith('CREATE EVENT TRIGGER'));
  assert.ok(trig && /ON ddl_command_end WHEN TAG IN \('CREATE EXTENSION', 'ALTER EXTENSION'\)/.test(trig), trig);
  const fn = sql.find((s) => s.startsWith('CREATE FUNCTION factory_guard.deny_extension()'));
  assert.ok(fn && fn.includes("ERRCODE = '42501'") && fn.includes('rolsuper'));
  assert.ok(sql.indexOf(trig) > sql.indexOf(exts[exts.length - 1]), 'guard installed after the driver created the extensions');
  assert.ok(sql.includes('REVOKE ALL ON SCHEMA factory_guard FROM PUBLIC;'));
  // everything before the \connect is cluster-level and runs in the postgres maintenance database
  for (const s of sql.slice(0, at)) assert.match(s, /^(CREATE ROLE|CREATE DATABASE|REVOKE ALL ON DATABASE|REVOKE CONNECT, TEMPORARY ON DATABASE|GRANT CONNECT)/, s);
  // builder roles cannot connect to the maintenance databases either
  assert.ok(sql.includes('REVOKE CONNECT, TEMPORARY ON DATABASE postgres FROM PUBLIC;'));
  assert.ok(sql.includes('REVOKE CONNECT, TEMPORARY ON DATABASE template1 FROM PUBLIC;'));
});

test('postgresBootstrapSql: extension allowlist; unknown names are refused with a plain Error', () => {
  assert.deepEqual([...S.PG_EXTENSIONS_ALLOWED].sort(), ['btree_gin', 'btree_gist', 'citext', 'hstore', 'ltree', 'pg_trgm', 'pgcrypto', 'uuid-ossp'].sort());
  for (const bad of ['plperlu', 'adminpack', 'file_fdw', 'dblink', 'postgres_fdw', 'PGCRYPTO', 'pgcrypto"; DROP', '', 'plpython3u', 'pg_read_file']) {
    assert.throws(() => S.postgresBootstrapSql({ ...NAMES, extensions: [bad] }), (e) => e instanceof Error && !(e instanceof S.InfraFault) && /extension/.test(e.message), bad);
  }
  assert.throws(() => S.postgresBootstrapSql({ ...NAMES, extensions: 'pgcrypto' }));
});

test('identifier validation rejects hostile names in every builder; password literals must be hex', () => {
  for (const bad of HOSTILE) {
    for (const k of ['db', 'owner', 'app']) assert.throws(() => S.postgresBootstrapSql({ ...NAMES, [k]: bad, extensions: [] }), Error, `${k}=${JSON.stringify(bad)}`);
    assert.throws(() => S.snapshotTemplateSql(bad, 'tpl'), Error);
    assert.throws(() => S.snapshotTemplateSql('app', bad), Error);
    assert.throws(() => S.cloneFromTemplateSql(bad, 'tpl', NAMES), Error);
    assert.throws(() => S.cloneFromTemplateSql('app', bad, NAMES), Error);
    assert.throws(() => S.cloneFromTemplateSql('app', 'tpl', { ...NAMES, owner: bad }), Error);
    assert.throws(() => S.redisAclCommands({ builderUser: bad, builderPassword: OWNER_PW }), Error);
  }
  for (const k of ['db', 'owner', 'app']) for (const reserved of ['postgres', 'template0', 'template1', 'public', 'pg_x']) assert.throws(() => S.postgresBootstrapSql({ ...NAMES, [k]: reserved, extensions: [] }), Error, reserved);
  assert.throws(() => S.postgresBootstrapSql({ ...NAMES, owner: 'app_user', extensions: [] }), Error, 'owner and app must differ');
  assert.throws(() => S.snapshotTemplateSql('app', 'app'), Error);
  for (const pw of ["x' OR '1", 'short', 'A'.repeat(48), `${'a'.repeat(47)}'`]) {
    assert.throws(() => S.postgresBootstrapSql({ ...NAMES, extensions: [], ownerPassword: pw }), Error);
    assert.throws(() => S.redisAclCommands({ builderUser: 'app', builderPassword: pw }), Error);
  }
  assert.equal(S.sqlIdent('app_owner'), '"app_owner"');
  assert.equal(S.sqlLiteral("it's"), "'it''s'");
  assert.throws(() => S.sqlLiteral('a\\b'));
  assert.throws(() => S.sqlLiteral('a\u0000b'));
});

const LOCK_APP = `DO $lock$ BEGIN IF EXISTS (SELECT 1 FROM pg_catalog.pg_database WHERE datname = 'app') THEN ALTER DATABASE "app" WITH IS_TEMPLATE false; ALTER DATABASE "app" WITH ALLOW_CONNECTIONS false; END IF; END $lock$;`;
const ATTRS = "LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS CONNECTION LIMIT -1 VALID UNTIL 'infinity'";

test('snapshotTemplateSql: lock the source, terminate, snapshot, datallowconn = false (ALLOW_CONNECTIONS false), REVOKE CONNECT FROM PUBLIC, reopen the source', () => {
  const sql = S.snapshotTemplateSql('app', 'app_template').map(norm);
  assert.ok(!sql.some((s) => s.startsWith('\\')), 'no \\connect: the driver stays in the postgres database');
  assert.deepEqual(sql, [
    LOCK_APP,
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'app' AND pid <> pg_backend_pid();",
    'DROP DATABASE IF EXISTS "app_template" WITH (FORCE);',
    'CREATE DATABASE "app_template" TEMPLATE "app";',
    'ALTER DATABASE "app_template" WITH ALLOW_CONNECTIONS false;',
    'REVOKE CONNECT, TEMPORARY ON DATABASE "app_template" FROM PUBLIC;',
    'ALTER DATABASE "app" WITH ALLOW_CONNECTIONS true;',
  ]);
  assert.ok(!sql.some((s) => /OWNER/.test(s)), 'the template stays owned by the driver superuser: builder roles cannot alter it');
});

test('cloneFromTemplateSql: IS_TEMPLATE false and no new connections, terminate, DROP WITH (FORCE), CREATE closed, connect rights, role reset, open last', () => {
  assert.throws(() => S.cloneFromTemplateSql('app', 'app_template'), Error, 'owner and app are required');
  const sql = S.cloneFromTemplateSql('app', 'app_template', { ...NAMES, ownerPassword: OWNER_PW, appPassword: APP_PW }).map(norm);
  assert.deepEqual(sql, [
    LOCK_APP,
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'app' AND pid <> pg_backend_pid();",
    'DROP DATABASE IF EXISTS "app" WITH (FORCE);',
    'CREATE DATABASE "app" TEMPLATE "app_template" OWNER "app_owner" ALLOW_CONNECTIONS false;',
    'REVOKE ALL ON DATABASE "app" FROM PUBLIC;',
    'GRANT CONNECT, TEMPORARY ON DATABASE "app" TO "app_user";',
    `ALTER ROLE "app_owner" WITH ${ATTRS} PASSWORD '${OWNER_PW}';`,
    `ALTER ROLE "app_user" WITH ${ATTRS} PASSWORD '${APP_PW}';`,
    ...S.resetClusterStateSql().map(norm),
    'ALTER DATABASE "app" WITH ALLOW_CONNECTIONS true;',
  ]);
  assert.equal(sql.filter((x) => /ALLOW_CONNECTIONS true/.test(x)).length, 1, 'opened exactly once, last');
  assert.throws(() => S.cloneFromTemplateSql('app', 'app_template', { ...NAMES, appPassword: "x'; DROP" }), Error);
});

test('resetRolesSql: the bootstrap attribute set and passwords; bootstrap creates the roles with the same attributes', () => {
  assert.deepEqual(S.resetRolesSql({ owner: 'app_owner', app: 'app_user', ownerPassword: OWNER_PW, appPassword: APP_PW }), [
    `ALTER ROLE "app_owner" WITH ${ATTRS} PASSWORD '${OWNER_PW}';`,
    `ALTER ROLE "app_user" WITH ${ATTRS} PASSWORD '${APP_PW}';`,
  ]);
  const boot = S.postgresBootstrapSql({ ...NAMES, extensions: [], ownerPassword: OWNER_PW, appPassword: APP_PW });
  assert.ok(boot.includes(`CREATE ROLE "app_owner" WITH ${ATTRS} PASSWORD '${OWNER_PW}';`));
  for (const bad of HOSTILE) assert.throws(() => S.resetRolesSql({ owner: bad, app: 'app_user' }), Error);
  assert.throws(() => S.resetRolesSql({ owner: 'app_user', app: 'app_user' }), Error);
});

test('resetClusterStateSql: empties pg_db_role_setting with ALTER ROLE / ALTER DATABASE ... RESET ALL, from postgres', () => {
  const sql = S.resetClusterStateSql().map(norm);
  assert.ok(!sql.some((s) => s.startsWith('\\')));
  const body = sql.join('\n');
  assert.match(body, /pg_db_role_setting/);
  assert.match(body, /ALTER ROLE %I RESET ALL/);
  assert.match(body, /ALTER DATABASE %I RESET ALL/);
  assert.match(body, /ALTER ROLE %I IN DATABASE %I RESET ALL/);
  assert.match(S.ROLE_SETTINGS_COUNT_SQL, /^SELECT count\(\*\) FROM pg_db_role_setting;$/);
});

test('redisAclCommands: one ACL SETUSER with an explicit allowlist; forbidden commands excluded; no categories', () => {
  const cmds = S.redisAclCommands({ builderUser: 'app', builderPassword: APP_PW });
  assert.equal(cmds.length, 1);
  const c = cmds[0];
  assert.deepEqual(c.slice(0, 8), ['ACL', 'SETUSER', 'app', 'reset', 'on', `>${APP_PW}`, '~*', '&*']);
  assert.equal(c[8], '-@all', 'everything off, then the allowlist');
  const allowed = c.slice(9);
  assert.ok(allowed.every((x) => /^\+[a-z]+(\|[a-z]+)?$/.test(x)), 'only +command or +command|subcommand, never +@category');
  const has = (x) => allowed.includes(`+${x}`);
  for (const need of ['info', 'ping', 'select', 'eval', 'evalsha', 'script|load', 'script|exists', 'client|setname', 'client|setinfo', 'client|id',
    'set', 'get', 'del', 'exists', 'expire', 'pexpire', 'ttl', 'pttl', 'incr', 'decr', 'incrby', 'hset', 'hget', 'hgetall', 'hdel', 'hincrby', 'hmget',
    'lpush', 'rpush', 'lpop', 'rpop', 'lrange', 'llen', 'lrem', 'lmove', 'blmove', 'brpoplpush', 'rpoplpush', 'zadd', 'zrem', 'zrange', 'zrangebyscore',
    'zcard', 'zscore', 'zincrby', 'zpopmin', 'bzpopmin', 'sadd', 'srem', 'smembers', 'sismember', 'xadd', 'xread', 'xrange', 'xrevrange', 'xlen', 'xdel', 'xtrim',
    'xgroup', 'xack', 'xreadgroup', 'publish', 'subscribe', 'psubscribe', 'unsubscribe', 'punsubscribe', 'multi', 'exec', 'discard', 'watch', 'unwatch',
    'keys', 'scan', 'expireat', 'type', 'hello', 'auth', 'quit', 'time']) assert.ok(has(need), `missing ${need}`);
  for (const bad of ['config', 'module', 'debug', 'replicaof', 'slaveof', 'save', 'bgsave', 'bgrewriteaof', 'function', 'fcall', 'fcall_ro', 'script', 'script|flush',
    'script|kill', 'script|debug', 'flushall', 'flushdb', 'shutdown', 'acl', 'monitor', 'migrate', 'restore', 'sync', 'psync', 'swapdb', 'client|kill',
    'client|list', 'client', 'failover', 'cluster', 'lastsave', 'latency', 'memory', 'object', 'sort', 'wait']) {
    assert.ok(!has(bad), `forbidden ${bad}`);
  }
  assert.ok(!allowed.some((x) => /^\+(config|module|debug|acl|function|flushall|flushdb|shutdown|monitor)\b/.test(x)));
  assert.deepEqual(S.REDIS_BUILDER_COMMANDS, allowed.map((x) => x.slice(1)));
});

// ---- handle methods against the fake docker ------------------------------------------------------------------------------

const psqlCalls = (fake) => fake.calls.filter((c) => c.argv[0] === 'exec' && c.argv.includes('psql'));
const redisCliCalls = (fake) => fake.calls.filter((c) => c.argv[0] === 'exec' && c.argv.includes('redis-cli') && c.opts.input !== undefined && c.opts.input !== 'INFO server\n'); // not the version check

test('postgres.bootstrap: roles, database, extensions; ownerUrl and appUrl are 127.0.0.1 URLs with per-run passwords; SQL only on stdin', async () => {
  const fake = createFakeDocker();
  const h = await provision(fake);
  const pg = h.postgres;
  assert.equal(pg.ownerUrl, null);
  await pg.bootstrap();
  const m1 = /^postgres:\/\/app_owner:([0-9a-f]{48})@127\.0\.0\.1:(\d+)\/app$/.exec(pg.ownerUrl);
  const m2 = /^postgres:\/\/app_user:([0-9a-f]{48})@127\.0\.0\.1:(\d+)\/app$/.exec(pg.appUrl);
  assert.ok(m1 && m2, `${pg.ownerUrl} ${pg.appUrl}`);
  assert.equal(Number(m1[2]), pg.port);
  const secrets = [pg.adminPassword, m1[1], m2[1], h.redis.adminPassword];
  assert.equal(new Set(secrets).size, 4, 'distinct per-run passwords');
  const calls = psqlCalls(fake);
  assert.ok(calls.length >= 1);
  for (const c of calls) {
    assert.deepEqual(c.argv, ['exec', '-i', '-e', 'PGPASSWORD', pg.containerId, 'psql', '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres']);
    assert.equal(c.opts.env.PGPASSWORD, pg.adminPassword);
  }
  const input = calls.map((c) => c.opts.input).join('\n');
  assert.ok(input.includes(`PASSWORD '${m1[1]}'`) && input.includes(`PASSWORD '${m2[1]}'`), 'role passwords go to psql on stdin');
  assert.ok(input.includes('CREATE EXTENSION IF NOT EXISTS "pgcrypto";') && input.includes('CREATE EXTENSION IF NOT EXISTS "uuid-ossp";'));
  for (const c of fake.calls) for (const s of secrets) assert.ok(c.argv[0] === 'run' || !c.argv.some((a) => a.includes(s)), `secret in argv of ${c.argv.join(' ').slice(0, 60)}`);
  // methods are not enumerable and admin info stays hidden from JSON
  const json = JSON.stringify(h);
  assert.ok(!json.includes(pg.adminPassword) && !json.includes(h.redis.adminPassword));
  assert.ok(!Object.keys(pg).includes('bootstrap'));
  await assert.rejects(pg.bootstrap(), (e) => !(e instanceof S.InfraFault) && /bootstrap already running or done/.test(e.message), 'bootstrap twice is a programmer error');
  await h.stop();
});

test('postgres.bootstrap refuses a non-allowlisted extension before anything starts', async () => {
  const fake = createFakeDocker();
  await assert.rejects(provision(fake, { postgres: { ...SPECS.postgres, extensions: ['plperlu'] } }), (e) => !(e instanceof S.InfraFault) && /extension/.test(e.message));
  assert.equal(fake.calls.length, 0);
});

test('snapshotTemplate, cloneFromTemplate (with reset) and assertClean run as the driver in the postgres database only', async () => {
  const fake = createFakeDocker();
  const h = await provision(fake);
  const pg = h.postgres;
  await assert.rejects(pg.snapshotTemplate(), (e) => !(e instanceof S.InfraFault), 'snapshot before bootstrap');
  await assert.rejects(pg.cloneFromTemplate(), (e) => !(e instanceof S.InfraFault), 'clone before bootstrap');
  await pg.bootstrap();
  await assert.rejects(pg.cloneFromTemplate(), (e) => !(e instanceof S.InfraFault), 'clone before snapshot');
  const before = psqlCalls(fake).length;
  await pg.snapshotTemplate();
  const owner = pg.ownerUrl; const app = pg.appUrl;
  await pg.cloneFromTemplate();
  await pg.assertClean();
  assert.equal(pg.ownerUrl, owner); assert.equal(pg.appUrl, app);
  const later = psqlCalls(fake).slice(before);
  for (const c of later) {
    assert.ok(!/^\\/m.test(c.opts.input), 'no \\connect after bootstrap: the driver never connects to a database builder code touched');
    assert.deepEqual(c.argv.slice(-2), ['-d', 'postgres']);
    assert.equal(c.argv.filter((a) => a === '-d').length, 1);
  }
  const text = later.map((c) => c.opts.input).join('\n');
  assert.match(text, /CREATE DATABASE "app_template" TEMPLATE "app";/);
  assert.match(text, /ALLOW_CONNECTIONS false/);
  assert.match(text, /DROP DATABASE IF EXISTS "app" WITH \(FORCE\);[\s\S]*CREATE DATABASE "app" TEMPLATE "app_template" OWNER "app_owner" ALLOW_CONNECTIONS false;[\s\S]*ALTER DATABASE "app" WITH ALLOW_CONNECTIONS true;/);
  assert.match(text, /pg_db_role_setting[\s\S]*RESET ALL/, 'clone also resets cluster-wide role settings');
  assert.match(later[later.length - 1].opts.input, /SELECT count\(\*\) FROM pg_db_role_setting;/);
  await h.stop();
});

test('cloneFromTemplate empties role settings left by a scenario run; assertClean fails closed', async () => {
  const fake = createFakeDocker();
  const h = await provision(fake);
  const pg = h.postgres;
  await pg.bootstrap(); await pg.snapshotTemplate();
  const c = fake.containers.get(pg.containerId);
  c.pgRoleSettings = 2; // a scenario run did ALTER ROLE ... SET and ALTER DATABASE ... SET
  await rejectsInfra(pg.assertClean(), /pg_db_role_setting.*2/);
  await pg.cloneFromTemplate();
  assert.equal(c.pgRoleSettings, 0);
  await pg.assertClean();
  // reset that does not take effect: assertClean catches it
  fake.cfg.resetIneffective = true; c.pgRoleSettings = 1;
  await pg.cloneFromTemplate();
  await rejectsInfra(pg.assertClean(), /not empty/);
  // the count query fails or returns garbage: fail closed, never "clean"
  fake.cfg.resetIneffective = false; c.pgRoleSettings = 0;
  fake.cfg.pgFail = /pg_db_role_setting/;
  await rejectsInfra(pg.assertClean(), /assertClean/);
  fake.cfg.pgFail = null;
  fake.cfg.pgCountOutput = 'ERROR\n';
  await rejectsInfra(pg.assertClean(), /assertClean/);
  fake.cfg.pgCountOutput = '';
  await rejectsInfra(pg.assertClean(), /assertClean/);
  fake.cfg.pgCountOutput = '0\n1\n';
  await rejectsInfra(pg.assertClean(), /assertClean/);
  fake.cfg.pgCountOutput = null;
  await pg.assertClean();
  await h.stop();
});

test('a failing psql step is a redacted InfraFault (admin and role passwords never in the message)', async () => {
  const fake = createFakeDocker();
  const h = await provision(fake);
  fake.cfg.pgFail = /CREATE ROLE/;
  const err = await rejectsInfra(h.postgres.bootstrap(), /bootstrap/);
  const input = psqlCalls(fake).at(-1).opts.input;
  const pws = [...input.matchAll(/PASSWORD '([0-9a-f]+)'/g)].map((m) => m[1]);
  assert.equal(pws.length, 2);
  for (const s of [...pws, h.postgres.adminPassword]) assert.ok(!err.message.includes(s), 'secret in error');
  assert.match(err.message, /\[redacted\]/, 'the fake echoes the failing statement, as psql does');
  assert.equal(h.postgres.ownerUrl, null, 'urls stay unset when bootstrap fails');
  fake.cfg.pgFail = null;
  await h.stop();
});

test('regression: the owner marked the working database IS_TEMPLATE; cloneFromTemplate still drops and re-clones it', async () => {
  const fake = createFakeDocker();
  const h = await provision(fake);
  const pg = h.postgres;
  await pg.bootstrap(); await pg.snapshotTemplate();
  const c = fake.containers.get(pg.containerId);
  // the fake really refuses the drop without the undo: the statements of the first version of the clone fail
  c.pgIsTemplate = true;
  const old = S.cloneFromTemplateSql('app', 'app_template', NAMES).filter((x) => !x.startsWith('DO $lock$'));
  const r = await fake.docker(['exec', '-i', '-e', 'PGPASSWORD', pg.containerId, 'psql', '-d', 'postgres'], { env: { PGPASSWORD: pg.adminPassword }, input: old.join('\n') });
  assert.match(r.stderr, /cannot drop a template database/);
  await pg.cloneFromTemplate();
  assert.equal(c.pgIsTemplate, false);
  await pg.assertClean();
  // the same in the snapshot: IS_TEMPLATE on the source is undone first
  assert.match(psqlCalls(fake).find((x) => x.opts.input.includes('CREATE DATABASE "app_template"')).opts.input, /^DO \$lock\$[\s\S]*IS_TEMPLATE false[\s\S]*pg_terminate_backend/);
  await h.stop();
});

test('cloneFromTemplate puts role passwords back: a password changed by the role itself does not survive', async () => {
  const fake = createFakeDocker();
  const h = await provision(fake);
  const pg = h.postgres;
  await pg.bootstrap(); await pg.snapshotTemplate();
  const c = fake.containers.get(pg.containerId);
  const pwOf = (u) => new URL(u).password;
  assert.deepEqual(c.pgRolePasswords, { app_owner: pwOf(pg.ownerUrl), app_user: pwOf(pg.appUrl) });
  c.pgRolePasswords.app_user = 'changed'; c.pgRolePasswords.app_owner = 'changed';
  await pg.cloneFromTemplate();
  assert.deepEqual(c.pgRolePasswords, { app_owner: pwOf(pg.ownerUrl), app_user: pwOf(pg.appUrl) });
  const input = psqlCalls(fake).at(-1).opts.input;
  assert.ok(input.indexOf('CREATE DATABASE "app" TEMPLATE') < input.indexOf('ALTER ROLE "app_owner" WITH'));
  for (const x of fake.calls) for (const s of [pwOf(pg.ownerUrl), pwOf(pg.appUrl)]) assert.ok(!x.argv.some((a) => a.includes(s)), 'role password in argv');
  await h.stop();
});

// A clone or snapshot that fails partway: the working database is left closed, and a retry recovers.
for (const [label, at] of [
  ['right after CREATE (at the REVOKE)', /REVOKE ALL ON DATABASE "app" FROM PUBLIC;/],
  ['at the GRANT', /GRANT CONNECT, TEMPORARY ON DATABASE "app"/],
  ['at the owner role reset', /ALTER ROLE "app_owner" WITH/],
  ['at the app role reset', /ALTER ROLE "app_user" WITH/],
  ['at the cluster-state (pg_db_role_setting) reset', /DO \$reset\$/],
  ['at the final ALLOW_CONNECTIONS true', /ALTER DATABASE "app" WITH ALLOW_CONNECTIONS true;/],
]) {
  test(`cloneFromTemplate failing ${label} leaves the database closed; a retry recovers`, async () => {
    const fake = createFakeDocker();
    const h = await provision(fake);
    const pg = h.postgres;
    await pg.bootstrap(); await pg.snapshotTemplate();
    const c = fake.containers.get(pg.containerId);
    assert.deepEqual([c.pgDbExists, c.pgDbOpen], [true, true]);
    c.pgRolePasswords.app_user = 'changed'; c.pgIsTemplate = true; c.pgRoleSettings = 3;
    fake.cfg.pgFailAt = at;
    await rejectsInfra(pg.cloneFromTemplate(), /cloneFromTemplate/);
    assert.deepEqual([c.pgDbExists, c.pgDbOpen], [true, false], 'half-made database exists but accepts no connections');
    const last = psqlCalls(fake).at(-1).opts.input.trim().split('\n').at(-1);
    assert.equal(last, 'ALTER DATABASE "app" WITH ALLOW_CONNECTIONS true;', 'nothing follows the statement that opens the database');
    fake.cfg.pgFailAt = null;
    await pg.cloneFromTemplate();
    assert.deepEqual([c.pgDbExists, c.pgDbOpen, c.pgIsTemplate], [true, true, false]);
    assert.equal(c.pgRolePasswords.app_user, new URL(pg.appUrl).password);
    assert.equal(c.pgRoleSettings, 0);
    await pg.assertClean();
    await pg.cloneFromTemplate(); // and again: idempotent
    assert.equal(c.pgDbOpen, true);
    await h.stop();
  });
}

test('cloneFromTemplate failing before the DROP (terminate) leaves the old database closed; a retry recovers', async () => {
  const fake = createFakeDocker();
  const h = await provision(fake);
  const pg = h.postgres;
  await pg.bootstrap(); await pg.snapshotTemplate();
  const c = fake.containers.get(pg.containerId);
  fake.cfg.pgFailAt = /SELECT pg_terminate_backend/;
  await rejectsInfra(pg.cloneFromTemplate());
  assert.deepEqual([c.pgDbExists, c.pgDbOpen], [true, false]);
  fake.cfg.pgFailAt = /CREATE DATABASE "app" TEMPLATE/; // dropped, not yet re-created
  await rejectsInfra(pg.cloneFromTemplate());
  assert.deepEqual([c.pgDbExists, c.pgDbOpen], [false, false]);
  fake.cfg.pgFailAt = null;
  await pg.cloneFromTemplate();
  assert.deepEqual([c.pgDbExists, c.pgDbOpen], [true, true]);
  await h.stop();
});

test('snapshotTemplate failing partway leaves the working database closed; a retry recovers and clones work', async () => {
  const fake = createFakeDocker();
  const h = await provision(fake);
  const pg = h.postgres;
  await pg.bootstrap();
  const c = fake.containers.get(pg.containerId);
  for (const at of [/CREATE DATABASE "app_template"/, /REVOKE CONNECT, TEMPORARY ON DATABASE "app_template"/, /ALTER DATABASE "app" WITH ALLOW_CONNECTIONS true;/]) {
    fake.cfg.pgFailAt = at;
    await rejectsInfra(pg.snapshotTemplate(), /snapshotTemplate/);
    assert.equal(c.pgDbOpen, false, `closed after a failure at ${at}`);
    const n = psqlCalls(fake).length;
    await assert.rejects(pg.cloneFromTemplate(), (e) => !(e instanceof S.InfraFault) && /snapshotTemplate first/.test(e.message), 'no clone from a failed snapshot');
    assert.equal(psqlCalls(fake).length, n, 'the refused clone ran nothing');
    assert.deepEqual([c.pgDbExists, c.pgDbOpen], [true, false], 'and the working database is still closed');
  }
  fake.cfg.pgFailAt = null;
  await pg.snapshotTemplate();
  assert.equal(c.pgDbOpen, true);
  await pg.cloneFromTemplate(); await pg.assertClean();
  assert.equal(c.pgDbOpen, true);
  await h.stop();
});

test('a re-snapshot that fails after an earlier success leaves no template to clone from until a snapshot succeeds', async () => {
  const fake = createFakeDocker();
  const h = await provision(fake);
  const pg = h.postgres;
  await pg.bootstrap(); await pg.snapshotTemplate(); await pg.cloneFromTemplate();
  const c = fake.containers.get(pg.containerId);
  // the re-snapshot drops the old template before it fails, so a clone now would have nothing to copy
  fake.cfg.pgFailAt = /CREATE DATABASE "app_template"/;
  await rejectsInfra(pg.snapshotTemplate(), /snapshotTemplate/);
  assert.match(psqlCalls(fake).at(-1).opts.input, /DROP DATABASE IF EXISTS "app_template"[\s\S]*CREATE DATABASE "app_template"/);
  assert.equal(c.pgDbOpen, false);
  fake.cfg.pgFailAt = null;
  const n = psqlCalls(fake).length;
  await assert.rejects(pg.cloneFromTemplate(), (e) => !(e instanceof S.InfraFault) && /snapshotTemplate first/.test(e.message));
  assert.equal(psqlCalls(fake).length, n);
  await pg.snapshotTemplate();
  await pg.cloneFromTemplate(); await pg.assertClean();
  assert.equal(c.pgDbOpen, true);
  await h.stop();
});

test('redis.restart: a failed ACL re-apply leaves port and url as they were', async () => {
  const fake = createFakeDocker();
  const h = await provision(fake);
  const rd = h.redis;
  await rd.bootstrap();
  const [port, url] = [rd.port, rd.url];
  fake.cfg.redisReply = 'ERR simulated';
  await rejectsInfra(rd.restart(), /ACL/);
  assert.deepEqual([rd.port, rd.url], [port, url]);
  fake.cfg.redisReply = null;
  await rd.restart();
  assert.notEqual(rd.port, port);
  await h.stop();
});

test('redis.bootstrap: builder ACL user over stdin, url with the builder user; restart re-applies the ACL and re-reads the port', async () => {
  const fake = createFakeDocker();
  const h = await provision(fake);
  const rd = h.redis;
  assert.equal(rd.url, null);
  await assert.rejects(rd.restart(), (e) => !(e instanceof S.InfraFault), 'restart before bootstrap');
  await rd.bootstrap();
  const m = /^redis:\/\/app:([0-9a-f]{48})@127\.0\.0\.1:(\d+)$/.exec(rd.url);
  assert.ok(m, rd.url);
  assert.notEqual(m[1], rd.adminPassword);
  const c = fake.containers.get(rd.containerId);
  assert.deepEqual([...c.aclUsers], ['app']);
  const cli = redisCliCalls(fake);
  assert.equal(cli.length, 1);
  assert.deepEqual(cli[0].argv, ['exec', '-i', '-e', 'REDISCLI_AUTH', rd.containerId, 'redis-cli']);
  assert.equal(cli[0].opts.env.REDISCLI_AUTH, rd.adminPassword);
  assert.ok(cli[0].opts.input.startsWith('ACL SETUSER app reset on >'));
  assert.ok(cli[0].opts.input.includes(`>${m[1]}`));
  // restart: docker restart, wait ready, ACL users are gone (tmpfs, no aclfile) and are re-applied; the port may change
  const oldPort = rd.port;
  await rd.restart();
  assert.ok(fake.calls.some((x) => x.argv.join(' ') === `restart ${rd.containerId}`));
  assert.deepEqual([...c.aclUsers], ['app'], 'ACL re-applied after restart');
  assert.equal(redisCliCalls(fake).length, 2);
  assert.notEqual(rd.port, oldPort, 'the fake reassigns the published port on restart');
  assert.equal(rd.url, `redis://app:${m[1]}@127.0.0.1:${rd.port}`, 'same builder password, new port');
  assert.equal(rd.adminUrl, `redis://:${rd.adminPassword}@127.0.0.1:${rd.port}`);
  assert.ok(!JSON.stringify(rd).includes(rd.adminPassword));
  for (const x of fake.calls) for (const s of [m[1], rd.adminPassword]) assert.ok(x.argv[0] === 'run' || !x.argv.some((a) => a.includes(s)), `secret in argv ${x.argv[0]}`);
  await h.stop();
});

test('redis: an ACL reply that is not OK, or a failed restart, is an InfraFault', async () => {
  const fake = createFakeDocker();
  const h = await provision(fake);
  fake.cfg.redisReply = 'ERR Error in ACL SETUSER modifier';
  await rejectsInfra(h.redis.bootstrap(), /ACL/);
  fake.cfg.redisReply = null;
  await h.redis.bootstrap();
  fake.cfg.restartFails = true;
  await rejectsInfra(h.redis.restart(), /restart/);
  await h.stop();
});

test('dockerCli feeds opts.input to stdin', async (t) => {
  const fs = await import('node:fs'); const os = await import('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docker-cli-in-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, 'cat.mjs');
  fs.writeFileSync(script, 'let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => process.stdout.write(s.toUpperCase()));');
  const r = await S.dockerCli([script], { bin: process.execPath, input: 'select 1;\n' });
  assert.deepEqual([r.code, r.stdout], [0, 'SELECT 1;\n']);
});
