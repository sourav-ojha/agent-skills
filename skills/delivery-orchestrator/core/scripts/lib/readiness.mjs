// Readiness checks C1-C10 (+ advisory A1), level computation and fix items. See docs/factory/specs/phase-0-foundations.md (P0.1).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseConfig, CONFIG_PATH } from './config.mjs';
import { CI_PATHS } from './queue.mjs';
import { survivorPids } from './verify.mjs';
import { c11, c12Attempt, c12NotApplicable, c13, c14Attempt, PG_EXTENSIONS_ALLOWED } from './infrachecks.mjs';
import { allowEnv, runCmd, runCapture, startApp, stopApp, portOf, hostOf, portInUse, waitReady, registerCleanup } from './proc.mjs';

export const CHECKS = [
  { id: 'C1', level: 1, runsCommands: false },
  { id: 'C2', level: 1, runsCommands: false },
  { id: 'C3', level: 2, runsCommands: true },
  { id: 'C4', level: 2, runsCommands: false },
  { id: 'C5', level: 3, runsCommands: false },
  { id: 'C6', level: 4, runsCommands: true },
  { id: 'C7', level: 4, runsCommands: true },
  { id: 'C8', level: 4, runsCommands: true },
  { id: 'C9', level: 4, runsCommands: true },
  { id: 'C10', level: 4, runsCommands: true },
  { id: 'A1', level: 0, runsCommands: false }, // advisory: never part of the level
];

// Phase 1c checks. Kept apart from CHECKS so a config without app.services has exactly the checks and results it always had; they are
// level 4 checks only when app.services is configured (runChecks emits their results only then, or when asked for by id).
export const INFRA_CHECKS = [
  { id: 'C11', level: 4, runsCommands: false },
  { id: 'C12', level: 4, runsCommands: true },
  { id: 'C13', level: 4, runsCommands: false },
  { id: 'C14', level: 4, runsCommands: true },
];
export const ALL_CHECKS = [...CHECKS, ...INFRA_CHECKS];
const INFRA_IDS = new Set(INFRA_CHECKS.map((c) => c.id));

export const SECRET_PATTERNS = [/^\.env$/, /^\.env\..+$/, /\.pem$/, /\.key$/, /^id_rsa/, /^id_ed25519/, /\.p12$/];

// Highest L such that every check at levels 1..L passed. Missing, skip, fail and unstable all count as not passing, with two
// exceptions at level 4: C9 may be skip or missing (the project has no app.cli), and with { cliOnly: true } (app.cli set, app.start
// not) C6, C7 and C8 may be skip when C9 passed (there is no app to start). C10 (app.ui) may be skip or missing the same way as C9.
// C11-C14 are not applicable (skip or missing) without { services }; with it (app.services configured) each must be a pass, a missing
// row is not one (only a C12 skip, a services set with no postgres, is accepted), and with { processes } C6-C8 may be skip.
export function computeLevel(results, { cliOnly = false, services = false, processes = false } = {}) {
  const status = new Map(results.map((r) => [r.id, r.status]));
  const c9 = status.get('C9');
  const ok = (id) => {
    const s = status.get(id);
    if (s === 'pass') return true;
    if (INFRA_IDS.has(id)) return services ? (id === 'C12' && s === 'skip') : s === 'skip' || s === undefined; // C11-C14: required with app.services, else not applicable
    if (id === 'C9' || id === 'C10') return s === 'skip' || s === undefined;
    // app.services with app.processes: C14 stands in for C6 (the app starts and is ready); C7 (logs) and C8 (seed) are waived in processes mode.
    if (services && processes && s === 'skip' && ['C6', 'C7', 'C8'].includes(id)) return true;
    return cliOnly && s === 'skip' && c9 === 'pass' && ['C6', 'C7', 'C8'].includes(id);
  };
  let level = 0;
  for (let l = 1; l <= 4; l++) {
    if (ALL_CHECKS.filter((c) => c.level === l).every((c) => ok(c.id))) level = l; else break;
  }
  return level;
}

const HELP = {
  C1: { change: `${CONFIG_PATH}`, help: `Create or fix ${CONFIG_PATH}, commit it and merge it to the base branch so the reviewed copy is the one in force.` },
  C2: { change: 'Node.js version and `gh auth login`', help: 'Install Node 20 or newer and log in with `gh auth login` as the account set in github.account.' },
  C3: { change: 'tests.setup / tests.all / tests.timeout_s', help: 'Make the setup and test commands succeed from a clean checkout of the base branch within the timeout, using only the environment from env_example.' },
  C4: { change: 'git-tracked files, .gitignore, app.logs_dir, app.env_example', help: 'Remove tracked secret files (keep only the env example file), add them to .gitignore, and make sure app.logs_dir is git-ignored.' },
  C5: { change: 'a CI workflow file and checks.required (or branch protection)', help: 'Commit a CI configuration on the base branch and list the required checks in checks.required or in branch protection.' },
  C6: { change: 'app.setup / app.start / app.stop / app.ready', help: 'Make the app start from a clean checkout with env_example only, become ready within app.ready.timeout_s, and leave nothing listening on its port after stop.' },
  C7: { change: 'app.logs_dir', help: 'Make the running app write log files under app.logs_dir.' },
  C8: { change: 'app.seed / app.env_example', help: 'Make app.seed exit 0 from a clean checkout, or declare no seed and let the app start with env_example alone.' },
  C9: { change: 'app.cli / app.setup', help: 'Make app.setup succeed from a clean checkout and app.cli.command start, run in an empty folder with no arguments and exit (any exit code) within app.cli.timeout_s, leaving no process behind.' },
  C10: { change: 'app.ui / app.base_url', help: 'Make the app serve app.ui.entry as an HTML page (a 2xx with content-type text/html, after at most 3 redirects within the same origin) at app.base_url once it is ready.' },
  C11: { change: 'app.services / Docker', help: 'Start Docker (Docker Desktop or the docker service) and run `deliver prepare` so every image in app.services is pulled by its pinned digest, then run readiness again.' },
  C12: { change: 'app.migrate / app.services.postgres.extensions', help: `Make app.migrate succeed twice in a row against an empty database as the owner role (use IF NOT EXISTS and idempotent statements). Superuser-only actions are blocked: if a migration runs CREATE EXTENSION, list the extension in app.services.postgres.extensions (allowed: ${PG_EXTENSIONS_ALLOWED.join(', ')}) instead of creating it in the migration.` },
  C13: { change: 'app.processes[].start / app.start', help: 'Remove the literal port number (a port flag value, PORT=..., or a host:port address) from the start argument list: let the app read the PORT environment variable or write {port} where a port is needed, because ports are allocated per run.' },
  C14: { change: 'app.processes env / app.env_example', help: 'Make every process become ready with only the values in app.env_example and the service URLs: no credentials in its environment or home, so point storage, mail and error reporting at in-memory or filesystem stubs through env. Outbound network is not tested here; the verification sandbox enforces it.' },
  A1: { change: 'GitHub branch protection or rulesets for the base branch', help: 'Advisory: enable branch protection or a ruleset on the base branch that lists required status checks. Not available on every plan.' },
};
// Is a check listed as something to fix? Every check below the pass bar is, except a skipped or missing C10: an app without a UI has
// nothing to fix there.
export function needsFix(check, status) {
  const s = status.get(check.id)?.status;
  if ((check.id === 'C10' || INFRA_IDS.has(check.id)) && (s === 'skip' || s === undefined)) return false;
  return check.level > 0 && s !== 'pass';
}
export function fixItem(id, result) {
  const h = HELP[id] || { change: 'unknown', help: 'No help text for this check.' };
  return { id, what: result?.reason ?? '', change: h.change, help: h.help };
}

// ---- git / gh helpers -------------------------------------------------------------------------------------------------
const exec = (bin, args, cwd, env) => {
  const r = spawnSync(bin, args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env: env ?? process.env });
  return { code: r.status ?? 1, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
};

// A detached worktree of `sha` in a private temp dir. remove() is idempotent; callers must call it in finally.
export function gitWorktree(root, sha) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-wt-'));
  const dir = path.join(tmp, 'wt');
  const r = exec('git', ['worktree', 'add', '--detach', dir, sha], root);
  if (r.code !== 0) { fs.rmSync(tmp, { recursive: true, force: true }); throw new Error(`git worktree add failed: ${r.err}`); }
  // Registered with proc's cleanup set so SIGINT/SIGTERM/exit remove the worktree too (the callback is synchronous).
  let unregister = () => {};
  const remove = () => {
    unregister();
    exec('git', ['worktree', 'remove', '--force', dir], root);
    exec('git', ['worktree', 'prune'], root);
    fs.rmSync(tmp, { recursive: true, force: true });
  };
  unregister = registerCleanup(remove);
  return { dir, remove };
}

export function makeCtx({ root, config, base, git, gh, repo, worktree, accountError, docker, allocatePort, svcOpts } = {}) {
  const g = git ?? ((...a) => exec('git', a, root));
  let ghEnv;
  const h = gh ?? ((...a) => {
    if (ghEnv === undefined) {
      const acct = config?.github?.account;
      const t = acct ? exec('gh', ['auth', 'token', '--user', acct], root) : { code: 1 };
      ghEnv = t.code === 0 && t.out ? { ...process.env, GH_TOKEN: t.out } : process.env;
    }
    return exec('gh', a, root, ghEnv);
  });
  return { root, config, base: base ?? config?.base, git: g, gh: h, repo, worktree: worktree ?? ((sha) => gitWorktree(root, sha)), accountError, docker, allocatePort, svcOpts };
}

const res = (status, reason = '') => ({ status, reason });
const fileText = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };
const baseRef = (ctx) => `refs/remotes/origin/${ctx.base}`; // fully qualified: a local ref named origin/<base> cannot shadow it
const baseSha = (ctx) => { const r = ctx.git('rev-parse', '--verify', `${baseRef(ctx)}^{commit}`); return r.code === 0 ? r.out : null; };
const repoName = (ctx) => {
  if (ctx.repo) return ctx.repo;
  const r = ctx.gh('repo', 'view', '--json', 'nameWithOwner');
  if (r.code !== 0) return null;
  try { return JSON.parse(r.out).nameWithOwner; } catch { return r.out || null; }
};

// ---- non-command checks -----------------------------------------------------------------------------------------------
function c1(ctx) {
  const raw = fileText(path.join(ctx.root, CONFIG_PATH));
  if (raw === null) return res('fail', `${CONFIG_PATH} is missing`);
  let json;
  try { json = JSON.parse(raw); } catch (e) { return res('fail', `${CONFIG_PATH} is not valid JSON: ${e.message}`); }
  const { errors } = parseConfig(json);
  if (errors.length) return res('fail', `${CONFIG_PATH}: ${errors.join('; ')}`);
  const onBase = ctx.git('show', `${baseRef(ctx)}:${CONFIG_PATH}`);
  if (onBase.code !== 0) return res('fail', `${CONFIG_PATH} is not on ${baseRef(ctx)}`);
  let theirs;
  try { theirs = JSON.parse(onBase.out); } catch { return res('fail', `${CONFIG_PATH} on ${baseRef(ctx)} is not valid JSON`); }
  if (JSON.stringify(theirs) !== JSON.stringify(json)) return res('fail', `${CONFIG_PATH} differs from the copy on ${baseRef(ctx)}`);
  return res('pass', 'config valid and equal to the base branch copy');
}

function c2(ctx) {
  if (ctx.accountError) return res('fail', ctx.accountError);
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 20) return res('fail', `Node ${process.versions.node}: need 20 or newer`);
  const r = ctx.gh('api', 'user', '--jq', '.login');
  if (r.code !== 0) return res('fail', 'gh is not logged in');
  const want = ctx.config?.github?.account;
  if (want && r.out.toLowerCase() !== want.toLowerCase()) return res('fail', `gh is logged in as a different account than github.account (${want})`);
  return res('pass', 'node and gh ok');
}

// Evaluated on the base tip (same sha as the other checks), never on the working checkout.
async function c4(ctx) {
  const sha = baseSha(ctx);
  if (!sha) return res('fail', `cannot resolve ${baseRef(ctx)}`);
  const ls = ctx.git('ls-tree', '-r', '--name-only', sha);
  if (ls.code !== 0) return res('fail', `cannot list files on ${baseRef(ctx)}`);
  const example = ctx.config?.app?.env_example ? path.posix.normalize(ctx.config.app.env_example) : null;
  const bad = ls.out.split('\n').filter(Boolean).filter((f) => f !== example && SECRET_PATTERNS.some((re) => re.test(path.posix.basename(f))));
  if (bad.length) return res('fail', `secret-like files tracked on ${baseRef(ctx)}: ${bad.slice(0, 10).join(', ')}`);
  const logs = ctx.config?.app?.logs_dir;
  if (logs) {
    const probe = path.posix.join(logs.replace(/\\/g, '/'), '.readiness-probe');
    const wt = await ctx.worktree(sha); // the base's own .gitignore applies there
    try {
      if (exec('git', ['check-ignore', '-q', '--', probe], wt.dir).code !== 0) return res('fail', `logs_dir ${logs} is not git-ignored on ${baseRef(ctx)}`);
    } finally { wt.remove(); }
  }
  return res('pass', `no tracked secrets on ${baseRef(ctx)}`);
}

// Required status check names from branch protection / rulesets JSON (either shape).
function requiredFrom(protection, rules) {
  const names = [];
  const rs = protection?.required_status_checks;
  if (rs) { for (const c of rs.contexts || []) names.push(c); for (const c of rs.checks || []) names.push(c.context); }
  if (Array.isArray(rules)) for (const r of rules) if (r?.type === 'required_status_checks') for (const c of r.parameters?.required_status_checks || []) names.push(c.context);
  return names.filter(Boolean);
}
const notFound = (r) => r.code !== 0 && /HTTP 404|Not Found/i.test(`${r.err} ${r.out}`);
const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };

function protection(ctx) {
  const repo = repoName(ctx);
  if (!repo) return { state: 'unknown', reason: 'could not determine the repository', names: [] };
  const a = ctx.gh('api', `repos/${repo}/branches/${ctx.base}/protection`);
  const b = ctx.gh('api', `repos/${repo}/rules/branches/${ctx.base}`);
  if (notFound(a) && notFound(b)) return { state: 'none', reason: `no branch protection or rulesets on ${ctx.base}`, names: [] };
  const okA = a.code === 0, okB = b.code === 0;
  if (!okA && !okB) return { state: 'unknown', reason: 'could not read branch protection (plan or token)', names: [] };
  const pa = okA ? parse(a.out) : null, pb = okB ? parse(b.out) : null;
  // complete: both endpoints answered (2xx with JSON, or 404). False when one failed (plan/token) and the names are only part of the
  // protection. Additive: existing callers read only state and names.
  const complete = (okA ? pa !== null : notFound(a)) && (okB ? pb !== null : notFound(b));
  return { state: 'found', names: requiredFrom(pa, pb), complete };
}

// Required status checks on `base` from branch protection and rulesets: { state: 'found'|'none'|'unknown', names, reason?, complete? }.
// For the factory driver's start check (branch protection must require factory/verified).
export const requiredStatusChecks = ({ gh, repo, base }) => protection({ gh, repo, base });

function c5(ctx) {
  const ls = ctx.git('ls-tree', '-r', '--name-only', baseRef(ctx));
  if (ls.code !== 0) return res('fail', `cannot list files on ${baseRef(ctx)}`);
  const isCodeowners = (f) => /(^|\/)CODEOWNERS$/i.test(f); // CODEOWNERS is in CI_PATHS but is not a CI configuration
  const files = ls.out.split('\n').filter((f) => !isCodeowners(f) && CI_PATHS.some((re) => re.test(f)));
  if (!files.length) return res('fail', `no CI configuration on ${baseRef(ctx)} (CODEOWNERS does not count)`);
  if (ctx.config?.checks?.required?.length) return res('pass', `CI config (${files[0]}) and checks.required set`);
  const p = protection(ctx);
  if (p.state === 'found' && p.names.length) return res('pass', `CI config and required checks in branch protection: ${p.names.join(', ')}`);
  return res('fail', 'CI config exists but no required checks: set checks.required or require checks in branch protection');
}

function a1(ctx) {
  const p = protection(ctx);
  if (p.state === 'none') return res('fail', p.reason);
  if (p.state === 'unknown') return res('unknown', p.reason);
  return p.names.length ? res('pass', `required checks: ${p.names.join(', ')}`) : res('fail', 'protection exists but lists no required checks');
}

// ---- command checks ---------------------------------------------------------------------------------------------------
const cmdFail = (what, r) => `${what} ${r.timedOut ? 'timed out' : `exited ${r.code}`}${r.tail ? `\n${r.tail}` : ''}`;
const envFor = (dir, config) => allowEnv(config?.app?.env_example ? fileText(path.join(dir, config.app.env_example)) : null);

async function c3Attempt(ctx, sha) {
  const t = ctx.config.tests;
  const wt = await ctx.worktree(sha);
  try {
    const env = envFor(wt.dir, ctx.config);
    const t0 = Date.now();
    if (t.setup) { const r = await runCmd(t.setup, { cwd: wt.dir, env, timeoutS: t.timeout_s }); if (r.code !== 0 || r.timedOut) return res('fail', cmdFail('tests.setup', r)); }
    const r = await runCmd(t.all, { cwd: wt.dir, env, timeoutS: t.timeout_s });
    if (r.code !== 0 || r.timedOut) return res('fail', cmdFail('tests.all', r));
    return res('pass', `tests passed in ${Math.round((Date.now() - t0) / 1000)}s`);
  } finally { wt.remove(); }
}

const snapshot = (dir) => {
  const m = new Map();
  const walk = (d) => { let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of es) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else try { m.set(p, fs.statSync(p).size); } catch { /* gone */ } } };
  walk(dir);
  return m;
};

// C10 (U27): GET base_url + entry, up to 3 redirects that stay on the same origin, then a 2xx with content-type text/html. Reasons are one line.
const UI_REDIRECTS = 3;
const UI_PAGE_TIMEOUT_MS = 10000;
async function uiPageLoads(app) {
  if (!app.base_url) return res('fail', 'app.ui is set but app.base_url is not: there is no address to load the entry page from');
  let url;
  try { url = new URL(app.ui.entry, app.base_url); } catch { return res('fail', 'app.base_url and app.ui.entry do not form a URL'); }
  const origin = url.origin;
  try {
    for (let hops = 0; ; hops++) {
      const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(UI_PAGE_TIMEOUT_MS) });
      if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
        await r.body?.cancel().catch(() => {});
        if (hops >= UI_REDIRECTS) return res('fail', `${app.ui.entry} redirects more than ${UI_REDIRECTS} times`);
        let next;
        try { next = new URL(r.headers.get('location'), url); } catch { return res('fail', `${app.ui.entry} redirects to an unusable address`); }
        if (next.origin !== origin) return res('fail', `${app.ui.entry} redirects to another origin (${next.origin})`);
        url = next;
        continue;
      }
      await r.body?.cancel().catch(() => {});
      if (r.status < 200 || r.status >= 300) return res('fail', `${app.ui.entry} answered ${r.status}, not 2xx`);
      const type = r.headers.get('content-type') || '';
      if (!/^text\/html\b/i.test(type)) return res('fail', `${app.ui.entry} answered content-type ${type ? JSON.stringify(type.slice(0, 60)) : '(none)'}, not text/html`);
      return res('pass', `${app.ui.entry} loaded as HTML${hops ? ` after ${hops} redirect${hops > 1 ? 's' : ''}` : ''}`);
    }
  } catch (e) {
    return res('fail', e?.name === 'TimeoutError' || e?.name === 'AbortError' ? `${app.ui.entry} did not answer within ${UI_PAGE_TIMEOUT_MS / 1000}s (timed out)` : `${app.ui.entry} could not be loaded: ${String(e?.cause?.code || e?.message || e).slice(0, 100)}`);
  }
}

// One attempt at C6/C7/C8 (and C10) in a fresh worktree. `final` marks failures a retry cannot be trusted to change (port conflicts, leaks).
async function appAttempt(ctx, sha) {
  const { app } = ctx.config;
  const out = {};
  const port = app.ready?.url ? portOf(app.ready.url) : app.base_url ? portOf(app.base_url) : null;
  const host = app.ready?.url ? hostOf(app.ready.url) : app.base_url ? hostOf(app.base_url) : 'localhost';
  if (port !== null && await portInUse(port, host)) {
    const r = { ...res('fail', `port in use: ${port} is already listening before start`), final: true };
    return { C6: r, C7: app.logs_dir ? { ...r, reason: 'not run: port in use' } : res('skip', 'app.logs_dir is not configured'), C8: app.seed ? { ...r, reason: 'not run: port in use' } : r };
  }
  const wt = await ctx.worktree(sha);
  let running = null, env;
  try {
    env = envFor(wt.dir, ctx.config);
    if (app.setup) {
      const r = await runCmd(app.setup, { cwd: wt.dir, env, timeoutS: 900 });
      if (r.code !== 0 || r.timedOut) { const f = res('fail', cmdFail('app.setup', r)); return { C6: f, C7: { ...f, reason: 'not run: app.setup failed' }, C8: { ...f, reason: 'not run: app.setup failed' } }; }
    }
    if (app.seed) {
      const r = await runCmd(app.seed, { cwd: wt.dir, env, timeoutS: 600 });
      out.C8 = r.code === 0 && !r.timedOut ? res('pass', 'app.seed exited 0') : res('fail', cmdFail('app.seed', r));
    }
    const logsDir = app.logs_dir ? path.join(wt.dir, app.logs_dir) : null;
    const before = logsDir ? snapshot(logsDir) : null;
    running = startApp(app.start, { cwd: wt.dir, env });
    const ready = await waitReady(app.ready, running);
    let grew = false;
    const c10 = app.ui && ready ? await uiPageLoads(app) : null; // while the app is up: inside the C6 start
    if (logsDir) for (const [f, n] of snapshot(logsDir)) if (!before.has(f) || n > before.get(f)) grew = true;
    const tail = running.output().split('\n').slice(-40).join('\n');
    await stopApp(running, { stopArgv: app.stop, cwd: wt.dir, env });
    running = null;
    if (!ready) out.C6 = res('fail', `app did not become ready within ${app.ready.timeout_s}s${tail ? `\n${tail}` : ''}`);
    else if (port !== null && await portInUse(port, host)) out.C6 = { ...res('fail', `a process is still listening on port ${port} after stop`), final: true };
    else out.C6 = res('pass', 'app became ready and stopped cleanly');
    out.C10 = !app.ui ? res('skip', 'app.ui is not configured') : !ready ? res('skip', 'the app did not become ready') : c10;
    out.C7 = res('skip', 'app.logs_dir is not configured');
    if (logsDir) out.C7 = grew ? res('pass', `log files written under ${app.logs_dir}`) : res('fail', `no file under ${app.logs_dir} was created or grew while the app ran`);
    if (!out.C8) out.C8 = out.C6.status === 'pass' ? res('pass', 'no seed declared; app ready with env_example alone') : res('fail', 'no seed declared and the app did not start with env_example alone');
    return out;
  } finally {
    if (running) await stopApp(running, { stopArgv: app.stop, cwd: wt.dir, env }).catch(() => {});
    wt.remove();
  }
}

// C9: app.setup, then app.cli.command with no arguments in an empty case folder, in a worktree of the base tip. Unsandboxed like
// C6-C8 (the base tip is the reviewed code); the process gets the allowlisted environment, HOME and TMPDIR in a private temp, no stdin.
// Any exit code passes: it proves the command starts and ends, not that it is right. A timeout, a spawn failure or a survivor fails.
// True when a process still mentions a marker after a short poll (a slow-dying member of the command's process group may need a
// moment to disappear: the final state decides). Whatever is still there after the poll and is safe to signal (it carries the
// run's TMPDIR/HOME) is killed, so a failing check leaves little behind. Fails closed when ps or lsof fails.
async function survivors(markers, sandbox, { polls = 5, waitMs = 200 } = {}) {
  let r;
  for (let i = 0; i < polls; i++) {
    r = survivorPids(markers, { sandbox: [sandbox] });
    if (r.ok && !r.pids.size) return false;
    await new Promise((ok) => setTimeout(ok, waitMs));
  }
  r = survivorPids(markers, { sandbox: [sandbox] });
  if (r.ok && !r.pids.size) return false;
  for (const pid of r.killable) { try { process.kill(Number(pid), 'SIGKILL'); } catch { /* gone */ } }
  return true;
}

export const c9Survivors = survivors;
async function c9Attempt(ctx, sha) {
  const { cli, setup } = ctx.config.app;
  const wt = await ctx.worktree(sha);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-c9-'));
  try {
    const env = envFor(wt.dir, ctx.config);
    if (setup) { const r = await runCmd(setup, { cwd: wt.dir, env, timeoutS: 900 }); if (r.code !== 0 || r.timedOut) return res('fail', cmdFail('app.setup', r)); }
    const caseDir = path.join(tmp, 'case'), home = path.join(tmp, 'home');
    fs.mkdirSync(caseDir); fs.mkdirSync(home);
    const argv = cli.command.map((el) => (el.startsWith('./') ? path.join(wt.dir, el.slice(2)) : el));
    const r = await runCapture(argv, { cwd: caseDir, env: { ...env, CI: '1', NO_COLOR: '1', HOME: home, TMPDIR: tmp }, timeoutS: cli.timeout_s, stdin: '' });
    if (r.overflow) return res('fail', 'app.cli.command printed more than 1 MiB with no arguments and was killed');
    if (r.timedOut) return res('fail', `app.cli.command did not exit within ${cli.timeout_s}s`);
    if (r.code === null && r.signal === null) return res('fail', 'app.cli.command could not be started (is the program installed and on PATH?)');
    const left = await survivors([tmp, wt.dir], tmp);
    if (left) return res('fail', 'a process started by app.cli.command was still running after it exited (killable ones were killed)');
    return res('pass', `app.cli.command exited ${r.code ?? r.signal}`);
  } finally { wt.remove(); fs.rmSync(tmp, { recursive: true, force: true }); }
}

// Fail then pass is unstable; fail twice is fail. `final` failures are not retried.
function merge(first, second) {
  if (first.status !== 'fail' || first.final) return first;
  if (!second) return first;
  if (second.status === 'pass') return res('unstable', `failed once then passed: ${first.reason}`);
  return second;
}

export async function runChecks(ctx, { only } = {}) {
  const want = (id) => !only || only.includes(id);
  const results = [];
  const timed = async (id, fn) => { const t0 = Date.now(); let r; try { r = await fn(); } catch (e) { r = res('fail', `check crashed: ${e.message}`); } const { final, ...rest } = r; results.push({ id, ...rest, ms: Date.now() - t0 }); };
  const sync = { C1: c1, C2: c2, C4: c4, C5: c5, A1: a1 };
  for (const id of ['C1', 'C2']) if (want(id)) await timed(id, () => sync[id](ctx));
  const sha = ['C3', 'C6', 'C7', 'C8', 'C9', 'C10', 'C12', 'C14'].some(want) ? baseSha(ctx) : null;
  const noBase = () => res('fail', `cannot resolve ${baseRef(ctx)}`);
  if (want('C3')) {
    await timed('C3', async () => {
      if (!ctx.config?.tests?.all) return res('skip', 'tests.all is not configured');
      if (!sha) return noBase();
      const first = await c3Attempt(ctx, sha);
      return first.status === 'fail' ? merge(first, await c3Attempt(ctx, sha)) : first;
    });
  }
  for (const id of ['C4', 'C5']) if (want(id)) await timed(id, () => sync[id](ctx));
  if (['C6', 'C7', 'C8', 'C10'].some(want)) {
    const app = ctx.config?.app || {};
    const t0 = Date.now();
    let r = {};
    if (app.start && app.ready) {
      if (!sha) r = { C6: noBase(), C7: noBase(), C8: noBase(), C10: noBase() };
      else {
        try {
          const a = await appAttempt(ctx, sha);
          const bad = Object.values(a).some((x) => x.status === 'fail' && !x.final);
          const b = bad ? await appAttempt(ctx, sha) : null;
          for (const id of ['C6', 'C7', 'C8']) r[id] = merge(a[id], b?.[id]);
          r.C10 = merge(a.C10 ?? res('skip', 'the app did not start'), b?.C10);
        } catch (e) { r = Object.fromEntries(['C6', 'C7', 'C8', 'C10'].map((id) => [id, res('fail', `check crashed: ${e.message}`)])); }
      }
    } else {
      r.C6 = res('skip', 'app.start and app.ready are not both configured');
      r.C7 = res('skip', 'app.start and app.ready are not both configured');
      r.C10 = res('skip', 'app.start and app.ready are not both configured');
    }
    if (!r.C7) r.C7 = res('skip', 'app.logs_dir is not configured');
    if (!r.C8) r.C8 = res('skip', 'no seed declared and no app to start');
    if (!r.C10) r.C10 = res('skip', 'app.ui is not configured');
    const ms = Date.now() - t0;
    for (const id of ['C6', 'C7', 'C8', 'C10']) if (want(id)) { const { final, ...rest } = r[id]; results.push({ id, ...rest, ms }); }
  }
  if (want('C9')) {
    await timed('C9', async () => {
      if (!ctx.config?.app?.cli) return res('skip', 'app.cli is not configured');
      if (!sha) return noBase();
      const first = await c9Attempt(ctx, sha);
      return first.status === 'fail' ? merge(first, await c9Attempt(ctx, sha)) : first;
    });
  }
  // Phase 1c: not applicable (skip, level unchanged) without app.services; then they are omitted from a full run and reported as skip when asked for.
  const infraIds = INFRA_CHECKS.map((c) => c.id).filter(want);
  if (infraIds.length) {
    if (!ctx.config?.app?.services) {
      if (only) for (const id of infraIds) results.push({ id, ...res('skip', 'app.services is not configured'), ms: 0 });
    } else {
      let dockerOk = true;
      const retried = (fn) => async () => { if (!sha) return noBase(); const first = await fn(ctx, sha); return first.status === 'fail' && !first.final ? merge(first, await fn(ctx, sha)) : first; };
      for (const id of infraIds) {
        if (id === 'C11') { await timed('C11', async () => { const r = await c11(ctx); dockerOk = r.status === 'pass'; return r; }); continue; }
        if (id === 'C13') { await timed('C13', async () => c13(ctx)); continue; }
        if (id === 'C12') { const na = c12NotApplicable(ctx); if (na) { await timed('C12', async () => na); continue; } }
        await timed(id, async () => (!dockerOk ? res('fail', 'not run: C11 failed (Docker or the pinned images are not available)') : retried(id === 'C12' ? c12Attempt : c14Attempt)()));
      }
    }
  }
  if (want('A1')) await timed('A1', () => a1(ctx));
  return results;
}

// ---- static readiness for a draft config (adopt) ------------------------------------------------------------------------
// Draft variant of C1: only the parser's verdict on the draft; there is no file on origin/<base> to compare with yet.
export function c1Draft(raw) {
  if (raw === undefined || raw === null || typeof raw !== 'object' || Array.isArray(raw)) return res('fail', 'the draft is not a JSON object');
  const { errors } = parseConfig(raw);
  return errors.length ? res('fail', `draft config: ${errors.join('; ')}`) : res('pass', 'draft config is valid');
}

const composeKinds = (inv) => {
  const kinds = new Set();
  for (const s of inv?.compose?.services || []) {
    const repo = String(s.image || '').split('@')[0].replace(/:[^/]*$/, '').split('/').pop();
    for (const k of [repo, String(s.name || '')]) if (k === 'postgres' || k === 'redis') kinds.add(k);
  }
  return [...kinds];
};

// Runs only the checks that read no repo command: C1 (draft), C2, C4, C5. Everything that runs commands is listed as pending.
// o.draft: the raw draft object (defaults to ctx.draft). Writes nothing; C4's logs_dir ignore probe needs a worktree, so it is left to the dynamic run.
export async function staticReadiness(ctx, o = {}) {
  const raw = o.draft ?? ctx.draft;
  const parsed = raw && typeof raw === 'object' && !Array.isArray(raw) ? parseConfig(raw) : { errors: ['not an object'], config: null };
  const config = parsed.errors.length ? parseConfig(undefined).config : parsed.config;
  const sctx = { ...ctx, config, worktree: () => { throw new Error('static readiness runs no repository commands'); } };
  const results = [];
  const timed = async (id, fn, c = sctx) => { const t0 = Date.now(); let r; try { r = await fn(c); } catch (e) { r = res('fail', `check crashed: ${e.message}`); } results.push({ id, ...r, ms: Date.now() - t0 }); };
  await timed('C1', () => c1Draft(raw));
  await timed('C2', c2);
  const noProbe = { ...sctx, config: { ...config, app: { ...config.app, logs_dir: null } } };
  await timed('C4', async (c) => { const r = await c4(c); return config.app.logs_dir && r.status === 'pass' ? { ...r, reason: `${r.reason} (logs_dir ignore check left to the dynamic run)` } : r; }, noProbe);
  await timed('C5', c5);
  const blockers = [];
  if (!raw || typeof raw !== 'object' || !raw.readiness) blockers.push('the draft has no readiness block: add readiness {min_level, max_age_days} to opt the project in');
  if (o.inventory && !raw?.app?.services) {
    const kinds = composeKinds(o.inventory);
    if (kinds.length) blockers.push(`compose lists ${kinds.join(' and ')} but the draft has no app.services: the app cannot be verified against its services`);
  }
  return { results, level: 'unknown', dynamicPending: CHECKS.filter((c) => c.runsCommands).map((c) => c.id).concat(INFRA_CHECKS.filter((c) => c.runsCommands).map((c) => c.id)), blockers };
}
