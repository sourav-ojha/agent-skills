// Project policy for the delivery-orchestrator, read once at init from a committed file. Zero dependencies.
// Every key is validated; an unknown key is an error, so a typo can never silently weaken a rule.
import { FEATURE_ID } from './queue.mjs';
import { validUiPath } from './criteria.mjs';
import { placeholderRefs, isKnownRef, resolvePlaceholders } from './placeholders.mjs';

export const CONFIG_PATH = '.product/delivery.json';
export const DEFAULT_PROTECTED = ['main', 'master', 'prod', 'production', 'release/*', 'release-*'];

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const REF = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const strList = (v, at, errs, max = 100) => {
  if (!Array.isArray(v) || v.length > max || v.some((x) => typeof x !== 'string' || !x.trim() || x.length > 200 || /[\u0000-\u001f]/.test(x))) { errs.push(`${at}: expected a list of up to ${max} short strings`); return []; }
  return v.map((x) => x.trim());
};
const relPath = (v) => typeof v === 'string' && v && !v.startsWith('/') && !v.split('/').includes('..');
// Local-only app URL: http://localhost:<port> or http://127.0.0.1:<port>, optional path. Never https, never another host.
export const isLocalUrl = (u) => typeof u === 'string' && /^http:\/\/(?:localhost|127\.0\.0\.1):\d{1,5}(?:\/[^\s@]*)?$/.test(u);
const keys = (o, allowed, at, errs) => { for (const k of Object.keys(o)) if (!allowed.includes(k)) errs.push(`${at}: unknown key "${k}" (allowed: ${allowed.join(', ')})`); };

// The command verification runs for a CLI: a program on PATH or a path inside the checkout. Never an absolute path,
// never a ".." segment in any element (so "./x/../../y" cannot leave the folder either). Returns a reason, or null.
export function cliCommandProblem(command) {
  if (!Array.isArray(command) || !command.length) return 'an argument list such as ["node","./src/cli.ts"]';
  for (const el of command) {
    if (typeof el !== 'string' || !el) return 'every element must be a non-empty string';
    if (/[\u0000-\u001f]/.test(el)) return 'no element may contain a NUL, newline or other control character';
    if (el.startsWith('/') || /^[A-Za-z]:[\\/]/.test(el) || el.startsWith('\\')) return `"${el}" is an absolute path; use a program on PATH or a path starting with ./`;
    if (el.split(/[\\/]/).includes('..')) return `"${el}" has a ".." segment; the command must stay inside the repository`;
  }
  return null;
}

export function defaults() {
  return {
    version: 1,
    github: { account: null, host: 'github.com' },
    base: null,
    branch_prefix: 'feat/',
    features_dir: '.product/features',
    protected_branches: [...DEFAULT_PROTECTED],
    merge: { mode: 'pr-only', allow_tier3: false },
    autonomy: { level: 'L0', explicit: false },
    budgets: { feature: { tokens: 3000000, turns: 400, verify_tokens: 2000000 } },
    checks: { required: [], ignored: [], allow_without_ci: false },
    local_checks: [],
    hold_paths: [],
    limits: { max_fix_rounds: 2, max_failures: 2, ci_budget_s: 1800 },
    implementer_notes: '',
    app: { setup: null, start: null, stop: null, base_url: null, ready: null, logs_dir: null, seed: null, env_example: null, cli: null, ui: null, services: null, migrate: null, processes: null },
    tests: { setup: null, all: null, timeout_s: 900 },
    readiness: null, // null = not opted in
    review: { required: false, max_rounds: 2 },
    verification: { required: false, scenario_approval: 'auto', session_timeout_s: { builder: 1800, author: 900, evaluator: 900 }, max_turns: { builder: 200, author: 40, evaluator: 60 }, model: { builder: null, author: null, evaluator: null }, test_globs: [] },
  };
}


// ---- Phase 1c: services, migrate/seed phases and processes ----
export const DIGEST_IMAGE = /^[a-z0-9][a-z0-9._/-]{0,199}@sha256:[0-9a-f]{64}$/;
// app.services.*.version: digits and dots only, at most 20 characters ("17", "7.2"). The runtime version check (services.mjs
// versionMatches) uses this same pattern, so a version the parser accepts is always one the check can match.
export const SERVICE_VERSION = /^(?=.{1,20}$)\d+(?:\.\d+)*$/;
const SERVICE_KEYS = { postgres: ['image', 'version', 'extensions'], redis: ['image', 'version'] };
const PROC_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

// Check every placeholder in one string. scope: { port, processes: Set|null, postgres, redis } says what may be referenced here.
function checkRefs(str, at, errs, scope) {
  for (const ref of placeholderRefs(str)) {
    if (!isKnownRef(ref)) { errs.push(`${at}: unknown placeholder {${ref}} (allowed: {port} inside a process, {process.NAME.url}, {postgres.owner_url}, {postgres.app_url}, {redis.url}; write {{ and }} for literal braces)`); continue; }
    if (ref === 'port') { if (!scope.port) errs.push(`${at}: {port} is only valid inside a process`); continue; }
    if (ref === 'postgres.owner_url' && scope.noOwner) { errs.push(`${at}: {postgres.owner_url} is only for app.migrate and app.seed; a runtime process gets {postgres.app_url}`); continue; }
    const [head, a] = ref.split('.');
    if (head === 'process') { if (!scope.processes || !scope.processes.has(a)) errs.push(`${at}: {${ref}} names no process available here`); }
    else if (!scope[head]) errs.push(`${at}: {${ref}} needs app.services.${head}`);
  }
}

function envMap(v, at, errs, scope) {
  if (!isObj(v) || Object.keys(v).length > 50) { errs.push(`${at}: expected an object of up to 50 NAME: "value" strings`); return null; }
  const out = {};
  for (const [k, x] of Object.entries(v)) {
    if (!ENV_NAME.test(k)) { errs.push(`${at}: "${k}" is not a valid environment variable name`); continue; }
    if (typeof x !== 'string' || x.length > 1000 || /[\u0000-\u001f]/.test(x)) { errs.push(`${at}.${k}: expected a short string`); continue; }
    checkRefs(x, `${at}.${k}`, errs, scope);
    out[k] = x;
  }
  return out;
}

// app.migrate, and app.seed in its object form: { argv, env? }. Both run before any process starts, so only service URLs are valid.
function phaseCmd(v, at, errs, scope) {
  if (!isObj(v)) { errs.push(`${at}: expected an object such as {"argv":["npm","run","migrate"],"env":{}}`); return null; }
  keys(v, ['argv', 'env'], at, errs);
  const argv = strList(v.argv, `${at}.argv`, errs, 30);
  if (!argv.length) { errs.push(`${at}.argv: an argument list such as ["npm","run","migrate"]`); return null; }
  argv.forEach((a, i) => checkRefs(a, `${at}.argv[${i}]`, errs, scope));
  const out = { argv };
  if (v.env !== undefined) { const env = envMap(v.env, `${at}.env`, errs, scope); if (env) out.env = env; }
  return out;
}

function parseServices(v, errs) {
  if (!isObj(v)) { errs.push('app.services: expected an object such as {"postgres":{"image":"postgres@sha256:...","version":"17"}}'); return null; }
  keys(v, Object.keys(SERVICE_KEYS), 'app.services', errs);
  const out = {};
  for (const name of Object.keys(SERVICE_KEYS)) {
    if (v[name] === undefined) continue;
    const at = `app.services.${name}`;
    const s = v[name];
    if (!isObj(s)) { errs.push(`${at}: expected an object`); continue; }
    keys(s, SERVICE_KEYS[name], at, errs);
    const o = {};
    if (typeof s.image === 'string' && DIGEST_IMAGE.test(s.image)) o.image = s.image;
    else errs.push(`${at}.image: an image pinned by digest, name@sha256:<64 hex digits> (a tag such as postgres:17 can be re-pointed, so it is not accepted)`);
    if (typeof s.version === 'string' && SERVICE_VERSION.test(s.version)) o.version = s.version;
    else errs.push(`${at}.version: the server version as a string of digits and dots, such as "17" or "7.2" (no suffix such as -bookworm or beta1; the image digest is the pin)`);
    if (s.extensions !== undefined) {
      if (name !== 'postgres') errs.push(`${at}.extensions: only postgres has extensions`);
      else if (!Array.isArray(s.extensions) || s.extensions.length > 20 || s.extensions.some((x) => typeof x !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(x))) errs.push(`${at}.extensions: a list of up to 20 extension names`);
      else o.extensions = [...s.extensions];
    }
    out[name] = o;
  }
  return out;
}

function parseProcesses(v, services, errs) {
  if (!Array.isArray(v) || !v.length || v.length > 10) { errs.push('app.processes: a list of 1-10 process objects'); return null; }
  const names = new Set();
  v.forEach((p) => { if (isObj(p) && typeof p.name === 'string' && PROC_NAME.test(p.name)) names.add(p.name); });
  const seen = new Set();
  const out = [];
  v.forEach((p, i) => {
    const at = `app.processes[${i}]`;
    if (!isObj(p)) { errs.push(`${at}: expected an object`); return; }
    keys(p, ['name', 'start', 'ready', 'env', 'depends_on', 'connects', 'entry'], at, errs);
    const o = {};
    if (typeof p.name === 'string' && PROC_NAME.test(p.name)) {
      if (seen.has(p.name)) errs.push(`${at}.name: duplicate process name "${p.name}"`);
      if (p.name === 'postgres' || p.name === 'redis') errs.push(`${at}.name: "${p.name}" clashes with the ${p.name} service name`);
      seen.add(p.name); o.name = p.name;
    } else errs.push(`${at}.name: lower-case letters, digits, "-" or "_", starting with a letter, up to 32 characters`);
    const scope = { port: true, noOwner: true, processes: names, postgres: !!services?.postgres, redis: !!services?.redis };
    if (p.start === undefined) errs.push(`${at}.start: required, an argument list such as ["npm","start"]`);
    else { const l = strList(p.start, `${at}.start`, errs, 30); if (l.length) { l.forEach((a, j) => checkRefs(a, `${at}.start[${j}]`, errs, scope)); o.start = l; } else errs.push(`${at}.start: an argument list such as ["npm","start"]`); }
    if (p.ready === undefined) errs.push(`${at}.ready: required, an object with exactly one of "url" or "log_pattern"`);
    else if (!isObj(p.ready)) errs.push(`${at}.ready: expected an object`);
    else {
      const r = p.ready;
      keys(r, ['url', 'log_pattern', 'timeout_s'], `${at}.ready`, errs);
      const t = r.timeout_s === undefined ? 120 : r.timeout_s;
      const tOk = Number.isInteger(t) && t >= 1 && t <= 600;
      if (!tOk) errs.push(`${at}.ready.timeout_s: an integer 1-600`);
      if ((r.url === undefined) === (r.log_pattern === undefined)) errs.push(`${at}.ready: exactly one of "url" or "log_pattern"`);
      else if (r.url !== undefined) {
        let ok = false;
        if (typeof r.url === 'string') { try { ok = isLocalUrl(resolvePlaceholders(r.url, { port: 1 })); } catch { ok = false; } }
        if (ok && tOk) o.ready = { url: r.url, timeout_s: t };
        else if (!ok) errs.push(`${at}.ready.url: http://127.0.0.1:{port}/path (a local http URL; {port} is the process's own port)`);
      } else {
        let ok = typeof r.log_pattern === 'string' && r.log_pattern.length > 0 && r.log_pattern.length <= 200;
        if (ok) { try { new RegExp(r.log_pattern); } catch { ok = false; } }
        if (ok && tOk) o.ready = { log_pattern: r.log_pattern, timeout_s: t };
        else if (!ok) errs.push(`${at}.ready.log_pattern: a valid regular expression up to 200 characters`);
      }
    }
    if (p.env !== undefined) { const env = envMap(p.env, `${at}.env`, errs, scope); if (env) o.env = env; }
    if (p.depends_on !== undefined) {
      const l = strList(p.depends_on, `${at}.depends_on`, errs, 10);
      for (const d of l) if (!names.has(d)) errs.push(`${at}.depends_on: "${d}" is not a process name`);
      o.depends_on = l;
    }
    if (p.connects !== undefined) {
      const l = strList(p.connects, `${at}.connects`, errs, 10);
      for (const c of l) if (!names.has(c) && !(c === 'postgres' && services?.postgres) && !(c === 'redis' && services?.redis)) errs.push(`${at}.connects: "${c}" is neither a process name nor a configured service`);
      o.connects = l;
    }
    if (p.entry !== undefined) { if (typeof p.entry === 'boolean') o.entry = p.entry; else errs.push(`${at}.entry: true or false`); }
    out.push(o);
  });
  // depends_on must be acyclic (and not self-referencing)
  const deps = new Map(out.filter((p) => p.name).map((p) => [p.name, p.depends_on || []]));
  const state = new Map();
  const visit = (n, trail) => {
    if (state.get(n) === 2) return;
    if (state.get(n) === 1) { errs.push(`app.processes: depends_on forms a cycle (${[...trail.slice(trail.indexOf(n)), n].join(' -> ')})`); return; }
    state.set(n, 1);
    for (const d of deps.get(n) || []) if (deps.has(d)) visit(d, [...trail, n]);
    state.set(n, 2);
  };
  for (const n of deps.keys()) visit(n, []);
  // Entry: a single process is implicitly the entry; several need exactly one marked.
  const marked = out.filter((p) => p.entry === true).length;
  if (out.length === 1) { if (out[0].entry === false) errs.push('app.processes: a single process is the entry; it cannot be entry:false'); out[0].entry = true; }
  else if (marked !== 1) errs.push(`app.processes: exactly one process must have "entry": true (found ${marked})`);
  else out.forEach((p) => { p.entry = p.entry === true; });
  return out;
}

// Returns { config, errors }. `raw` is the parsed JSON (or undefined when there is no file).
export function parseConfig(raw) {
  const cfg = defaults();
  const errs = [];
  if (raw === undefined) return { config: cfg, errors: errs };
  if (!isObj(raw)) return { config: cfg, errors: ['config must be a JSON object'] };
  keys(raw, ['version', 'github', 'base', 'branch_prefix', 'features_dir', 'protected_branches', 'merge', 'autonomy', 'budgets', 'checks', 'local_checks', 'hold_paths', 'limits', 'implementer_notes', 'app', 'tests', 'readiness', 'verification', 'review'], 'config', errs);
  if (raw.version !== undefined && raw.version !== 1) errs.push('version: only 1 is supported');
  if (raw.github !== undefined) {
    if (!isObj(raw.github)) errs.push('github: expected an object');
    else {
      keys(raw.github, ['account', 'host'], 'github', errs);
      if (raw.github.account !== undefined && raw.github.account !== null) { if (typeof raw.github.account === 'string' && /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(raw.github.account)) cfg.github.account = raw.github.account; else errs.push('github.account: a GitHub login (letters, digits, hyphens)'); }
      if (raw.github.host !== undefined) { if (typeof raw.github.host === 'string' && /^[A-Za-z0-9.-]{1,100}$/.test(raw.github.host)) cfg.github.host = raw.github.host; else errs.push('github.host: a hostname such as github.com'); }
    }
  }
  if (raw.base !== undefined && raw.base !== null) { if (typeof raw.base === 'string' && REF.test(raw.base) && !raw.base.includes('..')) cfg.base = raw.base; else errs.push('base: a branch name'); }
  if (raw.branch_prefix !== undefined) { if (typeof raw.branch_prefix === 'string' && (raw.branch_prefix === '' || /^[a-z0-9][a-z0-9._-]*\/$/.test(raw.branch_prefix))) cfg.branch_prefix = raw.branch_prefix; else errs.push('branch_prefix: like "feat/" (lower-case, ends with a slash) or ""'); }
  if (raw.features_dir !== undefined) { if (typeof raw.features_dir === 'string' && raw.features_dir && !raw.features_dir.startsWith('/') && !raw.features_dir.split('/').includes('..')) cfg.features_dir = raw.features_dir; else errs.push('features_dir: a relative path inside the repository'); }
  if (raw.protected_branches !== undefined) cfg.protected_branches = strList(raw.protected_branches, 'protected_branches', errs, 50);
  if (raw.merge !== undefined) {
    if (!isObj(raw.merge)) errs.push('merge: expected an object');
    else {
      keys(raw.merge, ['mode', 'allow_tier3'], 'merge', errs);
      if (raw.merge.mode !== undefined) { if (['pr-only', 'squash'].includes(raw.merge.mode)) cfg.merge.mode = raw.merge.mode; else errs.push('merge.mode: "pr-only" or "squash"'); }
      if (raw.merge.allow_tier3 !== undefined) { if (typeof raw.merge.allow_tier3 === 'boolean') cfg.merge.allow_tier3 = raw.merge.allow_tier3; else errs.push('merge.allow_tier3: true or false'); }
    }
  }
  // autonomy.level and merge.mode are two spellings of one setting: L0 = pr-only, L1 = squash. Writing both and disagreeing is an error.
  const modeWritten = isObj(raw.merge) && raw.merge.mode !== undefined && ['pr-only', 'squash'].includes(raw.merge.mode);
  const MODE_LEVEL = { 'pr-only': 'L0', squash: 'L1' };
  if (modeWritten) cfg.autonomy.level = MODE_LEVEL[raw.merge.mode];
  if (raw.autonomy !== undefined) {
    if (!isObj(raw.autonomy)) errs.push('autonomy: expected an object');
    else {
      keys(raw.autonomy, ['level'], 'autonomy', errs);
      const lv = raw.autonomy.level;
      if (lv !== undefined) {
        if (lv === 'L0' || lv === 'L1') {
          if (modeWritten && MODE_LEVEL[raw.merge.mode] !== lv) errs.push(`autonomy.level and merge.mode disagree: ${lv} means merge.mode "${lv === 'L0' ? 'pr-only' : 'squash'}" but merge.mode is "${raw.merge.mode}"; write only one`);
          else { cfg.autonomy = { level: lv, explicit: true }; cfg.merge.mode = lv === 'L0' ? 'pr-only' : 'squash'; }
        } else if (lv === 'L2') errs.push('autonomy.level: "L2" is not available until Phase 6; use "L0" or "L1"');
        else if (lv === 'L3') errs.push('autonomy.level: "L3" is not available until Phase 8; use "L0" or "L1"');
        else errs.push('autonomy.level: "L0" or "L1"');
      }
    }
  }
  if (raw.budgets !== undefined) {
    if (!isObj(raw.budgets)) errs.push('budgets: expected an object');
    else {
      keys(raw.budgets, ['feature'], 'budgets', errs);
      if (raw.budgets.feature !== undefined) {
        if (!isObj(raw.budgets.feature)) errs.push('budgets.feature: expected an object');
        else {
          keys(raw.budgets.feature, ['tokens', 'turns', 'verify_tokens'], 'budgets.feature', errs);
          const bounds = { tokens: [10000, 1000000000], turns: [10, 5000], verify_tokens: [10000, 1000000000] };
          for (const [k, [lo, hi]] of Object.entries(bounds)) { const x = raw.budgets.feature[k]; if (x !== undefined) { if (Number.isInteger(x) && x >= lo && x <= hi) cfg.budgets.feature[k] = x; else errs.push(`budgets.feature.${k}: an integer ${lo}-${hi}`); } }
        }
      }
    }
  }
  if (raw.checks !== undefined) {
    if (!isObj(raw.checks)) errs.push('checks: expected an object');
    else {
      keys(raw.checks, ['required', 'ignored', 'allow_without_ci'], 'checks', errs);
      if (raw.checks.required !== undefined) cfg.checks.required = strList(raw.checks.required, 'checks.required', errs);
      if (raw.checks.ignored !== undefined) cfg.checks.ignored = strList(raw.checks.ignored, 'checks.ignored', errs);
      if (raw.checks.allow_without_ci !== undefined) { if (typeof raw.checks.allow_without_ci === 'boolean') cfg.checks.allow_without_ci = raw.checks.allow_without_ci; else errs.push('checks.allow_without_ci: true or false'); }
    }
  }
  if (raw.local_checks !== undefined) {
    if (!Array.isArray(raw.local_checks) || raw.local_checks.length > 10) errs.push('local_checks: a list of up to 10 {name, command, timeout_s}');
    else cfg.local_checks = raw.local_checks.map((c, i) => {
      const at = `local_checks[${i}]`;
      if (!isObj(c)) { errs.push(`${at}: expected an object`); return null; }
      keys(c, ['name', 'command', 'timeout_s'], at, errs);
      if (typeof c.name !== 'string' || !/^[\w .:-]{1,60}$/.test(c.name)) errs.push(`${at}.name: 1-60 letters, digits, spaces, . : _ -`);
      const cmd = strList(c.command, `${at}.command`, errs, 30); // argv, never a shell string
      if (!cmd.length) errs.push(`${at}.command: an argument list such as ["npm","test"]`);
      const t = c.timeout_s === undefined ? 900 : c.timeout_s;
      if (!Number.isInteger(t) || t < 1 || t > 3600) errs.push(`${at}.timeout_s: an integer 1-3600`);
      return { name: c.name, command: cmd, timeout_s: t };
    }).filter(Boolean);
  }
  if (raw.hold_paths !== undefined) cfg.hold_paths = strList(raw.hold_paths, 'hold_paths', errs, 50);
  if (raw.limits !== undefined) {
    if (!isObj(raw.limits)) errs.push('limits: expected an object');
    else {
      keys(raw.limits, ['max_fix_rounds', 'max_failures', 'ci_budget_s'], 'limits', errs);
      const bounds = { max_fix_rounds: [0, 5], max_failures: [1, 10], ci_budget_s: [1, 86400] };
      for (const [k, [lo, hi]] of Object.entries(bounds)) if (raw.limits[k] !== undefined) { if (Number.isInteger(raw.limits[k]) && raw.limits[k] >= lo && raw.limits[k] <= hi) cfg.limits[k] = raw.limits[k]; else errs.push(`limits.${k}: an integer ${lo}-${hi}`); }
    }
  }
  if (raw.implementer_notes !== undefined) { if (typeof raw.implementer_notes === 'string' && raw.implementer_notes.length <= 500 && !/[\u0000-\u0008\u000b-\u001f]/.test(raw.implementer_notes)) cfg.implementer_notes = raw.implementer_notes; else errs.push('implementer_notes: text up to 500 characters'); }
  if (raw.app !== undefined) {
    if (!isObj(raw.app)) errs.push('app: expected an object');
    else {
      keys(raw.app, Object.keys(cfg.app), 'app', errs);
      for (const k of ['setup', 'start', 'stop']) if (raw.app[k] !== undefined && raw.app[k] !== null) { const l = strList(raw.app[k], `app.${k}`, errs, 30); if (!l.length) errs.push(`app.${k}: an argument list such as ["npm","run","dev"]`); else cfg.app[k] = l; }
      if (raw.app.services !== undefined && raw.app.services !== null) { const sv = parseServices(raw.app.services, errs); if (sv) cfg.app.services = sv; }
      const services = isObj(raw.app.services) ? raw.app.services : null;
      const phaseScope = { port: false, processes: null, postgres: !!services?.postgres, redis: !!services?.redis };
      if (raw.app.migrate !== undefined && raw.app.migrate !== null) { const m = phaseCmd(raw.app.migrate, 'app.migrate', errs, { ...phaseScope, redis: false }); if (m) cfg.app.migrate = m; }
      if (raw.app.seed !== undefined && raw.app.seed !== null) {
        if (Array.isArray(raw.app.seed)) { const l = strList(raw.app.seed, 'app.seed', errs, 30); if (!l.length) errs.push('app.seed: an argument list such as ["npm","run","seed"], or {"argv":[...],"env":{...}}'); else cfg.app.seed = l; }
        else { const sd = phaseCmd(raw.app.seed, 'app.seed', errs, phaseScope); if (sd) cfg.app.seed = sd; }
      }
      // Final review m-6: services and migrate exist only on the processes path; with the legacy app.start every verification would
      // throw at plan time (a hold per feature), so the combination is a config error here.
      if (raw.app.start !== undefined && raw.app.start !== null) for (const k of ['services', 'migrate']) if (raw.app[k] !== undefined && raw.app[k] !== null) errs.push(`app.start and app.${k} cannot both be set; app.${k} needs app.processes (replace app.start with a processes list)`);
      if (raw.app.processes !== undefined && raw.app.processes !== null) {
        if (raw.app.start !== undefined && raw.app.start !== null) errs.push('app.start and app.processes cannot both be set; use processes for a multi-process app');
        const ps = parseProcesses(raw.app.processes, services, errs); if (ps) cfg.app.processes = ps;
      }
      if (raw.app.cli !== undefined && raw.app.cli !== null) {
        const c = raw.app.cli;
        if (!isObj(c)) errs.push('app.cli: expected an object such as {"command":["node","./src/cli.ts"]}');
        else {
          keys(c, ['command', 'timeout_s'], 'app.cli', errs);
          const t = c.timeout_s === undefined ? 30 : c.timeout_s;
          if (!Number.isInteger(t) || t < 1 || t > 120) errs.push('app.cli.timeout_s: an integer 1-120');
          if (c.command === undefined) errs.push('app.cli.command: required, an argument list such as ["node","./src/cli.ts"]');
          else {
            const before = errs.length;
            const cmd = strList(c.command, 'app.cli.command', errs, 10);
            const why = errs.length === before ? cliCommandProblem(cmd) : null;
            if (why) errs.push(`app.cli.command: ${why}`);
            if (errs.length === before && Number.isInteger(t) && t >= 1 && t <= 120) cfg.app.cli = { command: cmd, timeout_s: t };
          }
        }
      }
      if (raw.app.ui !== undefined && raw.app.ui !== null) {
        const u = raw.app.ui;
        if (!isObj(u)) errs.push('app.ui: expected an object such as {"entry":"/"}');
        else {
          keys(u, ['entry'], 'app.ui', errs);
          const entry = u.entry === undefined ? '/' : u.entry;
          if (typeof entry === 'string' && validUiPath(entry) && !/[<>{}]/.test(entry)) { if (Object.keys(u).every((k) => k === 'entry')) cfg.app.ui = { entry }; }
          else errs.push('app.ui.entry: a page path starting with "/", up to 256 printable characters, no "//", "..", query, fragment or placeholder');
        }
      }
      if (raw.app.base_url !== undefined && raw.app.base_url !== null) { if (isLocalUrl(raw.app.base_url)) cfg.app.base_url = raw.app.base_url; else errs.push('app.base_url: http://localhost:<port> or http://127.0.0.1:<port>'); }
      for (const k of ['logs_dir', 'env_example']) if (raw.app[k] !== undefined && raw.app[k] !== null) { if (relPath(raw.app[k])) cfg.app[k] = raw.app[k]; else errs.push(`app.${k}: a relative path inside the repository`); }
      if (raw.app.ready !== undefined && raw.app.ready !== null) {
        const r = raw.app.ready;
        if (!isObj(r)) errs.push('app.ready: expected an object');
        else {
          keys(r, ['url', 'log_pattern', 'timeout_s'], 'app.ready', errs);
          const t = r.timeout_s === undefined ? 120 : r.timeout_s;
          if (!Number.isInteger(t) || t < 1 || t > 600) errs.push('app.ready.timeout_s: an integer 1-600');
          if ((r.url === undefined) === (r.log_pattern === undefined)) errs.push('app.ready: exactly one of "url" or "log_pattern"');
          else if (r.url !== undefined) { if (isLocalUrl(r.url)) cfg.app.ready = { url: r.url, timeout_s: t }; else errs.push('app.ready.url: http://localhost:<port> or http://127.0.0.1:<port>'); }
          else {
            let ok = typeof r.log_pattern === 'string' && r.log_pattern.length > 0 && r.log_pattern.length <= 200;
            if (ok) { try { new RegExp(r.log_pattern); } catch { ok = false; } }
            if (ok) cfg.app.ready = { log_pattern: r.log_pattern, timeout_s: t }; else errs.push('app.ready.log_pattern: a valid regular expression up to 200 characters');
          }
        }
      }
    }
  }
  if (raw.tests !== undefined) {
    if (!isObj(raw.tests)) errs.push('tests: expected an object');
    else {
      keys(raw.tests, ['setup', 'all', 'timeout_s'], 'tests', errs);
      for (const k of ['setup', 'all']) if (raw.tests[k] !== undefined && raw.tests[k] !== null) { const l = strList(raw.tests[k], `tests.${k}`, errs, 30); if (!l.length) errs.push(`tests.${k}: an argument list such as ["npm","test"]`); else cfg.tests[k] = l; }
      if (raw.tests.timeout_s !== undefined) { const t = raw.tests.timeout_s; if (Number.isInteger(t) && t >= 1 && t <= 3600) cfg.tests.timeout_s = t; else errs.push('tests.timeout_s: an integer 1-3600'); }
    }
  }
  if (raw.readiness !== undefined && raw.readiness !== null) {
    if (!isObj(raw.readiness)) errs.push('readiness: expected an object');
    else {
      keys(raw.readiness, ['min_level', 'max_age_days'], 'readiness', errs);
      const rd = { min_level: 3, max_age_days: 14 };
      const bounds = { min_level: [1, 4], max_age_days: [1, 90] };
      for (const [k, [lo, hi]] of Object.entries(bounds)) if (raw.readiness[k] !== undefined) { if (Number.isInteger(raw.readiness[k]) && raw.readiness[k] >= lo && raw.readiness[k] <= hi) rd[k] = raw.readiness[k]; else errs.push(`readiness.${k}: an integer ${lo}-${hi}`); }
      cfg.readiness = rd;
    }
  }
  if (raw.review !== undefined) {
    const v = raw.review;
    if (!isObj(v)) errs.push('review: expected an object');
    else {
      keys(v, ['required', 'max_rounds'], 'review', errs);
      if (v.required !== undefined) { if (typeof v.required === 'boolean') cfg.review.required = v.required; else errs.push('review.required: true or false'); }
      if (v.max_rounds !== undefined) { if (Number.isInteger(v.max_rounds) && v.max_rounds >= 0 && v.max_rounds <= 5) cfg.review.max_rounds = v.max_rounds; else errs.push('review.max_rounds: an integer, 0 to 5'); }
    }
  }
  if (raw.verification !== undefined) {
    const v = raw.verification;
    if (!isObj(v)) errs.push('verification: expected an object');
    else {
      keys(v, Object.keys(cfg.verification), 'verification', errs);
      if (v.required !== undefined) { if (typeof v.required === 'boolean') cfg.verification.required = v.required; else errs.push('verification.required: true or false'); }
      if (v.scenario_approval !== undefined) { if (['auto', 'human'].includes(v.scenario_approval)) cfg.verification.scenario_approval = v.scenario_approval; else errs.push('verification.scenario_approval: "auto" or "human"'); }
      const roles = (k, lo, hi, check, what) => {
        if (v[k] === undefined) return;
        if (!isObj(v[k])) { errs.push(`verification.${k}: expected an object with builder, author and evaluator`); return; }
        keys(v[k], ['builder', 'author', 'evaluator'], `verification.${k}`, errs);
        for (const r of ['builder', 'author', 'evaluator']) if (v[k][r] !== undefined) { if (check(v[k][r], lo, hi)) cfg.verification[k][r] = v[k][r]; else errs.push(`verification.${k}.${r}: ${what(lo, hi)}`); }
      };
      const intIn = (x, lo, hi) => Number.isInteger(x) && x >= lo && x <= hi;
      roles('session_timeout_s', 60, 7200, intIn, (lo, hi) => `an integer ${lo}-${hi}`);
      roles('max_turns', 5, 1000, intIn, (lo, hi) => `an integer ${lo}-${hi}`);
      roles('model', 0, 0, (x) => x === null || (typeof x === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/.test(x)), () => 'a model name or null');
      if (v.test_globs !== undefined) cfg.verification.test_globs = strList(v.test_globs, 'verification.test_globs', errs, 50);
    }
  }
  return { config: cfg, errors: errs };
}

// Glob for branch names and paths: ** crosses "/", * and ? do not. A trailing "/" means everything below that folder.
export function globToRegex(g) {
  let s = String(g).trim();
  if (s.endsWith('/')) s += '**';
  let re = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '*') { if (s[i + 1] === '*') { re += '.*'; i++; } else re += '[^/]*'; }
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}
export const matchesAny = (name, globs) => globs.some((g) => globToRegex(g).test(name));
export const isProtectedBranch = (branch, patterns) => matchesAny(branch, patterns);
export { FEATURE_ID };

// Host a git remote URL points at (https, ssh://, or scp-like git@host:path). null when it cannot be read.
export function remoteHost(url) {
  const u = String(url || '').trim();
  const scp = u.match(/^(?:[\w.-]+@)?([\w.-]+):(?!\/\/)[^/].*$/);
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) return scp[1].toLowerCase();
  try { return new URL(u).hostname.toLowerCase() || null; } catch { return null; }
}
export const isHttps = (url) => { try { return new URL(String(url).trim()).protocol === 'https:'; } catch { return false; } };
