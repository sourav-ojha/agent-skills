// adopt: static readiness for a draft config (C1 draft variant, C2, C4, C5; the command checks stay pending).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO, tmpDir } from './helpers.mjs';

const SCRIPTS = path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts');
const rd = await import(path.join(SCRIPTS, 'lib', 'readiness.mjs'));
const c = await import(path.join(SCRIPTS, 'lib', 'config.mjs'));

const GOOD = { base: 'main', tests: { all: ['npm', 'test'] } };
// Fake git/gh: git lists `files` on the base tip; gh answers the login and a 404 for protection. Every call is recorded.
function fake(files = ['README.md', '.github/workflows/ci.yml']) {
  const calls = [];
  const git = (...a) => {
    calls.push(['git', ...a]);
    if (a[0] === 'rev-parse') return { code: 0, out: 'a'.repeat(40), err: '' };
    if (a[0] === 'ls-tree') return { code: 0, out: files.join('\n'), err: '' };
    return { code: 1, out: '', err: 'unexpected' };
  };
  const gh = (...a) => {
    calls.push(['gh', ...a]);
    if (a[0] === 'api' && a[1] === 'user') return { code: 0, out: 'me', err: '' };
    if (a[0] === 'api') return { code: 1, out: '', err: 'HTTP 404 Not Found' };
    return { code: 1, out: '', err: 'unexpected' };
  };
  return { calls, git, gh };
}
const ctxFor = (draft, f = fake()) => {
  const ctx = rd.makeCtx({ root: '/nonexistent', config: c.parseConfig(draft).config ?? c.defaults(), base: 'main', git: f.git, gh: f.gh, repo: 'o/r' });
  ctx.draft = draft;
  return ctx;
};
const byId = (r) => Object.fromEntries(r.results.map((x) => [x.id, x]));

test('static: a valid draft is unknown level with the command checks pending', async () => {
  const f = fake();
  const r = await rd.staticReadiness(ctxFor(GOOD, f));
  assert.equal(r.level, 'unknown');
  assert.deepEqual(r.results.map((x) => x.id), ['C1', 'C2', 'C4', 'C5']);
  assert.equal(byId(r).C1.status, 'pass');
  assert.equal(byId(r).C4.status, 'pass');
  assert.deepEqual(r.dynamicPending, ['C3', 'C6', 'C7', 'C8', 'C9', 'C10', 'C12', 'C14']);
  assert.deepEqual(r.dynamicPending, [...rd.CHECKS, ...rd.INFRA_CHECKS].filter((x) => x.runsCommands).map((x) => x.id));
  assert.ok(r.blockers.some((b) => /no readiness block/.test(b)));
  assert.ok(f.calls.length > 0 && f.calls.every((x) => ['rev-parse', 'ls-tree', 'api'].includes(x[0] === 'git' ? x[1] : x[1])));
});

test('static: an invalid draft fails C1 with the parser error and skips the equals-origin comparison', async () => {
  const f = fake();
  const bad = { app: { start: 'npm run dev' } };
  const r = await rd.staticReadiness(ctxFor(bad, f));
  assert.equal(byId(r).C1.status, 'fail');
  assert.match(byId(r).C1.reason, /app\.start/);
  assert.ok(!r.results.some((x) => x.id === 'C1' && /origin/.test(x.reason)));
  assert.equal((await rd.staticReadiness(ctxFor(GOOD))).results[0].status, 'pass');
});

test('static: a secret-named file on origin/<base> fails C4', async () => {
  const r = await rd.staticReadiness(ctxFor(GOOD, fake(['README.md', 'config/server.pem', '.github/workflows/ci.yml'])));
  assert.equal(byId(r).C4.status, 'fail');
  assert.match(byId(r).C4.reason, /server\.pem/);
});

test('static: logs_dir is not probed with a worktree', async () => {
  const f = fake();
  const r = await rd.staticReadiness(ctxFor({ ...GOOD, app: { logs_dir: 'logs/' } }, f));
  assert.equal(byId(r).C4.status, 'pass');
  assert.match(byId(r).C4.reason, /logs_dir ignore check left to the dynamic run/);
});

test('static: ctx.accountError fails C2', async () => {
  const ctx = ctxFor(GOOD);
  ctx.accountError = 'gh has no login for "alice" on github.com';
  assert.match(byId(await rd.staticReadiness(ctx)).C2.reason, /no login for "alice"/);
});

test('static: a readiness block clears that blocker; inventory adds the compose services blocker', async () => {
  const inv = { compose: { file: 'compose.yml', services: [{ name: 'db', image: 'postgres:16', ports: [] }, { name: 'cache', image: 'docker.io/library/redis:7', ports: [] }, { name: 'web', image: null, ports: [] }] } };
  const withReadiness = { ...GOOD, readiness: { min_level: 3 } };
  const none = await rd.staticReadiness(ctxFor(withReadiness));
  assert.deepEqual(none.blockers, []);
  const noInv = await rd.staticReadiness(ctxFor(GOOD));
  assert.ok(!noInv.blockers.some((b) => /services/.test(b)));
  const withInv = await rd.staticReadiness(ctxFor(withReadiness), { inventory: inv });
  assert.equal(withInv.blockers.length, 1);
  assert.match(withInv.blockers[0], /postgres and redis/);
  const lacking = await rd.staticReadiness(ctxFor({ ...withReadiness, app: { services: { postgres: { image: 'postgres@sha256:' + 'a'.repeat(64), version: '17' } } } }), { inventory: inv });
  assert.deepEqual(lacking.blockers, []);
  const other = await rd.staticReadiness(ctxFor(withReadiness), { inventory: { compose: { file: 'c.yml', services: [{ name: 'web', image: 'nginx', ports: [] }] } } });
  assert.deepEqual(other.blockers, []);
});

test('CLI: readiness --config prints the result, writes no readiness file and runs no worktree command', () => {
  const dir = tmpDir('sr-');
  const bin = path.join(dir, 'bin'), home = path.join(dir, 'home'), log = path.join(dir, 'calls.log');
  fs.mkdirSync(bin); fs.mkdirSync(home);
  const shim = (n, body) => { fs.writeFileSync(path.join(bin, n), `#!/bin/sh\necho "${n} $*" >> "${log}"\n${body}\n`, { mode: 0o755 }); };
  shim('git', 'case "$1" in rev-parse) echo aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa;; ls-tree) printf "README.md\\n.github/workflows/ci.yml\\n";; *) exit 1;; esac');
  shim('gh', 'case "$2" in user) echo me;; *) echo "HTTP 404 Not Found" >&2; exit 1;; esac');
  const draft = path.join(dir, 'draft.json');
  fs.writeFileSync(draft, JSON.stringify({ ...GOOD, app: { logs_dir: 'logs/' } }));
  const list = () => fs.readdirSync(home, { recursive: true }).sort();
  const before = list();
  const r = spawnSync('node', [path.join(SCRIPTS, 'deliver.mjs'), 'readiness', '--config', draft, '--json', '--dir', dir], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FACTORY_HOME: home } });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.level, 'unknown');
  assert.ok(out.dynamicPending.includes('C3'));
  assert.deepEqual(list(), before);
  const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
  assert.ok(!/worktree|fetch|clone/.test(calls), calls);
  const plain = spawnSync('node', [path.join(SCRIPTS, 'deliver.mjs'), 'readiness', '--config', draft, '--dir', dir], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FACTORY_HOME: home } });
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /C3, C6/);
  assert.deepEqual(list(), before);
});

test('CLI: the draft github.account selects the gh login for C2', () => {
  const dir = tmpDir('sr-');
  const bin = path.join(dir, 'bin'), home = path.join(dir, 'home');
  fs.mkdirSync(bin); fs.mkdirSync(home);
  // default login is bob; alice's token resolves to alice
  const shim = (n, body) => fs.writeFileSync(path.join(bin, n), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  shim('git', 'case "$1" in rev-parse) echo aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa;; ls-tree) printf "README.md\\n.github/workflows/ci.yml\\n";; *) exit 1;; esac');
  shim('gh', 'if [ "$1" = auth ]; then echo tok-alice; exit 0; fi; if [ "$2" = user ]; then if [ "$GH_TOKEN" = tok-alice ]; then echo alice; else echo bob; fi; exit 0; fi; echo "HTTP 404 Not Found" >&2; exit 1');
  const draft = path.join(dir, 'draft.json');
  fs.writeFileSync(draft, JSON.stringify({ ...GOOD, github: { account: 'alice' } }));
  const run = () => spawnSync('node', [path.join(SCRIPTS, 'deliver.mjs'), 'readiness', '--config', draft, '--json', '--dir', dir], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FACTORY_HOME: home } });
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  const c2 = JSON.parse(r.stdout).results.find((x) => x.id === 'C2');
  assert.equal(c2.status, 'pass', c2.reason);
  // an account gh has no login for is reported by C2, not a crash
  shim('gh', 'if [ "$1" = auth ]; then exit 1; fi; if [ "$2" = user ]; then echo bob; exit 0; fi; exit 1');
  const r2 = run();
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(JSON.parse(r2.stdout).results.find((x) => x.id === 'C2').reason, /no login for "alice"/);
});
