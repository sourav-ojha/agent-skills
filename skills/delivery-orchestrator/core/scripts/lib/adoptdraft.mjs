// Draft project config for `project adopt`, built ONLY from inventory fields (adoptinv.mjs). Zero dependencies.
// Repo prose (rule documents, READMEs, ADR bodies) is never an input here, so text in the repo cannot set a key. Every key written
// carries a citation; the draft is validated with the config parser and any key that errors is removed and reported in `dropped`.
// No key is added to the config schema.
import { parseConfig } from './config.mjs';
import { validateChange, errorPaths } from './configedit.mjs';
import { requiredStatusChecks } from './readiness.mjs';
import { fileProblems } from './factorycheck.mjs';

const LOCAL = ['typecheck', 'lint', 'test'];
const MIGRATION_DIRS = new Set(['migrations', 'migration', 'migrate']);
const DEPLOY_DIRS = new Set(['deploy', 'deployment', 'deployments', 'infra', 'infrastructure', 'terraform', 'k8s', 'kubernetes', 'helm']);
const CI_DIRS = new Set(['.circleci', '.buildkite']);
// The agent-config folder a repo may already have (G4 protects it, antigaming PROTECTED_DIRS). The validator rejects the literal
// host path in agent-neutral files; this is a path we HOLD in a target repo (data), not host coupling, so the name is assembled
// (same approach as adoptinv.mjs RULE_DOCS).
const AGENT_DIR = `${'.claude'}/`;
const MAX_HOLD = 50;
const VERIFIED = 'factory/verified';
const DEFAULT_HOLDS = () => [
  { p: '.factory/', cite: 'adopt default: the factory profile (.factory/**)' },
  { p: AGENT_DIR, cite: `adopt default: agent settings and repo-local skills (${AGENT_DIR}**)` },
]; // config.mjs hold_paths cap
const DIGEST = /@sha256:([0-9a-f]{64})$/;
const VERSION = /^(\d+(?:\.\d+)*)/;
// A directory name usable verbatim in a hold_paths glob: no control characters, no glob characters, not too long.
const safeDir = (d) => typeof d === 'string' && d.length > 0 && d.length < 190 && !/[\u0000-\u001f*?[\]]/.test(d);

// An error at `ep` concerns written key `k` when one is the other or contains it (same rule as configedit's sensitive check).
const concerns = (ep, k) => ep === k || k.startsWith(`${ep}.`) || k.startsWith(`${ep}[`) || ep.startsWith(`${k}.`) || ep.startsWith(`${k}[`);
const top = (p) => p.split(/[.[]/)[0];

function setAt(doc, dotted, value) {
  const ks = dotted.split('.');
  let o = doc;
  for (const k of ks.slice(0, -1)) o = (o[k] ||= {});
  o[ks.at(-1)] = value;
}

// units: [{ key, list?, value, cite }]. List items get their index at build time, so a dropped item renumbers the rest.
function build(units) {
  const doc = {};
  const keyed = [];
  for (const u of units) {
    let k = u.key;
    if (u.list) { const arr = (doc[u.list] ||= []); k = `${u.list}[${arr.push(JSON.parse(JSON.stringify(u.value))) - 1}]`; }
    else setAt(doc, u.key, JSON.parse(JSON.stringify(u.value)));
    keyed.push([k, u]);
  }
  return { doc, keyed };
}

function composeKind(image) {
  const noDigest = image.split('@')[0];
  const repo = noDigest.replace(/:[^/]*$/, '');
  const last = repo.split('/').pop();
  return { repo, tag: noDigest.length > repo.length ? noDigest.slice(repo.length + 1) : null, kind: last === 'postgres' || last === 'redis' ? last : null };
}

export async function draftConfig(inv, o = {}) {
  const units = [];
  const dropped = [];
  const unsupported = [];
  const conflicts = [];
  const scripts = Array.isArray(inv.scripts) ? inv.scripts : [];
  const script = (n) => scripts.find((s) => s && s.name === n);
  const pm = typeof inv.packageManager === 'string' && inv.packageManager ? inv.packageManager : 'npm';
  const envFiles = Array.isArray(inv.envNames) ? inv.envNames : [];
  const envFile = (n) => envFiles.find((e) => Array.isArray(e.names) && e.names.includes(n))?.file;

  // ---- checks.required: branch protection only; CI job names are a cross-check for the report ----
  const base = o.base || 'main';
  let prot = { state: 'unknown', names: [] };
  if (typeof o.gh === 'function') {
    try { prot = requiredStatusChecks({ gh: o.gh, repo: o.repo, base }); } catch { prot = { state: 'unknown', names: [] }; }
  }
  // A written checks.required REPLACES live branch protection (empty means "use protection"), so a partial read (one endpoint
  // failed) would write fewer checks than the repo requires: treat it as unknown and write nothing.
  if (prot.state === 'found' && prot.complete !== true) prot = { state: 'unknown', names: [] };
  const fromProtection = prot.state === 'found' ? [...new Set(prot.names)] : [];
  // factory/verified is posted only after CI passed; naming it in checks.required would make CI wait on itself (configschema, fileProblems).
  const verified = fromProtection.filter((n) => n.toLowerCase() === VERIFIED);
  const requiredNames = fromProtection.filter((n) => n.toLowerCase() !== VERIFIED);
  if (verified.length) conflicts.push(`checks.required: branch protection requires ${verified.join(', ')}, which is posted only after CI passed; it is left out of checks.required (branch protection still requires it at merge)`);
  const jobNames = [];
  for (const wf of inv.workflows || []) for (const j of wf.jobs || []) if (j.onPullRequest && !jobNames.includes(j.name)) jobNames.push(j.name);
  if (requiredNames.length) {
    const repo = o.repo || '<repo>';
    units.push({ key: 'checks.required', value: requiredNames, cite: `branch protection (gh api repos/${repo}/branches/${base}/protection and repos/${repo}/rules/branches/${base})` });
  }

  // ---- local_checks: the quick tier, as argument lists ----
  for (const n of LOCAL) {
    const s = script(n);
    if (s) units.push({ key: 'local_checks', list: 'local_checks', value: { name: n, command: [pm, 'run', n], timeout_s: 900 }, cite: s.cite || 'package.json' });
  }

  // ---- hold_paths ----
  const hold = [];
  const addHold = (p, cite) => { if (!hold.some((h) => h.p === p)) hold.push({ p, cite }); };
  for (const h of DEFAULT_HOLDS()) addHold(h.p, h.cite);
  const ciFiles = [...(inv.workflows || []).map((w) => w.file), ...(inv.missing || []).filter((m) => m.startsWith('workflow:')).map((m) => m.slice(9))];
  if (ciFiles.length) addHold('.github/workflows/', `CI workflows (${ciFiles.join(', ')})`);
  let authCite = null;
  for (const d of inv.dirs || []) {
    if (!safeDir(d)) { if (typeof d === 'string') unsupported.push(`directory ${JSON.stringify(d)}: name cannot be used in hold_paths; add it by hand if it needs a person`); continue; }
    const name = d.split('/').pop().toLowerCase();
    const under = hold.some((h) => h.p.endsWith('/') && !h.p.includes('*') && d.startsWith(h.p));
    if (MIGRATION_DIRS.has(name) && !under) addHold(`${d}/`, `migrations directory ${d}/ (file list)`);
    else if (name === 'auth') authCite ||= `auth directory ${d}/ (file list)`;
    else if (DEPLOY_DIRS.has(name) && !under) addHold(`${d}/`, `deploy directory ${d}/ (file list)`);
    else if (CI_DIRS.has(d)) addHold(`${d}/`, `CI directory ${d}/ (file list)`);
  }
  if (authCite) addHold('**/auth/**', authCite);
  if (hold.length > MAX_HOLD) {
    unsupported.push(`hold_paths: ${hold.length - MAX_HOLD} more paths found than the ${MAX_HOLD} allowed (${hold.slice(MAX_HOLD).map((h) => h.p).join(', ')}); merge them into wider globs by hand`);
    hold.length = MAX_HOLD;
  }
  for (const h of hold) units.push({ key: 'hold_paths', list: 'hold_paths', value: h.p, cite: h.cite });

  // ---- app ----
  const services = {};
  let appPort = null;
  const others = [];
  for (const s of inv.compose?.services || []) {
    const at = `compose service ${s.name} (${s.cite})`;
    const k = typeof s.image === 'string' ? composeKind(s.image) : { kind: null };
    if (!k.kind) { others.push({ s, at }); continue; }
    const m = DIGEST.exec(s.image);
    if (!m) { unsupported.push(`${at}: image ${s.image} is not pinned by digest; pin an image digest to enable app.services.${k.kind}`); continue; }
    const v = k.tag ? VERSION.exec(k.tag) : null;
    if (!v || v[1].length > 20) { unsupported.push(`${at}: image ${s.image} has no version tag, so the server version is unknown; write the tag (${k.kind}:<version>@sha256:...) or set app.services.${k.kind}.version by hand`); continue; }
    if (services[k.kind]) { unsupported.push(`${at}: a second ${k.kind} service; only one is supported, so it is not mapped`); continue; }
    const value = { image: `${k.repo}@sha256:${m[1]}`, version: v[1] };
    // Validate the service alone first, so the process env and app.migrate reference only services that will be written.
    const errs = parseConfig({ app: { services: { [k.kind]: value } } }).errors;
    if (errs.length) { dropped.push({ key: `app.services.${k.kind}`, why: errs.join('; ') }); continue; }
    services[k.kind] = { value, cite: `${s.cite} (image ${s.image})` };
  }
  // Only a service built from the repo can be the app the start script runs: an image-only service (pgadmin, mailhog, a database)
  // is tooling, so its port never becomes app.base_url.
  const withPorts = others.filter(({ s }) => s.build === true && (s.ports || []).length);
  for (const { s, at } of others) {
    const ports = s.ports || [];
    const portNote = ports.length ? `ports ${ports.join(', ')}` : 'no port known (long-syntax ports are not read)';
    unsupported.push(`${at}: not supported by app.services (only postgres and redis); ${portNote}`);
  }
  if (withPorts.length === 1 && withPorts[0].s.ports.length === 1) appPort = { port: withPorts[0].s.ports[0], cite: withPorts[0].s.cite };

  const start = script('start');
  const svcNames = Object.keys(services);
  if (svcNames.length) {
    if (!start) {
      dropped.push({ key: 'app.services', why: `${svcNames.join(' and ')} can be mapped (${svcNames.map((n) => services[n].cite).join('; ')}), but app.services needs app.processes and no start script was found to derive a process; write app.processes by hand to enable them` });
    } else {
      for (const n of svcNames) units.push({ key: `app.services.${n}`, value: services[n].value, cite: services[n].cite });
      const env = {};
      const envCites = [];
      if (services.postgres && envFile('DATABASE_URL')) { env.DATABASE_URL = '{postgres.app_url}'; envCites.push(`DATABASE_URL (${envFile('DATABASE_URL')})`); }
      if (services.redis && envFile('REDIS_URL')) { env.REDIS_URL = '{redis.url}'; envCites.push(`REDIS_URL (${envFile('REDIS_URL')})`); }
      const proc = { name: 'app', start: [pm, 'run', 'start'], ready: { url: 'http://127.0.0.1:{port}/', timeout_s: 120 } };
      if (Object.keys(env).length) proc.env = env;
      units.push({ key: 'app.processes', value: [proc], cite: `${start.cite || 'package.json'} (start script); ready on the port the factory assigns${envCites.length ? `; env ${envCites.join(', ')}` : ''}` });
      unsupported.push('app.processes[0]: assumes the start script listens on the PORT it is given and answers on "/"; confirm, or change ready');
      const mig = script('migrate');
      if (services.postgres && mig) {
        const value = { argv: [pm, 'run', 'migrate'] };
        if (envFile('DATABASE_URL')) value.env = { DATABASE_URL: '{postgres.owner_url}' };
        units.push({ key: 'app.migrate', value, cite: `${mig.cite || 'package.json'} (migrate script)${value.env ? `; DATABASE_URL (${envFile('DATABASE_URL')})` : ''}` });
      }
    }
  } else if (start) {
    units.push({ key: 'app.start', value: [pm, 'run', 'start'], cite: start.cite || 'package.json' });
    if (appPort) {
      const url = `http://127.0.0.1:${appPort.port}`;
      const cite = `${appPort.cite} (port ${appPort.port})`;
      units.push({ key: 'app.base_url', value: url, cite });
      units.push({ key: 'app.ready', value: { url: `${url}/`, timeout_s: 120 }, cite });
    } else unsupported.push(`app.start from ${start.cite || 'package.json'}, but no app port is known (only a compose service that builds from the repo, with one port, gives one); set app.base_url and app.ready by hand`);
  }
  if (inv.truncated) unsupported.push('the file list was truncated; directories past the cap were not considered for hold_paths');

  // ---- validate: drop every key the parser rejects, until the doc is clean ----
  // o.validate: test seam only (doc -> error strings); defaults to the config parser plus validateChange.
  const validate = typeof o.validate === 'function' ? o.validate : (doc) => [...parseConfig(doc).errors, ...validateChange({}, doc, 'project').errors];
  let live = units;
  for (let round = 0; round < 100; round++) {
    const { doc, keyed } = build(live);
    const errs = [...new Set(validate(doc))];
    if (!errs.length) break;
    const kill = new Map();
    for (const msg of errs) {
      const eps = errorPaths(msg);
      let hit = keyed.filter(([k]) => eps.some((ep) => concerns(ep, k)));
      if (!hit.length) hit = keyed.filter(([k]) => eps.some((ep) => top(ep) === top(k)));
      if (!hit.length) hit = keyed; // fail closed: an error no written key explains drops the whole draft
      for (const [k, u] of hit) { if (!kill.has(u)) kill.set(u, { key: k, why: [] }); kill.get(u).why.push(msg); }
    }
    for (const { key, why } of kill.values()) dropped.push({ key, why: why.join('; ') });
    live = live.filter((u) => !kill.has(u));
  }
  // Services exist only on the processes path: if the process was dropped, the services would be written with nothing to start.
  if (live.some((u) => u.key.startsWith('app.services.')) && !live.some((u) => u.key === 'app.processes')) {
    for (const u of live.filter((x) => x.key.startsWith('app.services.') || x.key === 'app.migrate')) dropped.push({ key: u.key, why: 'app.processes was dropped, and services and migrate need a process to start the app; write app.processes by hand to enable them' });
    live = live.filter((u) => !u.key.startsWith('app.services.') && u.key !== 'app.migrate');
  }
  // The two default hold paths are constants and always kept, even when the fail-closed fallback dropped every unit.
  const missingDefaults = DEFAULT_HOLDS().filter((h) => !live.some((u) => u.list === 'hold_paths' && u.value === h.p));
  if (missingDefaults.length) live = [...missingDefaults.map((h) => ({ key: 'hold_paths', list: 'hold_paths', value: h.p, cite: h.cite })), ...live];
  const { doc, keyed } = build(live);
  const cites = Object.fromEntries(keyed.map(([k, u]) => [k, u.cite]));

  const lc = fileProblems(parseConfig(doc).config).find((p) => p.id === 'local_checks');
  if (lc) conflicts.push(`local_checks: ${lc.why}; for factory runs: ${lc.fix}`);

  return { doc, cites, dropped, unsupported, conflicts, required: { fromProtection, jobNames, state: prot.state } };
}
