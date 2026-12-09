// Verification step (Phase 1a): runs a feature's hidden API scenarios against its app, built from the exact PR head sha, inside the
// untrusted-code sandbox; writes the verdict; turns failures into the builder-facing symptom brief; posts `factory/verified`.
// Zero dependencies.
//
// Trust rules (see docs/factory/specs/phase-1-verification-gate.md, P1.2):
// - Every command comes from the BASE config passed in (`config`), never from the feature branch; the env example is read from
//   `baseRef` in the factory clone (git cat-file), not from the worktree. The app gets HOST=127.0.0.1 and PORT=<base_url port>.
// - Nothing from the feature branch runs outside the sandbox: no sandbox, no verification. app.setup gets registry network;
//   app.seed, app.start and app.stop get only the app's port on localhost (spec: run phase). Stopping is a process-group kill.
// - After EVERY sandboxed phase (setup, seed, app stop; whatever its exit code, timeout or throw) nothing may listen on the app port
//   on 127.0.0.1 or ::1 and no process carrying the worktree / run-temp marker (argv, environment or cwd) may survive. Otherwise the
//   run is treated as ESCAPED: verification throws, and the worktree and run temp are left in place with no git call on them.
// - Git: only `worktree add` and `worktree prune`, run from the factory clone. Removal first rename(2)s the worktree into
//   FACTORY_HOME/trash/<random> (if that fails it stays in place), then prunes, then deletes the quarantined tree.
// - Bounded: at most MAX_SCENARIOS scenarios, and an overall wall-clock budget (budgetS) checked before every phase.
// - Each scenario runs twice from a fresh seed and app start; it passes only if both runs pass. Disagreement is `fail` + flaky.
// - The symptom brief carries criterion IDs and one fixed sentence only (a cli line adds only a fixed family word).
// - A scenario set is all `api` or all `cli` (scenarioPlan); `ui` and mixed sets are refused. A cli set needs only app.cli (plus
//   optional app.setup and app.env_example). Its run phase, per run: a fresh empty case folder under the run temp (cwd, writable),
//   the worktree READ-ONLY (sandboxProfile readOnly), network none, env = allowEnv + CI=1 + NO_COLOR=1 with HOME/TMPDIR in the run
//   temp; no port checks, no app start, seed or stop. The survivor scan runs after EVERY cli invocation (setup runs included).
//   A `./` command element is resolved into the worktree; one that leaves it (symlink, dangling link, `..`) is refused, checked
//   after `worktree add` (before app.setup) and again after app.setup.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as sbx from './sandbox.mjs';
import * as proc from './proc.mjs';
import { runApiScenario } from './apicheck.mjs';
import { runCliScenario } from './clicheck.mjs';
import { readVerdict, writeVerdict, verdictMatches, validVerdict, verdictPath } from './verdict.mjs';
import { readCheckpoint, writeCheckpoint, removeCheckpoint, evaluatorHash } from './checkpoint.mjs';
import { checkRepoKey, scenariosHash, CRIT_ID, SCEN_ID, CLI_LIMITS, validCliAssertion, validUiShape, newCanary } from './scenarios.mjs';
import { runUiScenario, uiTurnCap, UI_FAMILIES, UI_LIMITS, EvaluatorFault, VerifyInterrupted, EVALUATOR_MIN_START_S, EVALUATOR_FAULTS } from './evaluator.mjs';
import { browserStatus, checkBrowserTools, probedToolsSha, browserServerArgv, browserProfileText } from './browser.mjs';
import { runSession, materialiseSettings, MCP_TOOL_PREFIX } from './sessions.mjs';
import { cliCommandProblem } from './config.mjs';
import { infraPlan, UiConfigError, startOrder, connectPortsFor, originOf, resolveProcessEnv, resolveProcessStart, resolveProcessReady, resolvePhase, phaseNetwork } from './infraplan.mjs';
import { InfraFault, provisionServices, dockerCli, listLabeled, sweepContainers } from './services.mjs';
import { FEATURE_ID } from './queue.mjs';
import { labelCleanup } from './infrachecks.mjs';
import { factoryHome, repoKey as repoKeyOf } from './factoryhome.mjs';

const SHA = /^[0-9a-f]{40}$/;
const HASH = /^sha256:[0-9a-f]{64}$/;
const BASE_REF = /^refs\/remotes\/origin\/[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const SETUP_TIMEOUT_S = 900;
const SEED_TIMEOUT_S = 600;
const STOP_TIMEOUT_S = 30;
const STOP_GRACE_MS = 10000;
const ENV_EXAMPLE_MAX = 64 * 1024;
const RUNS = 2;
const MAX_SCENARIOS = 1000;
const DEFAULT_BUDGET_S = 7200;
const MAX_BUDGET_S = 86400;
const SWEEP_WAIT_MS = 3000;
const STATUSES = new Set(['pass', 'fail', 'blocked']);
// The `code` of verifyFeature's refusal when app.services is configured and Docker cannot be reached (R14): the driver holds it with
// its own text (not an InfraFault: nothing was provisioned, and nothing is retried).
export const DOCKER_UNREACHABLE = 'DOCKER_UNREACHABLE';

// Process group still alive (EPERM means it exists but is not ours to signal: treat as alive).
const groupAlive = (app) => {
  if (!app?.pgid) return false;
  try { process.kill(-app.pgid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A free loopback port from the OS's ephemeral range (multi-process plans); the lifecycle re-checks it on both loopbacks (R8).
const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.unref();
  srv.on('error', reject);
  srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
});
const within = (p, root) => p === root || p.startsWith(`${root}/`);

// Number of live (non-zombie) processes other than this one whose argv or environment (ps -E) mentions a marker path, or whose cwd
// (lsof) is inside one. Every sandboxed process gets TMPDIR/HOME in the run temp and starts in the worktree, so a survivor of a
// phase (a setsid daemon included) normally shows one of them. Fails closed: a ps or lsof failure counts as a survivor.
// Residual: a process that clears its environment, rewrites its argv AND leaves the worktree cwd is not found.
// The marker as a whole path: followed by the end, "/" or whitespace (".../run/o__r" must not match ".../run/o__r2").
const mentions = (text, k) => { for (let i = text.indexOf(k); i !== -1; i = text.indexOf(k, i + 1)) { const c = text[i + k.length]; if (c === undefined || c === '/' || /\s/.test(c)) return true; } return false; };
export function scanSurvivors(markers) {
  const r = survivorPids(markers);
  return r.ok ? r.pids.size : Math.max(1, r.pids.size);
}
// The same scan, as { ok, pids, killable } (Sets of pids; ok false: ps or lsof failed, the sets hold what was found before that).
// pids is the broad detection set (argv/env mention or cwd). killable is the narrow set the stop path may signal: the cwd is inside
// a marker and the process has no controlling terminal, or the environment carries TMPDIR= or HOME= inside one of `sandbox` (the
// run temps a sandboxed process is started with). A process that only MENTIONS a marker (an editor, `git -C <clone>`, a shell with
// PWD/OLDPWD there) is never killable, and neither is one with a controlling terminal whose cwd is in a marker (a person's shell or
// editor opened in a clone: builder sessions and apps are started detached, without one); both stay in pids. Never this process.
export function survivorPids(markers, { sandbox = [] } = {}) {
  const ps = spawnSync('/bin/ps', ['-axwwE', '-o', 'pid=,stat=,tt=,command='], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 5000 });
  if (ps.status !== 0 || ps.error) return { ok: false, pids: new Set(), killable: new Set() };
  const lsof = spawnSync('/usr/sbin/lsof', ['-n', '-P', '-w', '-d', 'cwd', '-F', 'pn'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 5000 });
  const lsofText = lsof.error || !lsof.stdout ? null : lsof.stdout;
  const r = survivorSets({ psText: ps.stdout, lsofText, markers, sandbox, self: process.pid });
  return { ok: lsofText !== null, pids: r.pids, killable: r.killable };
}
// No controlling terminal: `??` (macOS), `?` (Linux procps) or `-`.
const NO_TTY = new Set(['??', '?', '-']);
// survivorSets({ psText, lsofText, markers, sandbox, self }) -> { pids, killable }: the pure part of survivorPids. psText holds
// `ps -o pid=,stat=,tt=,command=` rows (command with -E's environment), lsofText `lsof -d cwd -F pn` output (null: lsof failed,
// only the ps part is used). Zombies and `self` are skipped.
export function survivorSets({ psText, lsofText, markers, sandbox = [], self = process.pid }) {
  const hits = new Set(); const kill = new Set(); const tty = new Map();
  // `ps -E` appends the environment to the argv with single spaces and no delimiter, so an argv word that looks like
  // " TMPDIR=<root>..." cannot be told apart from the real variable; such a process would be treated as sandboxed. Accepted: the
  // roots are this driver's own private run dirs, which nothing else has reason to name.
  const envIn = (text) => sandbox.some((k) => [' TMPDIR=', ' HOME='].some((v) => mentions(text, `${v}${k}`)));
  for (const line of String(psText ?? '').split('\n')) {
    const m = /^\s*(\d+)\s+(\S+)\s+(\S+)\s(.*)$/.exec(line);
    if (!m || m[2].startsWith('Z') || Number(m[1]) === self) continue;
    tty.set(m[1], m[3]);
    if (markers.some((k) => mentions(m[4], k))) hits.add(m[1]);
    if (envIn(m[4])) { hits.add(m[1]); kill.add(m[1]); }
  }
  const num = (set) => new Set([...set].map(Number).filter((n) => Number.isInteger(n) && n > 0 && n !== self));
  if (lsofText === null || lsofText === undefined) return { pids: num(hits), killable: num(kill) };
  let pid = null;
  for (const line of String(lsofText).split('\n')) {
    if (line.startsWith('p')) pid = line.slice(1);
    else if (line.startsWith('n') && pid && Number(pid) !== self && markers.some((k) => within(line.slice(1), k))) {
      hits.add(pid);
      // A pid ps did not list (it started after the ps call) has no known terminal: killable, like a detached session child.
      if (NO_TTY.has(tty.get(pid) ?? '?')) kill.add(pid);
    }
  }
  return { pids: num(hits), killable: num(kill) };
}
// Polls briefly: processes the phase's process-group kill just ended may still be listed for a moment.
async function sweepSurvivors(markers) {
  const until = Date.now() + SWEEP_WAIT_MS;
  for (;;) {
    const n = scanSurvivors(markers);
    if (n === 0 || Date.now() >= until) return n;
    await sleep(200);
  }
}

// Every side effect goes through these, so tests can stand in for the sandbox and the app.
const DEFAULT_SEAMS = {
  sandboxAvailable: () => sbx.sandboxAvailable(),
  sandboxProfile: sbx.sandboxProfile,
  makeRunTemp: sbx.makeRunTemp,
  removeRunTemp: sbx.removeRunTemp,
  keepRunTemp: sbx.keepRunTemp,
  runSandboxed: sbx.runSandboxed,
  runSandboxedCapture: sbx.runSandboxedCapture,
  startSandboxed: sbx.startSandboxed,
  stopApp: proc.stopApp,
  waitReady: proc.waitReady,
  portInUse: proc.portInUse,
  runApiScenario,
  runCliScenario,
  // ui (Phase 1b). recordGroup and recordMarker (the lock) have no default: a ui set refuses without them.
  runUiScenario,
  runSession,
  browserStatus: () => browserStatus(factoryHome()),
  browserTools: () => checkBrowserTools(factoryHome()),
  probedToolsSha: () => probedToolsSha(factoryHome()),
  evaluatorSettings: (fh) => materialiseSettings('evaluator', { factoryHome: fh }),
  beforeSession: () => null,
  onSession: () => {},
  killGroup: (pgid, sig) => { try { process.kill(-pgid, sig); return true; } catch { return false; } },
  survivorPids: (markers, o) => survivorPids(markers, o),
  newRunToken: newCanary,
  alive: groupAlive,
  survivors: (markers) => sweepSurvivors(markers),
  rmVerdict: (file) => fs.rmSync(file, { force: true }),
  evaluatorPrompt: () => fs.readFileSync(path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'), 'prompts', 'evaluator.md'), 'utf8'),
  now: () => Date.now(),
  // Phase 1c (app.processes / app.services). recordRunId (the lock, R14) has no default: a config with services refuses without it.
  docker: (argv, o) => dockerCli(argv, o),
  provision: provisionServices,
  allocatePort: freePort,
};

const isArgv = (a) => Array.isArray(a) && a.length > 0 && a.every((x) => typeof x === 'string' && x !== '');

// The app plan from the BASE config (lib/infraplan.mjs): legacy app.start + base_url, or app.processes. Throws on anything the sandbox network rule cannot honour.
const appPlan = (config, o = {}) => infraPlan(config, o);

// The cli plan from the BASE config: only app.cli (+ optional app.setup and app.env_example) is needed; app.start, base_url, ready,
// seed and stop are not used for a cli set (a configured app.seed is ignored: there is no app to seed). Throws when unusable.
// The command is re-checked here (cliCommandProblem, as parseConfig did) in case a caller hands in an unparsed config.
const CLI_MAX_ARGV = 10;
const CLI_MAX_TIMEOUT_S = 120;
function cliPlan(config) {
  const a = config?.app;
  if (!a || typeof a !== 'object') throw new Error('config.app is required for verification');
  const c = a.cli;
  if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error('app.cli is required to verify cli scenarios');
  if (cliCommandProblem(c.command) || c.command.length > CLI_MAX_ARGV) throw new Error(`app.cli.command must be an argument list of 1-${CLI_MAX_ARGV} elements with no absolute path, ".." segment or control character`);
  if (!Number.isInteger(c.timeout_s) || c.timeout_s < 1 || c.timeout_s > CLI_MAX_TIMEOUT_S) throw new Error(`app.cli.timeout_s must be an integer 1-${CLI_MAX_TIMEOUT_S}`);
  if (a.setup != null && !isArgv(a.setup)) throw new Error('app.setup must be an argument list');
  return { kind: 'cli', setup: a.setup ?? null, command: [...c.command], timeoutS: c.timeout_s, envExample: a.env_example ?? null, port: null };
}

// Non-throwing: why a stored set cannot be verified with this config yet (`factory scenarios`, `factory run`), or ok (U26).
// The kind rules are scenarioPlan's and the config rules are appPlan's / cliPlan's (called, not copied). A set with `ui` also needs a
// current browser check: `browser` is browserStatus()'s result, and anything but { ok: true } (missing included) is `needs browser`.
export function verifiable(doc, config, { browser } = {}) {
  const k = kindOf(doc);
  if (k.why) return { ok: false, why: k.why };
  const ui = k.kind === 'ui' || k.kind === 'api+ui';
  try { (k.kind === 'cli' ? cliPlan : appPlan)(config, { ui }); } catch (e) { return { ok: false, why: k.kind === 'cli' ? 'needs app.cli' : e instanceof UiConfigError ? 'needs app.ui' : 'needs app.start' }; }
  if (ui && browser?.ok !== true) return { ok: false, why: 'needs browser' };
  return { ok: true };
}

// { kind } or { why }: the kind of a scenario set (U5): all api, all cli, all ui, or api plus ui. cli with anything else is mixed.
function kindOf(doc) {
  const list = doc && typeof doc === 'object' && Array.isArray(doc.scenarios) ? doc.scenarios : [];
  const kinds = new Set(list.map((s) => s?.kind));
  if (kinds.has('cli') && kinds.size > 1 && [...kinds].some((k) => k === 'api' || k === 'ui')) return { why: 'mixed kinds', message: 'scenario doc mixes cli scenarios with api or ui scenarios: a cli set is cli only; refusing to verify' };
  if (!list.length || ![...kinds].every((k) => k === 'api' || k === 'cli' || k === 'ui')) return { why: 'no scenarios', message: 'scenario doc has no runnable scenarios (no api scenarios, no cli scenarios and no ui scenarios, or entries of unknown kind)' };
  if (kinds.has('api') && kinds.has('ui')) return { kind: 'api+ui' };
  return { kind: [...kinds][0] };
}

// scenarioPlan(doc, criteriaHash) -> { kind: 'api'|'cli'|'ui'|'api+ui', list }: the scenarios of a doc bound to the current criteria,
// of one allowed kind combination. A cli scenario's assertion list is checked here (shape, count, an exit check), so the runner's own
// shape throw cannot be the first place it is caught. A ui scenario is re-checked for shape only (validUiShape); contract binding is
// the lint's job (U25).
export function scenarioPlan(doc, criteriaHash) {
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.scenarios)) throw new Error('scenario doc has no scenarios array');
  if (doc.scenarios.length > MAX_SCENARIOS) throw new Error(`scenario doc has more than ${MAX_SCENARIOS} scenarios`);
  if (doc.criteria_hash !== criteriaHash) throw new Error('scenario doc criteria_hash is not current');
  const k = kindOf(doc);
  if (k.why) throw new Error(k.message);
  const list = doc.scenarios;
  for (const [i, s] of list.entries()) {
    if (typeof s.id !== 'string' || !SCEN_ID.test(s.id)) throw new Error(`scenario #${i + 1}: invalid id`);
    if (!Array.isArray(s.covers) || !s.covers.length || s.covers.length > 50 || !s.covers.every((x) => typeof x === 'string' && CRIT_ID.test(x))) throw new Error(`scenario #${i + 1}: invalid covers`);
    if (k.kind === 'cli' && !(Array.isArray(s.assert) && s.assert.length > 0 && s.assert.length <= CLI_LIMITS.maxAssertions
      && s.assert.every(validCliAssertion) && s.assert.some((a) => 'exit' in a))) throw new Error(`scenario #${i + 1}: invalid cli assertions`);
    if (s.kind === 'ui' && !validUiShape(s)) throw new Error(`scenario #${i + 1}: invalid ui scenario`);
  }
  if (list.filter((s) => s.kind === 'ui').length > UI_LIMITS.scenariosPerFeature) throw new Error(`scenario doc has more than ${UI_LIMITS.scenariosPerFeature} ui scenarios`);
  return { kind: k.kind, list: [...list] };
}

// allowEnv over the env example read from the BASE ref (never the feature branch), then (api) the pinned listen address.
function appEnv(git, baseRef, plan) {
  let text = null;
  if (plan.envExample) {
    const r = git('cat-file', '-p', `${baseRef}:${plan.envExample}`);
    if (r.code === 0 && typeof r.out === 'string' && r.out.length <= ENV_EXAMPLE_MAX) text = r.out;
  }
  const env = proc.allowEnv(text);
  if (plan.kind === 'cli') return env;
  // app.processes: each process gets its own PORT at start (its env is resolved per process and per scenario run).
  return plan.port == null ? { ...env, HOST: '127.0.0.1' } : { ...env, HOST: '127.0.0.1', PORT: String(plan.port) };
}

// app.cli.command with each `./` element resolved against the verification worktree (the PR's code runs; the BASE config picks the
// entry point). Every existing component is lstat'ed: a symlink is followed only when its realpath stays inside the real worktree,
// and the element becomes that real path (no later swap can redirect it: the worktree is read-only in the run phase). A symlink that
// leaves the worktree, a dangling symlink or a `..` segment is REFUSED (throws), never followed. A missing component keeps the
// rest lexical (inside the worktree; the command then fails on its own). Other elements are used as written.
const OUTSIDE_WT = 'app.cli.command: a ./ element resolves outside the verification worktree (symlink or ..): refusing to verify';
function resolveCommand(command, wt) {
  const root = fs.realpathSync.native(wt);
  return command.map((el) => {
    if (!el.startsWith('./')) return el;
    const segs = el.slice(2).split('/').filter((x) => x !== '' && x !== '.');
    if (segs.includes('..')) throw new Error(OUTSIDE_WT);
    let cur = root;
    for (let i = 0; i < segs.length; i++) {
      const next = path.join(cur, segs[i]);
      let st;
      try { st = fs.lstatSync(next); } catch (e) {
        if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return path.join(next, ...segs.slice(i + 1));
        throw new Error(OUTSIDE_WT);
      }
      if (st.isSymbolicLink()) {
        let real;
        try { real = fs.realpathSync.native(next); } catch { throw new Error(OUTSIDE_WT); }
        if (!within(real, root)) throw new Error(OUTSIDE_WT);
        cur = real;
      } else cur = next;
    }
    return cur;
  });
}

const exists = (p) => { try { fs.lstatSync(p); return true; } catch { return false; } };

// FACTORY_HOME/work/<repo-key>/<ID>-<sha> by realpath; refuses symlinked work dirs.
function workDir(repoKey, id, sha) {
  const work = path.join(sbx.canonical(factoryHome()), 'work');
  for (const d of [work, path.join(work, repoKey)]) {
    if (!exists(d)) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(d);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('refusing to verify: a FACTORY_HOME work directory is a symlink');
  }
  return path.join(work, repoKey, `${id}-${sha}`);
}

// Quarantine-then-delete. Only call once nothing sandboxed from the run can be alive. Returns null, or { message, pruneFailed } (no paths).
//   1. rename(2) the worktree to FACTORY_HOME/trash/<random> (same volume, 0700); on failure it stays where it is (never rm in place);
//   2. `git worktree prune` from the clone (the only git call; it checks the registered path, now gone, and never reads the moved tree);
//   3. delete the quarantined tree (fs.rmSync unlinks symlinks, it does not follow them).
function removeWorktree(git, dir, trashRoot) {
  if (exists(dir)) {
    let q;
    try {
      const st = fs.lstatSync(trashRoot.parent);
      if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('FACTORY_HOME is not a plain directory');
      if (!exists(trashRoot.dir)) fs.mkdirSync(trashRoot.dir, { mode: 0o700 });
      const t = fs.lstatSync(trashRoot.dir);
      if (t.isSymbolicLink() || !t.isDirectory()) throw new Error('trash is not a plain directory');
      q = path.join(trashRoot.dir, crypto.randomBytes(12).toString('hex'));
      fs.renameSync(dir, q);
    } catch { return { message: 'the verification worktree could not be moved to the trash: it was left in place', pruneFailed: false }; }
    const pruned = prune(git);
    try { fs.rmSync(q, { recursive: true, force: true }); } catch { /* reported below */ }
    const undeleted = exists(q) ? 'the quarantined verification worktree could not be deleted' : null;
    if (!pruned) return { message: undeleted ? `${PRUNE_FAILED}; ${undeleted}` : PRUNE_FAILED, pruneFailed: true };
    return undeleted ? { message: undeleted, pruneFailed: false } : null;
  }
  return prune(git) ? null : { message: PRUNE_FAILED, pruneFailed: true };
}
const PRUNE_FAILED = 'git worktree prune failed in the factory clone: a stale verification worktree registration remains';
const prune = (git) => { try { return git('worktree', 'prune')?.code === 0; } catch { return false; } };

// { <scenario id>: <family word> } for the non-passing cli scenarios: ids are SCEN_ID (checked by scenarioPlan) and words are only
// CLI_FAMILIES entries, so nothing else (no output, path or argument) can reach the driver's brief through it. Not in the verdict.
// ui scenarios add only UI_FAMILIES words.
function familyMap(results, families, list) {
  const out = {};
  results.forEach((r, i) => {
    const words = list[i]?.kind === 'ui' ? UI_FAMILIES : CLI_FAMILIES;
    if ((r.status !== 'pass' || r.flaky) && SCEN_ID.test(r.id) && words.includes(families[i])) out[r.id] = families[i];
  });
  return out;
}

const combine = (runs) => {
  const flaky = runs.some((r) => r !== runs[0]);
  return { status: flaky ? 'fail' : runs[0], flaky };
};

// U29: the default budget of a set with ui scenarios.
const uiBudgetS = (nUi, timeoutS) => Math.min(MAX_BUDGET_S, DEFAULT_BUDGET_S + nUi * 4 * (timeoutS + 180));
const EVALUATOR_DEFAULTS = Object.freeze({ timeoutS: 900, maxTurns: 60 });

// verifyFeature({ repoKey, id, sha, baseRef, config, scenarios, criteriaHash, git, budgetS, evaluator }, seams?)
//   -> { verdict, doc, brief, reused[, families][, sessions, steered, faults][, cleanupError] }
//   git: (...args) => { code, out, err }, bound to the factory clone (gitSafe). config: the BASE config. scenarios: the stored doc.
//   budgetS: overall wall-clock budget in seconds (default 7200; a set with ui scenarios defaults to U29's formula); exceeding it
//   throws (after cleanup). evaluator: { timeoutS, maxTurns, model, effectiveModel } (defaults from config.verification.*.evaluator).
// Throws (after stopping the app and removing the worktree when that is safe) on refusals and crashes; a thrown error may carry
// `cleanupError`. A ui set adds: EvaluatorFault (a run faulted twice in a row: no verdict, hold the feature) and VerifyInterrupted
// (a usage limit, a stop or a budget hit before or during an evaluator session: no verdict).
// Phase 1c (app.processes, app.services): an InfraFault (services.mjs: a driver-side service fault, never a builder-phase failure)
// is retried ONCE from fresh state (everything of the first attempt torn down: worktree, run temp, containers; a new run id), and
// thrown when the retry faults too. An attempt whose cleanup was incomplete (cleanupError) is never retried.
export async function verifyFeature(args = {}, seams = {}) {
  for (let attempt = 0; ; attempt++) {
    try { return await verifyOnce(args, seams); } catch (e) {
      if (!(e instanceof InfraFault) || attempt >= 1 || e.cleanupError) throw e;
    }
  }
}

async function verifyOnce({ repoKey, id, sha, baseRef, config, scenarios, criteriaHash, git, budgetS, evaluator = {} } = {}, seams = {}) {
  const s = { ...DEFAULT_SEAMS, ...seams };
  checkRepoKey(repoKey);
  if (typeof id !== 'string' || id.length > 64 || !FEATURE_ID.test(id)) throw new Error('invalid feature id (expected FEATURE-<n>)');
  if (typeof sha !== 'string' || !SHA.test(sha)) throw new Error('invalid sha (expected 40 lowercase hex characters)');
  if (typeof baseRef !== 'string' || !BASE_REF.test(baseRef) || baseRef.split('/').some((p) => p === '..' || p === '.')) throw new Error('invalid base ref (expected refs/remotes/origin/<branch>)');
  if (typeof git !== 'function') throw new Error('invalid git runner (expected a function bound to the factory clone)');
  if (typeof criteriaHash !== 'string' || !HASH.test(criteriaHash)) throw new Error('invalid criteria hash');
  const { kind, list } = scenarioPlan(scenarios, criteriaHash);
  const isCli = kind === 'cli';
  const hasUi = kind === 'ui' || kind === 'api+ui';
  const nUi = list.filter((x) => x.kind === 'ui').length;
  const ev = {
    timeoutS: evaluator.timeoutS ?? config?.verification?.session_timeout_s?.evaluator ?? EVALUATOR_DEFAULTS.timeoutS,
    maxTurns: evaluator.maxTurns ?? config?.verification?.max_turns?.evaluator ?? EVALUATOR_DEFAULTS.maxTurns,
    model: evaluator.model ?? config?.verification?.model?.evaluator ?? null,
  };
  if (hasUi && (!Number.isInteger(ev.timeoutS) || ev.timeoutS < 60 || ev.timeoutS > 7200)) throw new Error('invalid evaluator session timeout (expected 60-7200 seconds)');
  if (hasUi && (!Number.isInteger(ev.maxTurns) || ev.maxTurns < 5 || ev.maxTurns > 1000)) throw new Error('invalid evaluator max turns (expected 5-1000)');
  if (budgetS === undefined) budgetS = hasUi ? uiBudgetS(nUi, ev.timeoutS) : DEFAULT_BUDGET_S;
  if (!Number.isInteger(budgetS) || budgetS < 1 || budgetS > MAX_BUDGET_S) throw new Error(`invalid budget (expected 1-${MAX_BUDGET_S} seconds)`);
  const plan = isCli ? cliPlan(config) : appPlan(config, { ui: hasUi });
  // app.processes (Phase 1c): several processes on ports allocated per verification, optional Docker services. Legacy (app.start +
  // base_url) keeps the single fixed-port path below unchanged.
  const multi = !isCli && Array.isArray(config?.app?.processes);
  const hasSvc = multi && !!plan.services && Object.keys(plan.services).length > 0;
  const scHash = scenariosHash(scenarios);
  // families: cli and ui sets (fixed words per failing scenario id); api sets keep their 1a result shape.
  const withFamilies = isCli || hasUi;
  // fault_reasons: the EVALUATOR_FAULTS word of each fault, in order (fixed words; the driver counts evidence rejections from them).
  const uiExtra = () => (hasUi ? { sessions: [...uiSessions], steered: steeredRuns, faults: faultCount, fault_reasons: [...faultReasons] } : {});
  const uiSessions = []; let steeredRuns = 0; let faultCount = 0; const faultReasons = [];

  const prior = readVerdict(repoKey, id, sha);
  if (prior && verdictMatches(prior, { sha, scenariosHash: scHash, criteriaHash })) return { verdict: 'pass', doc: prior, brief: [], reused: true, ...(withFamilies ? { families: {} } : {}), ...uiExtra() };

  const deadline = s.now() + budgetS * 1000;
  const leftS = () => Math.ceil((deadline - s.now()) / 1000);
  const checkBudget = () => { if (leftS() <= 0) throw new Error('verification exceeded its time budget'); };
  // A cli set has no port: its after-phase checks are the survivor scan alone.
  // app.processes (R8): every process port on both loopbacks; a live service's port on ::1 (its 127.0.0.1 listener is the recorded
  // container's published port, exempt by container id: see strayContainers); a removed service's port on both.
  const procPorts = {}; // process name -> port, allocated once per verification
  let svc = null; let runId = null; let servicesDone = false; let svcPortsDown = []; let servicesLeft = null;
  // Once a builder phase (migrate, seed, a process) has run against the services, a later service fault (template snapshot, the
  // per-run reset) may be the builder's doing (a filled tmpfs, a killed server): it is the builder's outcome (blocked), never an
  // InfraFault hold, unless a re-probe shows Docker itself unreachable (spec "Fault handling"). Its text stays driver-side.
  let builderTouched = false; const serviceFaults = []; let unregisterExit = null;
  const onEither = async (port) => (await s.portInUse(port, '127.0.0.1')) || (await s.portInUse(port, '::1'));
  const listening = async () => {
    if (isCli) return false;
    if (!multi) return (await s.portInUse(plan.port, '127.0.0.1')) || (await s.portInUse(plan.port, '::1'));
    for (const port of Object.values(procPorts)) if (await onEither(port)) return true;
    for (const h of liveServices()) if (await s.portInUse(h.port, '::1')) return true;
    for (const port of svcPortsDown) if (await onEither(port)) return true;
    return false;
  };
  // The service handles, by name, as a list (never spread: adminUrl/adminPassword are non-enumerable and must stay with the driver).
  const liveServices = () => (svc ? ['postgres', 'redis'].filter((n) => svc[n]).map((n) => svc[n]) : []);
  // A container labeled with this run id that the driver did not record: fail closed (the only exemption is the recorded ids).
  const strayContainers = async () => {
    if (!svc) return false;
    const known = new Set(liveServices().map((h) => String(h.containerId).slice(0, 12)));
    return (await listLabeled({ docker: s.docker, runId })).some((cid) => !known.has(cid.slice(0, 12)));
  };

  const avail = s.sandboxAvailable();
  if (!avail?.ok) throw new Error(`untrusted-code sandbox unavailable (${avail?.reason ?? 'unknown'}); refusing to verify: there is no unsandboxed fallback`);
  // ui: the browser check must be current, the tools present, and the lock seams wired, before any worktree (U25).
  let uiTools = null;
  if (hasUi) {
    if (s.browserStatus()?.ok !== true) throw new Error('needs browser: run factory browser --check (the browser check is missing or stale); refusing to verify ui scenarios');
    if (typeof s.recordGroup !== 'function' || typeof s.recordMarker !== 'function') throw new Error('ui verification needs the recordGroup and recordMarker seams (the lock): refusing to verify ui scenarios');
    if (!s.serverArgv || !s.profileText) {
      uiTools = s.browserTools();
      if (!uiTools?.ok) throw new Error('needs browser: the browser tools are not installed or not trusted; refusing to verify ui scenarios');
      const probed = s.probedToolsSha();
      if (typeof probed !== 'string' || uiTools.manifest?.sha256 !== probed) throw new Error('needs browser: the browser tools changed since factory browser --check (the saved probe is stale); refusing to verify ui scenarios');
    }
  }
  if (hasSvc) {
    // R14: the run id goes into the lock before any container carries it (another driver's startup sweep spares exactly those).
    if (typeof s.recordRunId !== 'function') throw new Error('verification with app.services needs the recordRunId seam (the lock records the run id before any container starts): refusing to verify');
    // T4: the lock also records every app process group, so a later start sweep can kill what a killed driver left running.
    for (const k of ['recordGroup', 'forgetGroup']) if (typeof s[k] !== 'function') throw new Error(`verification with app.services needs the ${k} seam (the lock records each app process group): refusing to verify`);
    let v = null;
    try { v = await s.docker(['version', '--format', '{{.Server.Version}}'], {}); } catch { v = null; }
    if (v?.code !== 0) throw Object.assign(new Error('Docker is not reachable (docker version failed) and app.services needs it: refusing to verify; start Docker, then run again'), { code: DOCKER_UNREACHABLE });
  }
  // Ports from the OS's ephemeral range, each free on both loopbacks when picked and distinct from the other processes' and the
  // services' ports; re-checked before every phase start (R8). Docker picks service ports from the same range and a Redis restart
  // can move its port onto a process port that is not bound between runs: such a process gets a new port (placePorts per run).
  const allocate = async (name) => {
    const taken = new Set([...Object.entries(procPorts).filter(([n]) => n !== name).map(([, p]) => p), ...liveServices().map((h) => h.port)]);
    for (let i = 0; i < 20; i++) {
      const c = await s.allocatePort();
      if (Number.isInteger(c) && c >= 1 && c <= 65535 && !taken.has(c) && !(await onEither(c))) { procPorts[name] = c; return; }
    }
    throw new Error(`no free loopback port could be allocated for process "${name}": refusing to verify`);
  };
  const placePorts = async () => {
    const svcPorts = new Set(liveServices().map((h) => h.port));
    for (const p of plan.processes) if (procPorts[p.name] === undefined || svcPorts.has(procPorts[p.name])) await allocate(p.name);
  };
  if (multi) await placePorts();
  else if (await listening()) throw new Error(`port ${plan.port} is already in use (127.0.0.1 or ::1): refusing to verify while another process listens there`);
  if (git('rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`).code !== 0) throw new Error('base ref cannot be resolved in the factory clone');
  if (git('cat-file', '-e', `${sha}^{commit}`).code !== 0) throw new Error('sha is not a commit in the factory clone');
  const env = appEnv(git, baseRef, plan);

  const wt = workDir(repoKey, id, sha);
  const fhReal = sbx.canonical(factoryHome());
  const trash = { parent: fhReal, dir: path.join(fhReal, 'trash') };
  if (exists(wt)) { // a crashed or escaped earlier run: only cleared when nothing from it is still alive
    if ((await s.survivors([wt])) > 0) throw new Error('leftover worktree: a process from an earlier run is still running there; refusing to verify');
    const left = removeWorktree(git, wt, trash);
    if (left) throw new Error(`leftover worktree: ${left.message}`);
  }

  let tmp = null, running = null, escaped = false, failure = null, outcome = null;
  const browserTemps = []; // U39: each evaluator run's own run temp, a sibling of tmp; a survivor marker from its creation on
  const runTokens = []; // U56: forbidden strings of the brief
  const markers = () => [wt, tmp, ...browserTemps].filter(Boolean);
  // After a sandboxed phase: anything listening on either loopback, or any process still carrying this run's markers, is an escape.
  const afterPhase = async (phase) => {
    if (await listening() || (await s.survivors(markers())) > 0) {
      escaped = true;
      throw new Error(isCli ? `a process from ${phase} is still running after it finished` : multi ? `a process from ${phase} is still running or listening on a run port after it finished` : `a process from ${phase} is still running or listening on port ${plan.port} after it finished`);
    }
    if (await strayContainers()) {
      escaped = true;
      throw new Error(`a container labeled with this verification's run id that the driver did not start exists after ${phase}`);
    }
  };
  // app.processes: the running processes by name, in start order (a Map). Stopped in REVERSE start order; one that does not exit
  // stays in the map (running stays set: the worktree is then left in place).
  const procs = new Map();
  const stopAll = async () => {
    if (!procs.size) { running = null; return; }
    if (plan.stop) {
      try { await s.runSandboxed(plan.stop, { cwd: wt, env, timeoutS: STOP_TIMEOUT_S, profile: s.sandboxProfile({ writable: [wt], tmpDir: tmp, network: phaseNetwork(Object.values(procPorts)) }), tmpDir: tmp }); } catch { /* the group kills below are the real stop */ }
    }
    for (const name of [...procs.keys()].reverse()) {
      const h = procs.get(name);
      try { await s.stopApp(h, { graceMs: STOP_GRACE_MS }); } catch { /* checked below */ }
      if (!s.alive(h)) {
        procs.delete(name);
        if (typeof s.forgetGroup === 'function' && h?.pgid) { try { s.forgetGroup(h.pgid); } catch { /* kept: killed on the next start */ } }
      }
    }
    running = procs.size ? procs : null;
    if (procs.size) throw new Error(`the process group of ${[...procs.keys()].join(', ')} did not exit after stop`);
  };
  // Services go last, whatever happened: the recorded containers, then anything still labeled with this run id; then nothing may
  // remain. Returns null, or a message (fail closed: the caller treats it like an escape).
  const teardownServices = async () => {
    if (!runId || servicesDone) return null;
    servicesDone = true;
    const problems = [];
    svcPortsDown = liveServices().map((h) => h.port);
    if (svc) { try { await svc.stop(); } catch (e) { problems.push(e?.message ?? String(e)); } }
    svc = null;
    try { await sweepContainers({ docker: s.docker, runId }); } catch (e) { problems.push(e?.message ?? String(e)); }
    let left = null;
    try { left = await listLabeled({ docker: s.docker, runId }); } catch (e) { problems.push(e?.message ?? String(e)); }
    if (left && left.length === 0) { if (unregisterExit) { try { unregisterExit(); } catch { /* best effort */ } unregisterExit = null; } return null; }
    return `service containers of this verification could not be removed (${left ? left.length : 'unknown number'} left)${problems.length ? `: ${problems.join('; ').slice(0, 500)}` : ''}`;
  };
  const stopRunning = async (profile) => {
    if (multi) return stopAll();
    if (!running) return;
    if (plan.stop) { try { await s.runSandboxed(plan.stop, { cwd: wt, env, timeoutS: STOP_TIMEOUT_S, profile, tmpDir: tmp }); } catch { /* the group kill below is the real stop */ } }
    try { await s.stopApp(running, { graceMs: STOP_GRACE_MS }); } catch { /* checked below */ }
    if (s.alive(running)) throw new Error('the app process group did not exit after stop');
    running = null;
  };

  try {
    const add = git('worktree', 'add', '--detach', wt, sha);
    if (add.code !== 0) throw new Error('git worktree add failed for the verification worktree');
    tmp = s.makeRunTemp();
    // Phase 1c: services first (a driver-side fault surfaces before any builder phase ran against them), then bootstrap (roles,
    // database, extensions, Redis ACL). Every fault here is an InfraFault from services.mjs.
    if (hasSvc) {
      runId = `v-${crypto.randomBytes(10).toString('hex')}`;
      s.recordRunId(runId);
      // Final review m-5: as readiness does, an exit or signal removes this run's labeled containers (sync, best effort), so a
      // killed verification does not leave them running until a later start sweep. Dropped once teardown confirms none is left.
      unregisterExit = (s.registerExitCleanup || proc.registerCleanup)(labelCleanup(runId, s.syncSpawn));
      svc = await s.provision(plan.services, { runId, docker: s.docker });
      for (const h of liveServices()) await h.bootstrap();
      await placePorts();
    }
    const setupProfile = s.sandboxProfile({ writable: [wt], tmpDir: tmp, network: 'registries' });
    const runProfile = isCli || multi ? null : s.sandboxProfile({ writable: [wt], tmpDir: tmp, network: { localhostPort: plan.port } });
    // A ./ element that a committed symlink points out of the worktree is refused before any phase runs.
    if (isCli) resolveCommand(plan.command, wt);

    // The ui session's context. Its seams wrap the caller's so browser run temps become survivor markers and run tokens brief filters.
    let uiCtxBase = null;
    if (hasUi) {
      const fh = fhReal;
      const evRoot = path.join(fh, 'evidence');
      // U18: one sha per feature is kept: the feature's older (and any earlier same-sha) evidence goes before the first run.
      for (const d of [evRoot, path.join(evRoot, repoKey)]) {
        if (!exists(d)) fs.mkdirSync(d, { mode: 0o700 });
        const st = fs.lstatSync(d);
        if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('refusing to verify: a FACTORY_HOME evidence directory is a symlink');
      }
      fs.rmSync(path.join(evRoot, repoKey, id), { recursive: true, force: true });
      const settingsFile = s.evaluatorSettings(fh);
      const tools = uiTools;
      uiCtxBase = {
        fh, canary: scenarios.canary, origin: plan.ui.origin, port: plan.port, settingsFile, maxTurns: ev.maxTurns, model: ev.model, prefix: s.prefix ?? MCP_TOOL_PREFIX,
        evidenceDir: (sc, n) => path.join(evRoot, repoKey, id, sha, sc.id, `r${n}`),
        seams: {
          makeRunTemp: () => { const d = s.makeRunTemp(); browserTemps.push(d); return d; },
          removeRunTemp: s.removeRunTemp, keepRunTemp: s.keepRunTemp,
          runSession: s.runSession, beforeSession: s.beforeSession, shouldAbort: s.shouldAbort, abortPollMs: s.abortPollMs,
          onSession: (e) => { uiSessions.push(e); s.onSession(e); },
          serverArgv: s.serverArgv ?? (({ brun, origin, viewport, profileText, origins }) => browserServerArgv({ tools, profileText, brun, origin, viewport, origins })),
          profileText: s.profileText ?? (({ brun, port, ports }) => browserProfileText({ brun, port, ports, tools })),
          recordGroup: s.recordGroup, recordMarker: s.recordMarker, killGroup: s.killGroup, survivorPids: s.survivorPids, teardownGraceMs: s.teardownGraceMs,
          ...(s.holdLock ? { holdLock: s.holdLock } : {}), ...(s.registerCleanup ? { registerCleanup: s.registerCleanup } : {}),
          newRunToken: () => { const t = s.newRunToken(); runTokens.push(t); return t; },
        },
      };
    }
    const uiAttempts = new Map(); // scenario id -> sessions started (evidence r<n>)
    // `run` (app.processes only): { origin, connectPorts, allowedOrigins } of this run's ports. A legacy run has none: the plan's fixed origin and port.
    const uiCall = async (sc, run = null) => {
      // U29: at least 60 s left to start, and the session timeout clipped to what is left.
      const left = leftS();
      if (left < EVALUATOR_MIN_START_S) throw new Error('verification exceeded its time budget');
      const n = (uiAttempts.get(sc.id) ?? 0) + 1; uiAttempts.set(sc.id, n);
      const { evidenceDir, ...base } = uiCtxBase;
      const startPath = typeof sc.start === 'string' ? sc.start : plan.ui.entry;
      return s.runUiScenario(sc, { ...base, ...(run ?? {}), startUrl: `${run?.origin ?? plan.ui.origin}${startPath}`, viewport: sc.viewport ?? 'desktop', maxTurns: uiTurnCap(sc, ev.maxTurns), evidenceRoot: evidenceDir(sc, n), timeoutS: Math.min(ev.timeoutS, left) });
    };

    // One run of an api or ui scenario: { status[, family][, steered] }.
    const oneRun = async (sc) => {
      checkBudget();
      if (plan.seed) {
        let r;
        try { r = await s.runSandboxed(plan.seed, { cwd: wt, env, timeoutS: Math.min(SEED_TIMEOUT_S, leftS()), profile: runProfile, tmpDir: tmp }); } finally { await afterPhase('app.seed'); }
        if (r?.code !== 0 || r?.timedOut) return { status: 'blocked' };
      } else if (await listening()) { escaped = true; throw new Error(`port ${plan.port} is in use right before the app start`); }
      // With a seed, afterPhase('app.seed') above was the port check immediately before the start.
      let status = 'blocked'; let extra = {}; let uiErr = null;
      running = s.startSandboxed(plan.start, { cwd: wt, env, profile: runProfile, tmpDir: tmp });
      try {
        if (await s.waitReady(plan.ready, running) && s.alive(running)) {
          if (sc.kind === 'ui') {
            try {
              const r = await uiCall(sc);
              status = STATUSES.has(r?.status) ? r.status : 'blocked';
              if (r?.steered === true && status === 'fail') extra = { steered: true };
              else if (UI_FAMILIES.includes(r?.family) && status !== 'pass') extra = { family: r.family };
            } catch (e) { uiErr = e; }
          } else {
            const r = await s.runApiScenario(sc, plan.baseUrl);
            status = STATUSES.has(r?.status) ? r.status : 'blocked';
          }
          if (!uiErr && !s.alive(running)) { status = 'blocked'; extra = {}; } // the app died: whoever answered may not have been the app
        }
      } finally { await stopRunning(runProfile); }
      if (uiErr?.escaped) { escaped = true; throw uiErr; }
      // A fault is retried from a fresh seed and app: this run's after-phase check comes first.
      await afterPhase('the app');
      if (uiErr) throw uiErr;
      return { status, ...extra };
    };
    // app.processes, one run of an api scenario: { status }. Reset (R3: database re-cloned from the template and checked clean, Redis
    // restarted), the R8 port check, seed, every process started in depends_on order (each with its own profile: bind its port,
    // connect its list) and ready, the scenario against the entry process, stop in reverse order, the after-phase check. Ports,
    // URLs, env and profiles are rebuilt per run (R12: a Redis restart moves its published port). Only service faults are
    // InfraFaults; a seed failure, a readiness timeout or a dead process is `blocked`.
    const phaseHandles = () => ({
      ...(svc?.postgres ? { postgres: { owner_url: svc.postgres.ownerUrl, app_url: svc.postgres.appUrl } } : {}),
      ...(svc?.redis ? { redis: { url: svc.redis.url } } : {}),
    });
    // A runtime process never sees the owner URL.
    const runtimeHandles = () => ({
      ...(svc?.postgres ? { postgres: { app_url: svc.postgres.appUrl } } : {}),
      ...(svc?.redis ? { redis: { url: svc.redis.url } } : {}),
    });
    const runPorts = () => ({
      processes: { ...procPorts },
      services: { ...(svc?.postgres ? { postgres: svc.postgres.port } : {}), ...(svc?.redis ? { redis: svc.redis.port } : {}) },
    });
    const phaseNet = phaseNetwork;
    // true: the fault is the builder's outcome (recorded driver-side in service_faults); false: it stays an InfraFault.
    const builderOutcome = async (e) => {
      if (!(e instanceof InfraFault) || !builderTouched) return false;
      let v = null;
      try { v = await s.docker(['version', '--format', '{{.Server.Version}}'], {}); } catch { v = null; }
      if (v?.code !== 0) return false; // Docker itself is gone: a driver-side fault
      serviceFaults.push(String(e.message).slice(0, 300)); // services.mjs messages are redacted
      return true;
    };
    // The browser's reach (Task 9): the entry process's port plus the PROCESS ports the entry process lists in connects (connectPortsFor
    // semantics: default all other processes), never a service port, so a `connects` that names postgres or redis adds nothing here.
    // --allowed-origins is the entry origin plus those same processes' origins. The tap still navigates on the entry origin only.
    const uiRunPorts = (ports) => {
      const entry = plan.processes.find((x) => x.name === plan.entry);
      const procPortSet = new Set(Object.values(ports.processes));
      const peers = connectPortsFor(entry, { ports, plan }).connect.filter((p) => procPortSet.has(p));
      const entryPort = ports.processes[plan.entry];
      return {
        origin: originOf(plan, ports), port: entryPort, connectPorts: [entryPort, ...peers],
        allowedOrigins: [originOf(plan, ports), ...peers.map((p) => `http://127.0.0.1:${p}`)],
      };
    };
    const oneRunMulti = async (sc) => {
      checkBudget();
      try {
        if (svc?.postgres) { await svc.postgres.cloneFromTemplate(); await svc.postgres.assertClean(); }
        if (svc?.redis) await svc.redis.restart();
      } catch (e) {
        if (await builderOutcome(e)) return { status: 'blocked' };
        throw e;
      }
      await placePorts();
      if (await listening()) { escaped = true; throw new Error('a run port is in use (127.0.0.1 or ::1) right before the seed and app start'); }
      if (plan.seed) {
        const ph = resolvePhase(plan.seed, { handles: phaseHandles() });
        const profile = s.sandboxProfile({ writable: [wt], tmpDir: tmp, network: phaseNet(liveServices().map((h) => h.port)) });
        let r;
        builderTouched = true;
        try { r = await s.runSandboxed(ph.argv, { cwd: wt, env: { ...env, ...ph.env }, timeoutS: Math.min(SEED_TIMEOUT_S, leftS()), profile, tmpDir: tmp }); } finally { await afterPhase('app.seed'); }
        if (r?.code !== 0 || r?.timedOut) return { status: 'blocked' };
      }
      const ports = runPorts();
      const ctx = { ports, handles: runtimeHandles() };
      let status = 'blocked'; let extra = {}; let uiErr = null;
      try {
        let up = true;
        for (const name of startOrder(plan.processes)) {
          const p = plan.processes.find((x) => x.name === name);
          if (await onEither(procPorts[name])) { escaped = true; throw new Error(`port ${procPorts[name]} is in use (127.0.0.1 or ::1) right before process "${name}" starts`); }
          const profile = s.sandboxProfile({ writable: [wt], tmpDir: tmp, network: { localhostPorts: connectPortsFor(p, { ports, plan }) } });
          const pEnv = { ...env, PORT: String(procPorts[name]), ...resolveProcessEnv(p, ctx) };
          builderTouched = true;
          const h = s.startSandboxed(resolveProcessStart(p, ctx), { cwd: wt, env: pEnv, profile, tmpDir: tmp });
          procs.set(name, h); running = procs;
          // T4: the lock records the group, so a fresh driver's start sweep kills it if this driver dies (SIGKILL) before the stop.
          // A failed record (the lock lost to another driver, a write error) fails closed: the throw ends this run, and the finally
          // below stops every started group, this one included. Required with app.services; otherwise recorded when wired.
          if (typeof s.recordGroup === 'function' && h?.pgid) {
            try { s.recordGroup(h.pgid); } catch { throw new Error(`the process group of "${name}" could not be recorded in the lock: refusing to continue`); }
          }
          if (!(await s.waitReady(resolveProcessReady(p, ctx), h) && s.alive(h))) { up = false; break; }
        }
        if (up && sc.kind === 'ui') {
          try {
            const r = await uiCall(sc, uiRunPorts(ports));
            status = STATUSES.has(r?.status) ? r.status : 'blocked';
            if (r?.steered === true && status === 'fail') extra = { steered: true };
            else if (UI_FAMILIES.includes(r?.family) && status !== 'pass') extra = { family: r.family };
          } catch (e) { uiErr = e; }
          if (!uiErr && [...procs.values()].some((h) => !s.alive(h))) { status = 'blocked'; extra = {}; }
        } else if (up) {
          const r = await s.runApiScenario(sc, originOf(plan, ports));
          status = STATUSES.has(r?.status) ? r.status : 'blocked';
          if ([...procs.values()].some((h) => !s.alive(h))) status = 'blocked'; // a process died: whoever answered may not have been it
        }
      } finally { await stopRunning(); }
      if (uiErr?.escaped) { escaped = true; throw uiErr; }
      await afterPhase('the app');
      if (uiErr) throw uiErr;
      return { status, ...extra };
    };
    // U21: a faulted ui run is retried once; a second fault in a row ends verification (EvaluatorFault). Interruptions propagate.
    const uiRun = async (sc) => {
      for (let attempt = 0; ; attempt++) {
        try {
          const r = await (multi ? oneRunMulti : oneRun)(sc);
          if (r.steered) steeredRuns++;
          return r;
        } catch (e) {
          if (!(e instanceof EvaluatorFault)) throw e;
          faultCount++;
          faultReasons.push(EVALUATOR_FAULTS.includes(e.reason) ? e.reason : 'session_failed');
          if (attempt >= 1) throw e;
        }
      }
    };

    // cli run phase, per run of a scenario: a fresh per-run temp <tmp>/run-<random> (its own TMPDIR, and HOME = <run>/home made by
    // withTmp) holding a fresh empty case folder <run>/case, the cwd. Only that per-run temp is writable or readable among the run
    // dirs: earlier runs' dirs are siblings, outside it (FACTORY_HOME stays read-denied), so no state carries between runs or
    // scenarios. The worktree is mounted READ-ONLY; no network; no port checks, app start, seed or stop. Every invocation (the
    // scenario's setup runs included) goes through `run`, which runs the survivor scan right after it, before returning, so the next
    // invocation can never start before the previous one was scanned. The runner turns a throw from `run` into `blocked`, so a scan
    // failure or escape is kept in `cliFault`, every later invocation is refused, and it is rethrown once the runner returns.
    let cliFault = null;
    // A new empty directory, never through a planted link (mkdir fails on an existing name); the parent was made by this process.
    const freshDir = (d) => {
      fs.mkdirSync(d, { mode: 0o700 });
      const st = fs.lstatSync(d);
      if (st.isSymbolicLink() || !st.isDirectory() || fs.readdirSync(d).length !== 0) throw new Error('could not make a fresh run folder');
      return d;
    };
    const cliRun = async (sc, command) => {
      checkBudget();
      const runTmp = freshDir(path.join(tmp, `run-${crypto.randomBytes(8).toString('hex')}`));
      const caseDir = freshDir(path.join(runTmp, 'case'));
      const profile = s.sandboxProfile({ writable: [caseDir], readOnly: [wt], tmpDir: runTmp, network: 'none' });
      // withTmp sets the same HOME/TMPDIR from the profile's run temp; the survivor markers ([wt, tmp]) cover every per-run temp.
      const runEnv = { ...env, CI: '1', NO_COLOR: '1', HOME: path.join(runTmp, 'home'), TMPDIR: runTmp };
      const run = async (argv, { stdin, timeoutS } = {}) => {
        if (cliFault) throw cliFault;
        if (leftS() <= 0) { cliFault = new Error('verification exceeded its time budget'); throw cliFault; }
        try {
          return await s.runSandboxedCapture(argv, { cwd: caseDir, env: runEnv, timeoutS: Math.max(1, Math.min(timeoutS ?? plan.timeoutS, leftS())), profile, tmpDir: runTmp, stdin });
        } finally {
          try { await afterPhase('app.cli'); } catch (e) { cliFault ??= e; }
        }
      };
      const r = await s.runCliScenario(sc, { command, timeoutS: plan.timeoutS, caseDir, run });
      if (cliFault) throw cliFault;
      const status = STATUSES.has(r?.status) ? r.status : 'blocked';
      return { status, failed: status === 'pass' ? undefined : r?.failed };
    };

    checkBudget();
    let setupOk = true;
    let migrateRerunFailed = false;
    if (plan.setup) {
      let r;
      try { r = await s.runSandboxed(plan.setup, { cwd: wt, env, timeoutS: Math.min(SETUP_TIMEOUT_S, leftS()), profile: setupProfile, tmpDir: tmp }); } finally { await afterPhase('app.setup'); }
      setupOk = r?.code === 0 && !r?.timedOut;
    }
    // Phase 1c: app.migrate as the owner role (owner URL), connect to postgres only; a failure blocks every scenario (family setup),
    // like a failed setup. Then the template is snapshotted ONCE (also without a migrate, so every run can be re-cloned).
    if (multi && setupOk && plan.migrate) {
      if (await listening()) { escaped = true; throw new Error('a run port is in use (127.0.0.1 or ::1) right before app.migrate'); }
      const ph = resolvePhase(plan.migrate, { handles: phaseHandles() });
      const profile = s.sandboxProfile({ writable: [wt], tmpDir: tmp, network: phaseNet(svc?.postgres ? [svc.postgres.port] : []) });
      let r;
      builderTouched = true;
      try { r = await s.runSandboxed(ph.argv, { cwd: wt, env: { ...env, ...ph.env }, timeoutS: Math.min(SETUP_TIMEOUT_S, leftS()), profile, tmpDir: tmp }); } finally { await afterPhase('app.migrate'); }
      setupOk = r?.code === 0 && !r?.timedOut;
      // Migrate twice (ruling A1): the same command, sandbox and env again, on the migrated database, before the snapshot. A
      // migration must be safe to run again; one that fails (or times out) the second time is a defect of the feature: the scenarios
      // are not run (the database may be half changed) and the verdict is fail with one fixed brief line (MIGRATE_RERUN_SYMPTOM),
      // never a setup block. One extra migrate per verification, not per scenario run.
      if (setupOk) {
        checkBudget();
        if (await listening()) { escaped = true; throw new Error('a run port is in use (127.0.0.1 or ::1) right before the second app.migrate'); }
        let r2;
        try { r2 = await s.runSandboxed(ph.argv, { cwd: wt, env: { ...env, ...ph.env }, timeoutS: Math.min(SETUP_TIMEOUT_S, leftS()), profile, tmpDir: tmp }); } finally { await afterPhase('app.migrate'); }
        if (!(r2?.code === 0 && !r2?.timedOut)) { setupOk = false; migrateRerunFailed = true; }
      }
    }
    if (multi && setupOk && svc?.postgres) {
      try { await svc.postgres.snapshotTemplate(); } catch (e) {
        if (!(await builderOutcome(e))) throw e;
        setupOk = false; // after migrate: the snapshot fault blocks the set like a failed setup
      }
    }
    // Again after app.setup (which may have created or replaced the ./ targets, e.g. node_modules); the worktree is read-only from here.
    const command = isCli && setupOk ? resolveCommand(plan.command, wt) : null;
    const results = new Array(list.length);
    // cli and ui: the failed family word of a non-passing scenario (for the brief; never stored in the verdict)
    const families = new Array(list.length).fill(undefined);
    const skipped = new Set(); // ui scenarios recorded blocked without a run (an api scenario failed first): left out of this brief
    // U25: api scenarios run first; if any is not a clean pass, the ui scenarios are recorded blocked without running.
    // U31: the ui runs a previous, interrupted verification of this same commit finished; reused only when every hash still matches.
    const cpDoc = (runs) => ({ sha, scenarios_hash: scHash, criteria_hash: criteriaHash, evaluator_hash: evHash, runs });
    let evHash = null; const cpRuns = []; const cpDone = new Map();
    if (hasUi) {
      evHash = evaluatorHash({ promptText: s.evaluatorPrompt(), effectiveModel: ev.model });
      const cp = readCheckpoint(repoKey, id, sha, { scenarios_hash: scHash, criteria_hash: criteriaHash, evaluator_hash: evHash });
      for (const r of cp?.runs ?? []) { cpRuns.push(r); cpDone.set(`${r.id}#${r.run}`, r); }
    }
    const order = [...list.keys()].sort((a, b) => (list[a].kind === 'ui') - (list[b].kind === 'ui') || a - b);
    let apiBad = false;
    for (const i of order) {
      const sc = list[i];
      const ui = sc.kind === 'ui';
      if (ui && apiBad) { results[i] = { id: sc.id, covers: [...sc.covers], status: 'blocked', flaky: false }; skipped.add(i); continue; }
      const runs = []; const fams = [];
      for (let k = 0; k < RUNS; k++) {
        if (!setupOk) {
          runs.push('blocked'); fams.push(ui ? undefined : 'setup'); // an app-side block has no ui family (U20)
        } else if (isCli) {
          const r = await cliRun(sc, command);
          runs.push(r.status); fams.push(r.failed);
        } else if (ui) {
          const kept = cpDone.get(`${sc.id}#${k + 1}`);
          if (kept) { runs.push(kept.status); fams.push(kept.family); } else {
            let r;
            try { r = await uiRun(sc); } catch (e) {
              // A scenario that already failed makes the verdict fail whatever this one does: its double fault is recorded as blocked
              // (never a pass) instead of throwing away the real symptom and holding the feature.
              if (!(e instanceof EvaluatorFault) || !results.some((x) => x && x.status !== 'pass')) throw e;
              runs.push('blocked'); fams.push(undefined);
              break;
            }
            runs.push(r.status); fams.push(r.family);
            cpRuns.push({ id: sc.id, run: k + 1, status: r.status, ...(r.family && UI_FAMILIES.includes(r.family) ? { family: r.family } : {}), ...(r.steered === true ? { steered: true } : {}) });
            try { writeCheckpoint(repoKey, id, cpDoc(cpRuns)); } catch { /* a checkpoint only saves work: a failed write costs a repeat, never a wrong result */ }
          }
        } else runs.push((await (multi ? oneRunMulti : oneRun)(sc)).status);
        if (ui && runs[0] !== 'pass') break; // U22: ui only, run 2 is skipped when run 1 did not pass
      }
      results[i] = { id: sc.id, covers: [...sc.covers], ...combine(runs) };
      families[i] = isCli || ui ? fams[runs.findIndex((x) => x !== 'pass')] : undefined;
      if (!ui && (results[i].status !== 'pass' || results[i].flaky)) apiBad = true;
    }
    checkBudget();
    if (multi) { // services go before the last check, which then covers their ports on both loopbacks and their containers
      const left = await teardownServices();
      if (left) { escaped = true; servicesLeft = left; throw new Error(left); }
    }
    await afterPhase('the run'); // before the verdict is written: an escape must never leave a stored (reusable) verdict
    const verdict = results.length > 0 && results.every((r) => r.status === 'pass' && !r.flaky) ? 'pass' : 'fail';
    const doc = { feature: id, sha, scenarios_hash: scHash, criteria_hash: criteriaHash, results, verdict, at: new Date().toISOString(), ...(migrateRerunFailed ? { migrate_rerun: 'fail' } : {}) };
    writeVerdict(repoKey, doc);
    if (hasUi) removeCheckpoint(repoKey, id, sha);
    const brief = verdict === 'pass' ? [] : migrateRerunFailed ? [MIGRATE_RERUN_SYMPTOM] : symptomBrief(results.map((r, i) => ({ ...r, failed: families[i] })).filter((r, i) => !skipped.has(i) && (r.status !== 'pass' || r.flaky)), scenarios, scenarios.canary, runTokens);
    // cli and ui (the api result shape is unchanged): fixed family words per failing scenario id, for the driver's brief.
    outcome = { verdict, doc, brief, reused: false, ...(withFamilies ? { families: familyMap(results, families, list) } : {}), ...uiExtra(), ...(serviceFaults.length ? { service_faults: [...serviceFaults] } : {}) };
  } catch (e) {
    failure = e;
    if (running) { try { await stopRunning(); } catch { /* still alive: the worktree stays (below) */ } }
  }
  // Phase 1c: the services of this run are removed whatever happened (after the processes). Containers left: fail closed.
  if (runId && !servicesDone) {
    const left = await teardownServices();
    if (left) { escaped = true; servicesLeft = left; if (!failure) failure = new Error(left); }
  }

  // Final sweep whatever happened (a phase may have thrown before its own check): no git call on the worktree while a
  // sandboxed process from this run may still be alive or listening.
  if (tmp && !running && !escaped) {
    try { if (await listening() || (await s.survivors(markers())) > 0) escaped = true; } catch { escaped = true; }
  }
  const removal = running ? { message: 'the app did not exit: the verification worktree was left in place' }
    : escaped ? { message: 'a process from the run is still running or listening: the verification worktree was left in place' }
      : removeWorktree(git, wt, trash);
  let cleanupError = removal?.message ?? null;
  if (tmp) {
    // Kept on an escape: also drop proc's on-exit delete, or it would rm the dir on driver exit while the escaped process lives.
    if (running || escaped) { try { s.keepRunTemp(tmp); } catch { /* nothing registered */ } } else { try { s.removeRunTemp(tmp); } catch { /* removed on process exit */ } }
  }
  for (const d of browserTemps) { // runUiScenario removes its own; one left behind by a throw is handled like tmp
    if (!exists(d)) continue;
    if (running || escaped) { try { s.keepRunTemp(d); } catch { /* nothing registered */ } } else { try { s.removeRunTemp(d); } catch { /* removed on process exit */ } }
  }
  if (escaped && outcome) { // found only by the last sweep, after the verdict was written: that verdict must not be reused
    const file = verdictPath(repoKey, id, sha);
    try { s.rmVerdict(file); } catch { /* checked below */ }
    if (exists(file)) { // could not be deleted: overwrite it with a fail verdict (never reused, never posted)
      const d = outcome.doc;
      try { writeVerdict(repoKey, { ...d, verdict: 'fail', results: d.results.map((r) => ({ ...r, status: r.status === 'pass' ? 'fail' : r.status })) }); } catch {
        cleanupError = [cleanupError, 'stored verdict could not be removed'].filter(Boolean).join('; ');
      }
    }
    outcome = null;
  }
  if (escaped && !failure) failure = new Error('a process from the run is still running or listening after verification');
  // Something was left behind: never an InfraFault (that would be retried and held as infra); a plain escape, the fault as its cause.
  if (escaped && failure instanceof InfraFault) failure = new Error(servicesLeft ?? 'a process, listener or container from the run is still present after verification', { cause: failure });
  if (removal?.pruneFailed && !failure) { failure = new Error(removal.message); failure.result = outcome; }
  if (failure) {
    if (cleanupError && failure && typeof failure === 'object') failure.cleanupError = cleanupError;
    if (hasUi && failure && typeof failure === 'object') Object.assign(failure, uiExtra());
    throw failure;
  }
  if (cleanupError) outcome.cleanupError = cleanupError;
  return outcome;
}

// ---- symptom brief ---------------------------------------------------------------------------------------------------------------
export const API_SYMPTOM = 'an endpoint returned an unexpected status or body';
export const CLI_SYMPTOM = 'a command exited, printed or wrote something unexpected';
export const UI_SYMPTOM = 'a page did not show or do what was expected';
// Migrate twice (A1): the only line of a verdict whose second app.migrate failed. Fixed text: no output, no exit code, no time.
export const MIGRATE_RERUN_SYMPTOM = 'app.migrate fails when it runs again on an already migrated database';
// The brief of a stored verdict (the factory rebuilds it after a restart): the fixed migrate line, else symptomBrief over the results
// that did not pass (or were flaky), with the cli failed-family words when known ({ 'S-n': word }).
export function verdictBrief(doc, scenarios, families = null) {
  if (!doc || typeof doc !== 'object') return [];
  if (doc.migrate_rerun === 'fail') return [MIGRATE_RERUN_SYMPTOM];
  const sc = Array.isArray(scenarios) ? { scenarios } : scenarios;
  return symptomBrief((Array.isArray(doc.results) ? doc.results : []).filter((r) => r.status !== 'pass' || r.flaky).map((r) => (families && typeof families[r.id] === 'string' ? { ...r, failed: families[r.id] } : r)), sc, sc?.canary);
}
// The only words a cli brief line may add: clicheck's `failed` family. Anything else (never expected) is dropped, not printed.
export const CLI_FAMILIES = Object.freeze(['exit', 'stdout', 'stderr', 'file', 'run', 'setup']);
const FALLBACK = 'behaviour does not satisfy';
const MAX_LINES = 50;
const MAX_IDS = 20;
const MAX_LINE = 300;
const MIN_LEAF = 4; // shorter scenario strings ("GET", "1") would match the fixed text by accident; the output is IDs + fixed text anyway
const MAX_NODES = 100000;
const ID = String.raw`(?:AC|EC|ER)-[1-9]\d{0,3}`;
const IDS = `${ID}(?:, ${ID})*`;
const LINE_SHAPE = new RegExp(`^(?:${IDS}: ${API_SYMPTOM}|${IDS}: ${CLI_SYMPTOM}(?: \\((?:${CLI_FAMILIES.join('|')})\\))?|${IDS}: ${UI_SYMPTOM}(?: \\((?:${UI_FAMILIES.join('|')})\\))?|${FALLBACK} ${IDS})$`);

// Every string value in a scenario's setup, request, assertions, steps, expectations and start (U24), plus the object keys inside
// request `body` / `headers` (data; elsewhere keys are schema words such as "status"), plus `extra` (run tokens, U56). null when too
// large to check.
export function scenarioStrings(list, canary, extra = []) {
  const out = new Set();
  if (typeof canary === 'string' && canary) out.add(canary);
  for (const x of Array.isArray(extra) ? extra : []) if (typeof x === 'string' && x) out.add(x);
  const stack = list.filter((x) => x && typeof x === 'object').flatMap((sc) => [sc.setup, sc.request, sc.assert, sc.steps, sc.expect, sc.run, sc.start].map((v) => [v, false]));
  let n = 0;
  while (stack.length) {
    const [v, data] = stack.pop();
    if (++n > MAX_NODES) return null;
    if (typeof v === 'string') { if (v.length >= MIN_LEAF) out.add(v); continue; }
    if (!v || typeof v !== 'object') continue;
    for (const [k, x] of Object.entries(v)) {
      if (data && !Array.isArray(v) && k.length >= MIN_LEAF) out.add(k);
      stack.push([x, data || (!Array.isArray(v) && (k === 'body' || k === 'headers'))]);
    }
  }
  return out;
}

// symptomBrief(failures, scenarios, canary) -> string[]: per failure `<covers IDs>: an endpoint returned an unexpected status or body`,
// or for a cli set `<covers IDs>: a command exited, printed or wrote something unexpected (<family>)`, where <family> is the failure's
// `failed` word only when it is one of CLI_FAMILIES (stored verdict results carry none: the line then has no family). Program output,
// args and expected values never appear. Only covers entries that are exactly criterion IDs survive; scenario ids, paths, data, the
// canary, quotes and URLs never appear.
// A line that would contain any scenario string falls back to `behaviour does not satisfy <IDs>`, else it is dropped. Deduped, then
// sorted by the covers string (the order of scenarios or results is not a signal), then capped.
// A ui failure's line is `<IDs>: a page did not show or do what was expected (<family>)`, the family only for a UI_FAMILIES word
// (none for steered runs and app-side blocks). The sentence is picked per failure by that scenario's kind (by id); `runTokens` are
// forbidden like the canary.
export function symptomBrief(failures, scenarios, canary, runTokens = []) {
  if (!Array.isArray(failures)) return [];
  const list = Array.isArray(scenarios) ? scenarios : Array.isArray(scenarios?.scenarios) ? scenarios.scenarios : [];
  const forbidden = scenarioStrings(list, canary, runTokens);
  if (!forbidden) return [];
  const safeId = (x) => typeof x === 'string' && x.length <= 7 && CRIT_ID.test(x);
  const allCli = list.length > 0 && list.every((x) => x?.kind === 'cli');
  const kindById = new Map(list.filter((x) => x && typeof x.id === 'string').map((x) => [x.id, x.kind]));
  const clean = (line) => line.length <= MAX_LINE && LINE_SHAPE.test(line) && ![...forbidden].some((f) => line.includes(f));
  const lines = new Map(); // covers head -> line
  for (const f of failures.slice(0, MAX_SCENARIOS)) {
    if (!f || typeof f !== 'object' || (f.status === 'pass' && f.flaky !== true)) continue;
    const ids = [...new Set((Array.isArray(f.covers) ? f.covers : []).filter(safeId))].slice(0, MAX_IDS);
    if (!ids.length) continue;
    const head = ids.join(', ');
    const kind = kindById.get(f.id) ?? (allCli ? 'cli' : 'api');
    const [sentence, words] = kind === 'cli' ? [CLI_SYMPTOM, CLI_FAMILIES] : kind === 'ui' ? [UI_SYMPTOM, UI_FAMILIES] : [API_SYMPTOM, []];
    const fam = words.includes(f.failed) ? f.failed : null;
    const candidates = [...(fam ? [`${head}: ${sentence} (${fam})`] : []), `${head}: ${sentence}`];
    const line = [...candidates, `${FALLBACK} ${head}`].find(clean);
    if (line && !lines.has(head)) lines.set(head, line);
  }
  return [...lines.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).slice(0, MAX_LINES).map((k) => lines.get(k));
}

// ---- factory/verified ------------------------------------------------------------------------------------------------------------
export const VERIFIED_CONTEXT = 'factory/verified';
export const VERIFIED_DESCRIPTION = 'Hidden verification scenarios passed on this commit';
const VERIFIED_LINE = /^Verified: \d+\/\d+ scenarios at [0-9a-f]{7,40}\r?$/;
const REPO = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}$/;

export const verifiedLine = (n, sha) => `Verified: ${n}/${n} scenarios at ${sha.slice(0, 7)}`;

// Replaces the first existing Verified line in place (dropping any others) or appends one after a blank line. Idempotent.
export function withVerifiedLine(body, line) {
  const text = typeof body === 'string' ? body : '';
  const lines = text.split('\n');
  const at = lines.findIndex((l) => VERIFIED_LINE.test(l));
  if (at >= 0) return lines.flatMap((l, i) => (i === at ? [line] : VERIFIED_LINE.test(l) ? [] : [l])).join('\n');
  const trimmed = text.replace(/\s+$/, '');
  return trimmed ? `${trimmed}\n\n${line}` : line;
}

const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };

// postVerified({ gh, repo, sha, n, pr, doc, repoKey, id }): commit status factory/verified=success on `sha`, then the PR body line
// `Verified: N/N scenarios at <short sha>` (a count only). gh: (...args) => { code, out, err }, argv only.
// `pr` (the PR number) is required: the body edit needs it, and the PR head must still be `sha`. `doc` is the verdict: it must be a
// consistent pass for exactly `sha` (verdictMatches against its own hashes) with exactly `n` results, and equal to the verdict file
// stored for (repoKey, id, sha) (same feature, sha, hashes and results).
export function postVerified({ gh, repo, sha, n, pr, doc, repoKey, id } = {}) {
  if (typeof gh !== 'function') throw new Error('invalid gh runner');
  if (typeof repo !== 'string' || !REPO.test(repo) || repo.split('/').some((p) => p === '.' || p === '..')) throw new Error('invalid repo (expected owner/name)');
  if (typeof sha !== 'string' || !SHA.test(sha)) throw new Error('invalid sha (expected 40 lowercase hex characters)');
  if (!Number.isInteger(n) || n < 1 || n > 1000) throw new Error('invalid scenario count');
  if (!Number.isInteger(pr) || pr < 1) throw new Error('invalid PR number');
  if (!validVerdict(doc) || !verdictMatches(doc, { sha, scenariosHash: doc.scenarios_hash, criteriaHash: doc.criteria_hash })) throw new Error('invalid verdict: a passing verdict for this exact commit is required');
  if (doc.results.length !== n) throw new Error('invalid scenario count: it must equal the number of verdict results');
  checkRepoKey(repoKey);
  if (repoKeyOf(repo) !== repoKey) throw new Error('invalid repo key: it must be derived from repo (owner/name -> owner__name)');
  if (typeof id !== 'string' || !FEATURE_ID.test(id) || doc.feature !== id) throw new Error('invalid feature id: it must match the verdict');
  const stored = readVerdict(repoKey, id, sha);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  if (!stored || stored.verdict !== 'pass' || !same([stored.feature, stored.sha, stored.scenarios_hash, stored.criteria_hash, stored.results], [doc.feature, doc.sha, doc.scenarios_hash, doc.criteria_hash, doc.results])) {
    throw new Error('invalid verdict: it does not match the verdict file stored for this commit');
  }

  const view = gh('pr', 'view', String(pr), '--json', 'body,headRefOid');
  const v = view.code === 0 ? parse(view.out) : null;
  if (!v || typeof v !== 'object') throw new Error(`gh pr view #${pr} failed`);
  if (v.headRefOid !== sha) throw new Error(`PR head of #${pr} is not the verified commit: not posting ${VERIFIED_CONTEXT}`);

  const post = gh('api', '-X', 'POST', `repos/${repo}/statuses/${sha}`, '-f', 'state=success', '-f', `context=${VERIFIED_CONTEXT}`, '-f', `description=${VERIFIED_DESCRIPTION}`);
  if (post.code !== 0) throw new Error(`posting the ${VERIFIED_CONTEXT} status failed`);
  const check = gh('api', `repos/${repo}/commits/${sha}/status`);
  const c = check.code === 0 ? parse(check.out) : null;
  if (!c || !Array.isArray(c.statuses) || !c.statuses.some((x) => x?.context === VERIFIED_CONTEXT && x?.state === 'success')) throw new Error(`the ${VERIFIED_CONTEXT} status is not visible on the commit after posting`);

  const line = verifiedLine(n, sha);
  const body = typeof v.body === 'string' ? v.body : '';
  const next = withVerifiedLine(body, line);
  if (next === body) return { line, edited: false };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-prbody-'));
  try {
    const file = path.join(dir, 'body.md');
    fs.writeFileSync(file, next, { mode: 0o600, flag: 'wx' });
    const e = gh('pr', 'edit', String(pr), '--body-file', file);
    if (e.code !== 0) throw new Error(`gh pr edit #${pr} failed`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  return { line, edited: true };
}
