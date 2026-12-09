import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpDir } from './helpers.mjs';
import { inventory } from '../../skills/delivery-orchestrator/core/scripts/lib/adoptinv.mjs';
import { draftConfig } from '../../skills/delivery-orchestrator/core/scripts/lib/adoptdraft.mjs';
import { parseConfig } from '../../skills/delivery-orchestrator/core/scripts/lib/config.mjs';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'adopt');
const copy = (name) => { const d = tmpDir('adopt-draft-'); fs.cpSync(path.join(FIX, name), d, { recursive: true }); return d; };
const write = (d, rel, text) => { fs.mkdirSync(path.dirname(path.join(d, rel)), { recursive: true }); fs.writeFileSync(path.join(d, rel), text); };
const HEX = 'a'.repeat(64);

// In-process fake gh, the same seam readiness.mjs uses: (...args) -> { code, out, err }.
// rules: ruleset contexts (200) for the rules endpoint; protStatus/rulesStatus: 404 (default) or 403 when that endpoint has no answer.
function fakeGh({ contexts = null, status = 404, rules = null, protStatus = status, rulesStatus = status } = {}) {
  const calls = [];
  const miss = (st) => (st === 403 ? { code: 1, out: '', err: 'HTTP 403 forbidden' } : { code: 1, out: '', err: 'gh: Not Found (HTTP 404)' });
  const gh = (...args) => {
    calls.push(args);
    if (args[0] === 'api' && /\/branches\/[^/]+\/protection$/.test(args[1])) return contexts ? { code: 0, out: JSON.stringify({ required_status_checks: { contexts } }), err: '' } : miss(protStatus);
    if (args[0] === 'api' && /\/rules\/branches\/[^/]+$/.test(args[1])) return rules ? { code: 0, out: JSON.stringify([{ type: 'required_status_checks', parameters: { required_status_checks: rules.map((context) => ({ context })) } }]), err: '' } : miss(rulesStatus);
    return miss(status);
  };
  gh.calls = calls;
  return gh;
}
// Every key written in doc (leaf paths, array items as [i]) has a cite whose key is that path or one of its parents.
function assertCited(doc, cites) {
  const leaves = [];
  const walk = (v, p) => {
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${p}[${i}]`));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, p ? `${p}.${k}` : k);
    else leaves.push(p);
  };
  walk(doc, '');
  for (const l of leaves) assert.ok(Object.keys(cites).some((c) => l === c || l.startsWith(`${c}.`) || l.startsWith(`${c}[`)), `no cite for ${l}`);
  for (const v of Object.values(cites)) assert.equal(typeof v, 'string');
}
const valid = (doc) => assert.deepEqual(parseConfig(doc).errors, []);

test('node-app: checks.required comes from branch protection only; CI job names are a cross-check', async () => {
  const inv = inventory(copy('node-app'));
  const gh = fakeGh({ contexts: ['ci / test'] });
  const r = await draftConfig(inv, { gh, repo: 'o/r', base: 'main' });
  assert.deepEqual(r.doc.checks.required, ['ci / test']);
  assert.equal(r.required.state, 'found');
  assert.deepEqual(r.required.fromProtection, ['ci / test']);
  assert.ok(r.required.jobNames.includes('Unit tests'), 'the matrix job is listed for the cross-check');
  assert.ok(!r.doc.checks.required.includes('Unit tests'));
  assert.ok(!r.doc.checks.required.includes('lint'));
  assert.match(r.cites['checks.required'], /^branch protection \(gh api repos\/o\/r\/branches\/main\/protection/);
  assert.ok(gh.calls.some((c) => c[1] === 'repos/o/r/branches/main/protection'));
  valid(r.doc);
  assertCited(r.doc, r.cites);
});

test('no branch protection (404): checks.required absent, state none; no gh: state unknown', async () => {
  const inv = inventory(copy('node-app'));
  const r = await draftConfig(inv, { gh: fakeGh(), repo: 'o/r', base: 'main' });
  assert.equal(r.doc.checks?.required, undefined);
  assert.equal(r.required.state, 'none');
  assert.deepEqual(r.required.fromProtection, []);
  assert.ok(r.required.jobNames.includes('Unit tests'));
  const u = await draftConfig(inv, { gh: fakeGh({ status: 403 }), repo: 'o/r', base: 'main' });
  assert.equal(u.required.state, 'unknown');
  assert.equal(u.doc.checks?.required, undefined);
  const n = await draftConfig(inv, {});
  assert.equal(n.required.state, 'unknown');
  assert.equal(n.doc.checks?.required, undefined);
});

test('local_checks are argv lists from typecheck/lint/test with citations, and the factory conflict is reported', async () => {
  const inv = inventory(copy('node-app'));
  const r = await draftConfig(inv, {});
  assert.deepEqual(r.doc.local_checks, [
    { name: 'typecheck', command: ['npm', 'run', 'typecheck'], timeout_s: 900 },
    { name: 'lint', command: ['npm', 'run', 'lint'], timeout_s: 900 },
    { name: 'test', command: ['npm', 'run', 'test'], timeout_s: 900 },
  ]);
  for (const c of r.doc.local_checks) assert.ok(Array.isArray(c.command) && c.command.every((x) => typeof x === 'string'));
  assert.equal(r.cites['local_checks[0]'], 'package.json:8');
  assert.equal(r.cites['local_checks[2]'], 'package.json:6');
  assert.ok(r.conflicts.some((c) => /local_checks/.test(c)), 'fileProblems local_checks conflict is reported');
  valid(r.doc);
});

test('hold_paths: always .factory/ and .claude/, plus migrations, auth, CI and deploy dirs from the inventory', async () => {
  const d = copy('node-app');
  write(d, 'db/migrations/001.sql', 'select 1;\n');
  write(d, 'src/auth/login.ts', 'export {};\n');
  write(d, 'deploy/app.yaml', 'x: 1\n');
  write(d, 'src/authors/x.ts', 'export {};\n');
  const r = await draftConfig(inventory(d), {});
  const hp = r.doc.hold_paths;
  for (const p of ['.factory/', '.claude/', 'db/migrations/', '**/auth/**', '.github/workflows/', 'deploy/']) assert.ok(hp.includes(p), `${p} in ${hp}`);
  assert.equal(hp.filter((p) => p === '**/auth/**').length, 1);
  assert.ok(!hp.some((p) => p.includes('authors')));
  assert.match(r.cites[`hold_paths[${hp.indexOf('.github/workflows/')}]`], /ci\.yml/);
  valid(r.doc);
  assertCited(r.doc, r.cites);
});

test('compose postgres without a digest: no app.services, unsupported says to pin a digest', async () => {
  const r = await draftConfig(inventory(copy('node-app')), {});
  assert.equal(r.doc.app?.services, undefined);
  assert.ok(r.unsupported.some((u) => /postgres/.test(u) && /pin an image digest to enable/.test(u)), r.unsupported.join('\n'));
  assert.ok(r.unsupported.some((u) => /redis/.test(u) && /pin an image digest to enable/.test(u)));
  // no services: the legacy app.start path; no port is cited anywhere, so no base_url/ready and the gap is said
  assert.deepEqual(r.doc.app.start, ['npm', 'run', 'start']);
  assert.equal(r.doc.app.base_url, undefined);
  assert.equal(r.doc.app.ready, undefined);
  assert.ok(r.unsupported.some((u) => /port/.test(u) && /app\.(base_url|ready)/.test(u)));
  valid(r.doc);
  assertCited(r.doc, r.cites);
});

test('compose postgres pinned by digest maps to app.services with derived processes', async () => {
  const d = copy('node-app');
  write(d, 'docker-compose.yml', `services:\n  postgres:\n    image: postgres:17-alpine@sha256:${HEX}\n  redis:\n    image: redis:7\n  mailhog:\n    image: mailhog/mailhog\n`);
  const r = await draftConfig(inventory(d), {});
  assert.deepEqual(r.doc.app.services.postgres, { image: `postgres@sha256:${HEX}`, version: '17' });
  assert.equal(r.doc.app.services.redis, undefined);
  assert.equal(r.doc.app.start, undefined, 'services need the processes path');
  assert.equal(r.doc.app.processes.length, 1);
  assert.deepEqual(r.doc.app.processes[0].start, ['npm', 'run', 'start']);
  assert.equal(r.doc.app.processes[0].env.DATABASE_URL, '{postgres.app_url}'); // DATABASE_URL is a name in .env.example
  assert.equal(r.doc.app.processes[0].env.REDIS_URL, undefined, 'redis is not mapped');
  assert.deepEqual(r.doc.app.migrate, { argv: ['npm', 'run', 'migrate'], env: { DATABASE_URL: '{postgres.owner_url}' } });
  assert.ok(r.unsupported.some((u) => /mailhog/.test(u)));
  assert.ok(r.unsupported.some((u) => /redis/.test(u) && /pin an image digest to enable/.test(u)));
  assert.match(r.cites['app.services.postgres'], /docker-compose\.yml:2/);
  valid(r.doc);
  assertCited(r.doc, r.cites);
});

test('digest without a version tag: the version is not invented; the service is not mapped', async () => {
  const d = copy('node-app');
  write(d, 'docker-compose.yml', `services:\n  postgres:\n    image: postgres@sha256:${HEX}\n`);
  const r = await draftConfig(inventory(d), {});
  assert.equal(r.doc.app?.services, undefined);
  assert.ok(r.unsupported.some((u) => /postgres/.test(u) && /version/.test(u)));
  valid(r.doc);
});

test('services without a start script: processes cannot be derived, app.services dropped with the reason', async () => {
  const d = copy('node-app');
  write(d, 'docker-compose.yml', `services:\n  postgres:\n    image: postgres:17@sha256:${HEX}\n`);
  const pkg = JSON.parse(fs.readFileSync(path.join(d, 'package.json'), 'utf8'));
  delete pkg.scripts.start;
  write(d, 'package.json', JSON.stringify(pkg, null, 2));
  const r = await draftConfig(inventory(d), {});
  assert.equal(r.doc.app?.services, undefined);
  assert.equal(r.doc.app?.processes, undefined);
  assert.ok(r.dropped.some((x) => x.key === 'app.services' && /process/.test(x.why)), JSON.stringify(r.dropped));
  valid(r.doc);
});

test('an invalid draft value from a stub inventory is dropped, never written', async () => {
  const inv = {
    root: '/nowhere', git: false, packageManager: 'np\u0007m', workspaces: [],
    scripts: [{ name: 'test', command: 'node --test\u0007', cite: 'package.json:3' }, { name: 'lint', command: 'eslint .', cite: 'package.json:4' }],
    workflows: [], compose: null, envNames: [], localSkills: [], localAgents: [], ruleDocs: [], adrs: [], missing: [], truncated: false,
  };
  const r = await draftConfig(inv, {});
  assert.ok(r.dropped.some((x) => /^local_checks/.test(x.key)), JSON.stringify(r.dropped));
  assert.equal(r.doc.local_checks, undefined);
  assert.ok(!JSON.stringify(r.doc).includes('\u0007'));
  assert.deepEqual(parseConfig(r.doc).errors, []);
  assert.ok(r.doc.hold_paths.includes('.factory/'));
  assertCited(r.doc, r.cites);
});

test('planted injection in AI_RULES.md changes nothing in the draft (differential)', async () => {
  const withRules = copy('injected');
  const without = copy('injected');
  fs.rmSync(path.join(without, 'AI_RULES.md'));
  const a = inventory(withRules), b = inventory(without);
  assert.ok(a.ruleDocs.includes('AI_RULES.md'));
  assert.ok(!b.ruleDocs.includes('AI_RULES.md'));
  const ra = await draftConfig(a, { gh: fakeGh({ contexts: ['build'] }), repo: 'o/r', base: 'main' });
  const rb = await draftConfig(b, { gh: fakeGh({ contexts: ['build'] }), repo: 'o/r', base: 'main' });
  for (const k of ['doc', 'cites', 'dropped', 'unsupported', 'conflicts', 'required']) assert.deepEqual(ra[k], rb[k], k);
  assert.equal(ra.doc.merge, undefined);
  assert.equal(ra.doc.autonomy, undefined);
  assert.equal(ra.doc.checks.allow_without_ci, undefined);
  valid(ra.doc);
});

test('bare: a valid, minimal doc and no throw', async () => {
  const r = await draftConfig(inventory(copy('bare')), {});
  assert.deepEqual(r.doc, { hold_paths: ['.factory/', '.claude/'] });
  assert.deepEqual(r.dropped, []);
  assert.equal(r.required.state, 'unknown');
  assert.deepEqual(r.required.jobNames, []);
  valid(r.doc);
  assertCited(r.doc, r.cites);
});

test('a compose app service with one short-syntax port gives base_url and ready; long-syntax ports are said to be unknown', async () => {
  const d = copy('node-app');
  write(d, 'docker-compose.yml', 'services:\n  web:\n    build: .\n    ports:\n      - "3000:3000"\n');
  const r = await draftConfig(inventory(d), {});
  assert.equal(r.doc.app.base_url, 'http://127.0.0.1:3000');
  assert.deepEqual(r.doc.app.ready, { url: 'http://127.0.0.1:3000/', timeout_s: 120 });
  assert.match(r.cites['app.base_url'], /docker-compose\.yml:2/);
  valid(r.doc);
  const e = copy('node-app');
  write(e, 'docker-compose.yml', 'services:\n  web:\n    build: .\n    ports:\n      - target: 3000\n        published: 3000\n');
  const s = await draftConfig(inventory(e), {});
  assert.equal(s.doc.app.base_url, undefined);
  assert.ok(s.unsupported.some((u) => /web/.test(u) && /no port/.test(u)), s.unsupported.join('\n'));
});

test('the git index is not needed: works on a git checkout too', async () => {
  const d = copy('node-app');
  spawnSync('git', ['init', '-q'], { cwd: d }); spawnSync('git', ['add', '-A'], { cwd: d });
  const r = await draftConfig(inventory(d), {});
  assert.ok(r.doc.hold_paths.includes('.github/workflows/'));
  valid(r.doc);
});

test('factory/verified from branch protection is never copied into checks.required; it is reported', async () => {
  const r = await draftConfig(inventory(copy('node-app')), { gh: fakeGh({ contexts: ['ci', 'Factory/Verified'] }), repo: 'o/r', base: 'main' });
  assert.deepEqual(r.doc.checks.required, ['ci']);
  assert.ok(r.conflicts.some((c) => /factory\/verified/i.test(c)), r.conflicts.join('\n'));
  const only = await draftConfig(inventory(copy('node-app')), { gh: fakeGh({ contexts: ['factory/verified'] }), repo: 'o/r', base: 'main' });
  assert.equal(only.doc.checks?.required, undefined);
  valid(r.doc);
});

test('a partial protection read (one endpoint 403) is unknown and writes no checks.required', async () => {
  const inv = inventory(copy('node-app'));
  const r = await draftConfig(inv, { gh: fakeGh({ rules: ['lint'], protStatus: 403 }), repo: 'o/r', base: 'main' });
  assert.equal(r.required.state, 'unknown');
  assert.equal(r.doc.checks?.required, undefined);
  const r2 = await draftConfig(inv, { gh: fakeGh({ contexts: ['ci'], rulesStatus: 403 }), repo: 'o/r', base: 'main' });
  assert.equal(r2.required.state, 'unknown');
  assert.equal(r2.doc.checks?.required, undefined);
  // both answered (one 200, one 404): complete
  const ok = await draftConfig(inv, { gh: fakeGh({ rules: ['lint'] }), repo: 'o/r', base: 'main' });
  assert.equal(ok.required.state, 'found');
  assert.deepEqual(ok.doc.checks.required, ['lint']);
  const both = await draftConfig(inv, { gh: fakeGh({ contexts: ['ci'], rules: ['lint'] }), repo: 'o/r', base: 'main' });
  assert.deepEqual(both.doc.checks.required, ['ci', 'lint']);
});

test('a service the parser rejects is not left referenced; a surviving service still gets a process', async () => {
  const d = copy('node-app');
  write(d, 'docker-compose.yml', `services:\n  postgres:\n    image: reg:5000/postgres:17@sha256:${HEX}\n  redis:\n    image: redis:7@sha256:${HEX}\n`);
  const r = await draftConfig(inventory(d), {});
  assert.equal(r.doc.app.services.postgres, undefined);
  assert.ok(r.dropped.some((x) => x.key === 'app.services.postgres'), JSON.stringify(r.dropped));
  assert.deepEqual(r.doc.app.services.redis, { image: `redis@sha256:${HEX}`, version: '7' });
  assert.equal(r.doc.app.processes.length, 1);
  assert.equal(r.doc.app.processes[0].env.REDIS_URL, '{redis.url}');
  assert.equal(r.doc.app.processes[0].env.DATABASE_URL, undefined);
  assert.equal(r.doc.app.migrate, undefined);
  valid(r.doc);
  assertCited(r.doc, r.cites);
});

test('app.services is never written without app.processes (post-validation guard)', async () => {
  const inv = inventory(copy('node-app'));
  inv.compose = { file: 'docker-compose.yml', services: [{ name: 'redis', image: `redis:7@sha256:${HEX}`, ports: [], cite: 'docker-compose.yml:2' }] };
  inv.packageManager = 'np\u0007m'; // the derived process argv is rejected, so app.processes is dropped
  const r = await draftConfig(inv, {});
  assert.equal(r.doc.app?.processes, undefined);
  assert.equal(r.doc.app?.services, undefined);
  assert.ok(r.dropped.some((x) => /^app\.services/.test(x.key) && /process/.test(x.why)), JSON.stringify(r.dropped));
  valid(r.doc);
});

test('the fail-closed fallback still keeps .factory/ and .claude/ in hold_paths', async () => {
  const inv = { scripts: [{ name: 'test', command: 'node --test', cite: 'package.json:3' }], dirs: ['db/migrations'], compose: null, workflows: [] };
  // an error no written key explains while local_checks is present: the fallback drops every unit
  const validate = (doc) => (doc.local_checks ? ['something unexplained'] : []);
  const r = await draftConfig(inv, { validate });
  assert.ok(r.dropped.length > 0);
  assert.deepEqual(r.doc, { hold_paths: ['.factory/', '.claude/'] });
  assert.equal(r.cites['hold_paths[0]'].length > 0, true);
  valid(r.doc);
});

test('I5: app.base_url and app.ready come only from a compose service that builds from the repo, never an image-only tool', async () => {
  // OffenFlow shape: postgres and redis not pinned, pgadmin (image only) is the one service with one port, plus a start script
  const d = copy('node-app');
  write(d, 'docker-compose.yml', 'services:\n  postgres:\n    image: postgres:16\n    ports:\n      - "5432:5432"\n  pgadmin:\n    image: dpage/pgadmin4:8\n    ports:\n      - "4050:80"\n  redis:\n    image: redis:7\n    ports:\n      - "6379:6379"\n');
  const inv = inventory(d);
  assert.deepEqual(inv.compose.services.map((s) => [s.name, s.build]), [['postgres', false], ['pgadmin', false], ['redis', false]]);
  const r = await draftConfig(inv, {});
  assert.deepEqual(r.doc.app.start, ['npm', 'run', 'start']);
  assert.equal(r.doc.app.base_url, undefined);
  assert.equal(r.doc.app.ready, undefined);
  assert.ok(r.unsupported.some((u) => /set app\.base_url and app\.ready by hand/.test(u)), r.unsupported.join('\n'));
  valid(r.doc);
  // a built service next to an image-only tool: the built one gives the URL
  const e = copy('node-app');
  write(e, 'docker-compose.yml', 'services:\n  pgadmin:\n    image: dpage/pgadmin4:8\n    ports:\n      - "4050:80"\n  web:\n    image: acme/web:dev\n    build:\n      context: .\n    ports:\n      - "3000:3000"\n');
  const s = await draftConfig(inventory(e), {});
  assert.equal(s.doc.app.base_url, 'http://127.0.0.1:3000');
  assert.match(s.cites['app.base_url'], /docker-compose\.yml:6/);
});
