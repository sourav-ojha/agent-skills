// ui scenarios: readiness C10 "UI page loads" (spec U27): GET base_url + app.ui.entry in the C6 app start, up to 3 same-origin redirects,
// a 2xx with text/html. skip when app.ui is not set or the app did not become ready; skip and a missing C10 never block level 4.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO, tmpDir } from './helpers.mjs';

const SK = path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts', 'lib');
const FIX = path.join(REPO, 'tests', 'fixtures', 'factory-apps');
const c = await import(path.join(SK, 'config.mjs'));
const rd = await import(path.join(SK, 'readiness.mjs'));

const sh = (cwd, ...a) => { const r = spawnSync('git', a, { cwd, encoding: 'utf8' }); if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const st = (id, status) => ({ id, status });

// A repo whose app is the ui-pages fixture; `ui` is app.ui (null for none). Returns the C10 result of a readiness run.
async function c10({ ui, fixture = 'ui-pages', baseUrl = true, timeoutS = 3 } = {}) {
  const port = await freePort();
  const root = tmpDir('c10-');
  const origin = path.join(root, 'origin.git'), work = path.join(root, 'work');
  sh(root, 'init', '-q', '--bare', '-b', 'main', origin);
  sh(root, 'clone', '-q', origin, work);
  sh(work, 'config', 'user.email', 't@x'); sh(work, 'config', 'user.name', 't');
  const app = { start: ['node', path.join(FIX, `${fixture}.mjs`)], ready: { url: `http://127.0.0.1:${port}/health`, timeout_s: timeoutS }, env_example: '.env.example', ...(baseUrl ? { base_url: `http://127.0.0.1:${port}` } : {}), ...(ui ? { ui } : {}) };
  const config = { app };
  fs.mkdirSync(path.join(work, '.product'), { recursive: true });
  fs.writeFileSync(path.join(work, '.product/delivery.json'), JSON.stringify(config));
  fs.writeFileSync(path.join(work, '.env.example'), `PORT=${port}\n`);
  sh(work, 'add', '-A'); sh(work, 'commit', '-q', '-m', 'init'); sh(work, 'push', '-q', '-u', 'origin', 'main');
  const trees = [];
  const parsed = c.parseConfig(config);
  assert.ok(parsed.config, JSON.stringify(parsed.errors));
  const ctx = rd.makeCtx({ root: work, config: parsed.config, base: 'main', gh: () => ({ code: 0, out: '', err: '' }), repo: 'o/r', worktree: (sha) => { const w = rd.gitWorktree(work, sha); trees.push(w); return w; } });
  try {
    const out = await rd.runChecks(ctx, { only: ['C6', 'C10'] });
    assert.ok(trees.every((t) => !fs.existsSync(t.dir)), 'worktrees removed');
    return out.find((x) => x.id === 'C10');
  } finally { for (const t of trees) t.remove(); fs.rmSync(root, { recursive: true, force: true }); }
}

test('CHECKS: C10 is a level 4 check that runs commands', () => {
  assert.deepEqual(rd.CHECKS.find((x) => x.id === 'C10'), { id: 'C10', level: 4, runsCommands: true });
});

test('C10: an HTML entry page passes', async () => {
  const r = await c10({ ui: { entry: '/' } });
  assert.equal(r.status, 'pass', r.reason);
});

test('C10: a JSON entry fails and a 500 fails, each with a one-line reason; a missing content-type fails', async () => {
  for (const [entry, re] of [['/json', /content-type/], ['/error', /500/], ['/nothtml-header', /content-type/], ['/missing', /404/]]) {
    const r = await c10({ ui: { entry } });
    assert.equal(r.status, 'fail', entry); assert.match(r.reason, re, entry); assert.ok(!r.reason.includes('\n'), entry);
  }
});

test('C10: up to 3 same-origin redirects pass; a 4th fails; a redirect to another origin fails', async () => {
  assert.equal((await c10({ ui: { entry: '/r1' } })).status, 'pass');
  assert.equal((await c10({ ui: { entry: '/c1' } })).status, 'pass', '3 redirects');
  const four = await c10({ ui: { entry: '/d1' } });
  assert.equal(four.status, 'fail'); assert.match(four.reason, /redirect/);
  const other = await c10({ ui: { entry: '/other-origin' } });
  assert.equal(other.status, 'fail'); assert.match(other.reason, /origin/);
});

test('C10: an entry that never answers fails inside the check timeout and does not hang the run', async () => {
  const t0 = Date.now();
  const r = await c10({ ui: { entry: '/hang' } });
  assert.equal(r.status, 'fail'); assert.match(r.reason, /timed out|did not answer/);
  assert.ok(Date.now() - t0 < 60000);
});

test('C10: skip without app.ui; skip when the app never became ready; fail without base_url', async () => {
  const none = await c10({ ui: null });
  assert.equal(none.status, 'skip'); assert.match(none.reason, /app\.ui/);
  const never = await c10({ ui: { entry: '/' }, fixture: 'never', timeoutS: 1 });
  assert.equal(never.status, 'skip'); assert.match(never.reason, /ready/);
  const nobase = await c10({ ui: { entry: '/' }, baseUrl: false });
  assert.equal(nobase.status, 'fail'); assert.match(nobase.reason, /base_url/);
});

test('computeLevel: C10 skip or missing does not block level 4; fail gives level 3', () => {
  const all = ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7', 'C8', 'C9'].map((id) => st(id, 'pass'));
  assert.equal(rd.computeLevel(all), 4, 'missing');
  assert.equal(rd.computeLevel([...all, st('C10', 'skip')]), 4);
  assert.equal(rd.computeLevel([...all, st('C10', 'pass')]), 4);
  assert.equal(rd.computeLevel([...all, st('C10', 'fail')]), 3);
  assert.equal(rd.computeLevel([...all, st('C10', 'unstable')]), 3);
});

test('fix items: a skipped or missing C10 is not listed as something to fix; a failed one is, with app.ui in the help', () => {
  const rows = [st('C10', 'skip')];
  assert.equal(rd.needsFix({ id: 'C10', level: 4 }, new Map(rows.map((r) => [r.id, r]))), false);
  assert.equal(rd.needsFix({ id: 'C10', level: 4 }, new Map()), false);
  assert.equal(rd.needsFix({ id: 'C10', level: 4 }, new Map([['C10', st('C10', 'fail')]])), true);
  assert.equal(rd.needsFix({ id: 'C6', level: 4 }, new Map([['C6', st('C6', 'skip')]])), true, 'other checks are unchanged');
  assert.match(rd.fixItem('C10', { reason: 'x' }).help, /app\.ui/);
});
