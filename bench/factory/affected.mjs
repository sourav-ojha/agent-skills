#!/usr/bin/env node
// Affected-test selection benchmark (Phase 4 Task 5, docs/factory/specs/phase-4-efficiency.md). Offline: no network, no model, no
// factory run. Only fixtures built here in a temp dir:
//
//   node bench/factory/affected.mjs [--cases cases-affected|cases] [--only ID,ID] [--json] [--app DIR --cases-dir DIR]
//
// `cases-affected` runs the patches of bench/factory/cases-affected/ against bench/factory/affected-app/; `cases` runs the API
// benchmark patches of bench/factory/cases/ against bench/factory/app/. The base app is committed once and its repo map built
// (lib/repomap.mjs); per case the base is cloned into a fresh temp dir, the patch is applied there with `git apply`, the changed files
// are read from `git diff --name-status -M`, and EVERY test file (the map's `tests` with a JS/TS extension) is run alone
// (`node --test -- <file>`, with a timeout). A failing file that affectedTests did not select (when it answered all:false) is a
// miss; a file that already fails on the unpatched base is reported as base_failing and is never a miss. Prints `misses: <n>` and `errors: <n>` (a patch that does not apply or lies outside the cases dir, or a case whose `expect_all` differs); exit 1 when either is above 0. A case that times out counts as a failing test file. Everything is removed
// at the end.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildRepoMap, affectedTests } from '../../skills/delivery-orchestrator/core/scripts/lib/repomap.mjs';
import { isTestFile } from '../../skills/delivery-orchestrator/core/scripts/lib/antigaming.mjs';
import { gitSafeOpts, gitEnv } from '../../skills/delivery-orchestrator/core/scripts/lib/gitsafe.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SETS = { 'cases-affected': { app: 'affected-app', dir: 'cases-affected' }, cases: { app: 'app', dir: 'cases' } };
const SOURCE = /\.(?:mjs|js|cjs|ts|tsx|jsx|mts|cts)$/;
const TEST_TIMEOUT_MS = 60000;
// gitEnv() drops every GIT_* variable of the caller (GIT_DIR, GIT_INDEX_FILE, ...), so the harness can only touch its own temp repos.
const GIT_ENV = { ...gitEnv(), GIT_AUTHOR_NAME: 'bench', GIT_AUTHOR_EMAIL: 'bench@example.invalid', GIT_COMMITTER_NAME: 'bench', GIT_COMMITTER_EMAIL: 'bench@example.invalid' };

// Every call also turns hooks and commit signing off on the command line, so no hooks dir or signing setting from any config (global,
// system, template or the repo's own) can run code or prompt while the harness commits in its temp repos.
export const gitArgv = (args) => ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args];
function git(cwd, args, input) {
  const r = spawnSync('git', gitArgv(args), { cwd, encoding: 'utf8', input, env: GIT_ENV, timeout: 120000, maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}
const must = (r, what) => { if (r.code !== 0) throw new Error(`${what}: ${r.err.trim().slice(0, 300)}`); return r.out; };

// [{path, status}] from `git diff --cached --name-status -M -z`: R and C records carry two paths (the new one is the path).
function changedFiles(dir) {
  const out = must(git(dir, ['diff', '--cached', '--name-status', '-M', '-z', 'HEAD']), 'git diff');
  const parts = out.split('\0'); const changed = [];
  for (let i = 0; i + 1 < parts.length;) {
    const status = parts[i][0];
    if (status === 'R' || status === 'C') { changed.push({ path: parts[i + 2], status }); i += 3; } else { changed.push({ path: parts[i + 1], status }); i += 2; }
  }
  return changed;
}

// The test children get only what `node --test` needs: no GIT_*, no NODE_OPTIONS, and not NODE_TEST_CONTEXT (under `node --test` it
// makes a nested `node --test` report success without running anything).
const KEEP_ENV = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'TERM', 'SystemRoot'];
function testEnv() { const e = { NODE_ENV: 'test' }; for (const k of KEEP_ENV) if (process.env[k] !== undefined) e[k] = process.env[k]; return e; }

function runTests(dir, files) {
  const failing = [];
  for (const f of files) {
    const r = spawnSync(process.execPath, ['--test', '--', f], { cwd: dir, encoding: 'utf8', timeout: TEST_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'], env: testEnv() });
    if (r.status !== 0) failing.push(f);
  }
  return failing;
}
const testFilesOf = (dir) => must(git(dir, ['ls-files', '-z']), 'git ls-files').split('\0').filter((p) => p && SOURCE.test(p) && isTestFile(p, [])).sort();

// A case may name another base app (`app`: a directory next to the first app, e.g. "affected-app-dyn").
export function runAffected({ appDir, casesDir, only = null } = {}) {
  const doc = JSON.parse(fs.readFileSync(path.join(casesDir, 'cases.json'), 'utf8'));
  const cases = (doc.cases ?? []).filter((c) => !only || only.includes(c.id));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'affected-run-'));
  const results = []; let misses = 0; let errors = 0; let baseFailing = 0;
  const bases = new Map();
  const baseOf = (dir) => {
    if (bases.has(dir)) return bases.get(dir);
    const base = path.join(root, `base-${bases.size}`);
    fs.cpSync(dir, base, { recursive: true });
    must(git(root, ['init', '-q', '-b', 'main', base]), 'git init');
    must(git(base, ['add', '-A']), 'git add');
    must(git(base, ['commit', '-q', '-m', 'base']), 'git commit');
    const sha = must(git(base, ['rev-parse', 'HEAD']), 'git rev-parse').trim();
    const map = buildRepoMap({ git: (...a) => gitSafeOpts(base, a, { verified: true }), sha, config: {}, profile: null });
    const b = { base, map, failing: new Set(runTests(base, testFilesOf(base))) };
    bases.set(dir, b);
    return b;
  };
  try {
    for (const c of cases) {
      const res = { id: c.id, changed: [], all: null, tests: [], why: null, failing: [], base_failing: [], missed: [], error: null };
      results.push(res);
      const work = path.join(root, `case-${results.length}`);
      try {
        const patch = fs.realpathSync(path.resolve(casesDir, String(c.patch))); // symlinks resolved: a link to a file outside is outside
        const rel = path.relative(fs.realpathSync(casesDir), patch);
        if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('the patch lies outside the cases directory');
        let dir = appDir;
        if (c.app !== undefined) {
          dir = path.resolve(path.dirname(appDir), String(c.app));
          const r2 = path.relative(path.dirname(appDir), dir);
          if (!r2 || r2.startsWith('..') || path.isAbsolute(r2)) throw new Error('the case app lies outside the benchmark directory');
        }
        const { base, map, failing: atBase } = baseOf(dir);
        must(git(root, ['clone', '-q', '--no-hardlinks', base, work]), 'git clone');
        must(git(work, ['apply', '--whitespace=nowarn', patch]), 'git apply');
        must(git(work, ['add', '-A']), 'git add');
        res.changed = changedFiles(work);
        const sel = affectedTests(map, res.changed);
        res.all = sel.all; res.tests = sel.tests; res.why = sel.why;
        const failing = runTests(work, testFilesOf(work));
        res.failing = failing;
        res.base_failing = failing.filter((f) => atBase.has(f));
        if (!sel.all) res.missed = failing.filter((f) => !atBase.has(f) && !sel.tests.includes(f));
        misses += res.missed.length; baseFailing += res.base_failing.length;
        if (typeof c.expect_all === 'boolean' && c.expect_all !== sel.all) { res.error = `expected all:${c.expect_all}, got all:${sel.all}`; errors++; }
      } catch (e) {
        res.error = String(e.message ?? e).split('\n')[0].slice(0, 300); errors++;
      } finally {
        fs.rmSync(work, { recursive: true, force: true });
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  return { cases: results, misses, errors, base_failing: baseFailing };
}

function main(argv) {
  const opt = { cases: 'cases-affected', json: false, only: null, app: null, casesDir: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') opt.json = true;
    else if (a === '--cases') opt.cases = argv[++i];
    else if (a === '--only') opt.only = String(argv[++i] ?? '').split(',').filter(Boolean);
    else if (a === '--app') opt.app = path.resolve(argv[++i] ?? '');
    else if (a === '--cases-dir') opt.casesDir = path.resolve(argv[++i] ?? '');
    else { console.error(`unknown argument: ${a}`); return 2; }
  }
  const set = SETS[opt.cases];
  if (!set && !(opt.app && opt.casesDir)) { console.error(`--cases must be one of ${Object.keys(SETS).join(', ')}`); return 2; }
  const appDir = opt.app ?? path.join(HERE, set.app); const casesDir = opt.casesDir ?? path.join(HERE, set.dir);
  if (opt.only) {
    const known = new Set((JSON.parse(fs.readFileSync(path.join(casesDir, 'cases.json'), 'utf8')).cases ?? []).map((c) => c.id));
    const unknown = opt.only.filter((id) => !known.has(id));
    if (unknown.length || !opt.only.length) { console.error(`unknown case id: ${unknown.join(', ') || '(none given)'}`); return 2; }
  }
  const res = runAffected({ appDir, casesDir, only: opt.only });
  const code = res.misses > 0 || res.errors > 0 ? 1 : 0;
  if (opt.json) { console.log(JSON.stringify(res, null, 2)); return code; }
  for (const c of res.cases) {
    console.log(`${c.id}: ${c.all === null ? 'not run' : c.all ? `all (${c.why})` : `${c.tests.length} selected`}; failing ${c.failing.length}${c.base_failing.length ? ` (base_failing ${c.base_failing.length})` : ''}${c.missed.length ? `; MISSED ${c.missed.join(', ')}` : ''}${c.error ? `; ERROR ${c.error}` : ''}`);
  }
  console.log(`cases: ${res.cases.length}`);
  console.log(`base_failing: ${res.base_failing}`);
  console.log(`misses: ${res.misses}`);
  console.log(`errors: ${res.errors}`);
  return code;
}

const invoked = process.argv[1] && (() => { try { return pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url; } catch { return false; } })();
if (invoked) process.exit(main(process.argv.slice(2)));
