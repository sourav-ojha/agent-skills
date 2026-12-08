// Phase 1c Task 7: the normalised app plan. A legacy config (app.start + base_url) becomes one process "app" on its fixed port; a
// config with app.processes becomes a list of processes whose ports are only known once the lifecycle has allocated them (port: null).
// Imports only config helpers and placeholders. Pure: nothing here starts anything.
import { isLocalUrl } from './config.mjs';
import { resolvePlaceholders, placeholderRefs } from './placeholders.mjs';

export class UiConfigError extends Error {}

const DOCKER_PORTS = new Set([2375, 2376]); // Docker daemon TCP ports: never a bind or connect target (ruling R11)
const isArgv = (a) => Array.isArray(a) && a.length > 0 && a.every((x) => typeof x === 'string' && x !== '');
const pin127 = (url) => { const u = new URL(url); if (u.hostname === 'localhost') u.hostname = '127.0.0.1'; return u.toString(); };
const portOfUrl = (url) => { const u = new URL(url); return u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80; };

const uiEntryOf = (a) => {
  if (!a.ui || typeof a.ui !== 'object' || typeof a.ui.entry !== 'string' || !a.ui.entry.startsWith('/')) throw new UiConfigError('app.ui is required to verify ui scenarios');
  return a.ui.entry;
};

function legacyPlan(a, ui) {
  if (a.services != null || a.migrate != null) throw new Error('app.services and app.migrate need app.processes; they cannot be combined with app.start');
  if (!isArgv(a.start)) throw new Error('app.start is required for verification');
  for (const k of ['setup', 'seed', 'stop']) if (a[k] != null && !isArgv(a[k])) throw new Error(`app.${k} must be an argument list`);
  if (!isLocalUrl(a.base_url)) throw new Error('app.base_url must be http://localhost:<port> or http://127.0.0.1:<port> for verification');
  const port = portOfUrl(a.base_url);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('app.base_url has no usable port');
  const r = a.ready;
  if (!r || typeof r !== 'object' || (!r.url && !r.log_pattern)) throw new Error('app.ready is required for verification');
  let ready = { ...r };
  if (r.url !== undefined) {
    if (!isLocalUrl(r.url)) throw new Error('app.ready.url must be a local http URL');
    if (portOfUrl(r.url) !== port) throw new Error('app.ready.url must use the same port as app.base_url (the sandbox opens that port only)');
    ready = { ...r, url: pin127(r.url) }; // the driver's own readiness probe must not reach an impostor on ::1
  }
  let uiPlan = null;
  if (ui) {
    uiEntryOf(a);
    // U53: one origin string for --allowed-origins, the tap's origin check and the start URL: base_url with localhost pinned.
    uiPlan = { entry: a.ui.entry, origin: new URL(pin127(a.base_url)).origin };
  }
  return {
    kind: 'api', setup: a.setup ?? null, seed: a.seed ?? null, stop: a.stop ?? null, start: a.start, baseUrl: a.base_url, port, ready,
    envExample: a.env_example ?? null, ui: uiPlan,
    migrate: a.migrate ?? null, services: a.services ?? null, entry: 'app',
    processes: [{ name: 'app', start: a.start, ready, env: {}, dependsOn: [], connects: [], entry: true, port }],
  };
}

// A ready.url of a multi-process app: placeholder-bearing, host 127.0.0.1 (localhost is pinned), {port} mandatory.
function readyOf(name, r) {
  if (!r || typeof r !== 'object' || (!r.url && !r.log_pattern)) throw new Error(`process "${name}": ready is required`);
  if (r.url === undefined) return { ...r };
  if (typeof r.url !== 'string' || !placeholderRefs(r.url).includes('port')) throw new Error(`process "${name}": ready.url must use {port} (its own port is allocated at start)`);
  const SENTINEL = 54321;
  let u;
  try { u = new URL(resolvePlaceholders(r.url, { port: SENTINEL })); } catch { throw new Error(`process "${name}": ready.url is not a usable URL`); }
  if (u.protocol !== 'http:' || (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost')) throw new Error(`process "${name}": ready.url host must be 127.0.0.1 or localhost`);
  if (u.port !== String(SENTINEL)) throw new Error(`process "${name}": ready.url must use {port} as the URL port (http://127.0.0.1:{port}/path)`);
  return { ...r, url: r.url.replace(/^http:\/\/localhost(?=[:/]|$)/i, 'http://127.0.0.1') };
}

function seedOf(s) {
  if (s == null) return null;
  if (Array.isArray(s)) return { argv: s, env: {} };
  return { argv: s.argv, env: s.env ?? {} };
}

function multiPlan(a, ui) {
  const list = a.processes;
  if (!Array.isArray(list) || !list.length) throw new Error('app.processes must list at least one process');
  const names = new Set();
  for (const p of list) {
    if (p.name === 'postgres' || p.name === 'redis') throw new Error(`process name "${p.name}" clashes with the ${p.name} service; rename the process`); if (names.has(p.name)) throw new Error(`duplicate process name "${p.name}"`); names.add(p.name); }
  const entries = list.filter((p) => p.entry === true);
  if (entries.length > 1) throw new Error(`more than one entry process (${entries.map((p) => p.name).join(', ')}); exactly one is allowed`);
  const entryName = entries.length ? entries[0].name : list.length === 1 ? list[0].name : null;
  if (!entryName) throw new Error('no entry process: mark exactly one process "entry": true');
  const svc = a.services ?? {};
  const processes = list.map((p) => {
    if (!isArgv(p.start)) throw new Error(`process "${p.name}": start is required`);
    for (const d of p.depends_on ?? []) if (!names.has(d)) throw new Error(`process "${p.name}": depends_on names unknown process "${d}"`);
    for (const c of p.connects ?? []) if (!names.has(c) && !(c === 'postgres' && svc.postgres) && !(c === 'redis' && svc.redis)) throw new Error(`process "${p.name}": connects names unknown process or unconfigured service "${c}"`);
    return {
      name: p.name, start: p.start, ready: readyOf(p.name, p.ready), env: { ...(p.env ?? {}) }, dependsOn: [...(p.depends_on ?? [])],
      connects: p.connects ? [...p.connects] : null, entry: p.name === entryName, port: null,
    };
  });
  startOrder(processes); // rejects a dependency cycle a hand-built config could carry
  let uiPlan = null;
  if (ui) {
    uiPlan = { entry: uiEntryOf(a), origin: null }; // filled by originOf(plan, ports) once the entry port is allocated
  }
  return {
    kind: 'api', setup: a.setup ?? null, migrate: a.migrate ?? null, seed: seedOf(a.seed), stop: a.stop ?? null, services: a.services ?? null,
    processes, entry: entryName, ui: uiPlan, envExample: a.env_example ?? null,
  };
}

export function infraPlan(config, { ui = false } = {}) {
  const a = config?.app;
  if (!a || typeof a !== 'object') throw new Error('config.app is required for verification');
  return Array.isArray(a.processes) ? multiPlan(a, ui) : legacyPlan(a, ui);
}

// Process names in start order: every process after all it depends on, otherwise declaration order.
export function startOrder(processes) {
  const by = new Map(processes.map((p) => [p.name, p]));
  const out = [];
  const state = new Map();
  const visit = (n, trail) => {
    if (state.get(n) === 2) return;
    if (state.get(n) === 1) throw new Error(`depends_on forms a cycle (${[...trail.slice(trail.indexOf(n)), n].join(' -> ')})`);
    const p = by.get(n);
    if (!p) throw new Error(`depends_on names unknown process "${n}"`);
    state.set(n, 1);
    for (const d of p.dependsOn ?? []) visit(d, [...trail, n]);
    state.set(n, 2);
    out.push(n);
  };
  for (const p of processes) visit(p.name, []);
  return out;
}

// The one place a plan's origin is derived. Legacy: the fixed one. New config: from the entry process's allocated port.
export function originOf(plan, ports) {
  if (plan.ui?.origin) return plan.ui.origin;
  const port = ports?.processes?.[plan.entry] ?? plan.processes.find((p) => p.name === plan.entry)?.port;
  if (!Number.isInteger(port)) throw new Error(`no port allocated for the entry process "${plan.entry}"`);
  return `http://127.0.0.1:${port}`;
}

// What a process's sandbox may bind and connect to. `ports` = { processes: {name: port}, services: {postgres?, redis?} };
// `plan` supplies the process names a default (omitted `connects`) may reach. Fails closed on any port that is not 1..65535.
export function connectPortsFor(process, { ports, plan }) {
  const procs = ports?.processes ?? {};
  const svcs = ports?.services ?? {};
  const valid = (p) => Number.isInteger(p) && p >= 1 && p <= 65535;
  const need = (p, what) => { if (!valid(p)) throw new Error(`${what}: port ${String(p)} is not an integer 1-65535`); return p; };
  const own = need(procs[process.name], `process "${process.name}"`);
  const peers = (plan?.processes ?? []).map((p) => p.name);
  const connect = [];
  if (process.connects == null) {
    if (!plan) throw new Error('connectPortsFor needs the plan to default the connect list');
    for (const n of peers) if (n !== process.name) connect.push(need(procs[n], `process "${n}"`));
  } else {
    for (const c of process.connects) {
      if (c === 'postgres' || c === 'redis') {
        if (svcs[c] === undefined) throw new Error(`process "${process.name}": connects names service "${c}", which is not configured`);
        connect.push(need(svcs[c], `service "${c}"`));
      } else if (Object.hasOwn(procs, c)) {
        if (c !== process.name) connect.push(need(procs[c], `process "${c}"`));
      } else throw new Error(`process "${process.name}": connects names unknown process "${c}"`);
    }
  }
  const out = [...new Set(connect)];
  if (out.includes(own)) throw new Error(`process "${process.name}": a connect target shares its own port ${own}`);
  for (const p of [own, ...out]) if (DOCKER_PORTS.has(p)) throw new Error(`port ${p} is a Docker daemon port and is never allowed`);
  return { bind: [own], connect: out };
}

// The network of a driver-run phase that only connects (app.migrate, app.seed, app.stop): { localhostPorts: { bind: [], connect } },
// or 'none' with nothing to connect to. Fails closed like connectPortsFor (1..65535, never a Docker daemon port: R11).
export function phaseNetwork(connect) {
  const out = [...new Set(connect)];
  for (const p of out) {
    if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error(`phase connect port ${String(p)} is not an integer 1-65535`);
    if (DOCKER_PORTS.has(p)) throw new Error(`port ${p} is a Docker daemon port and is never allowed`);
  }
  return out.length ? { localhostPorts: { bind: [], connect: out } } : 'none';
}

// ---- placeholder contexts ----
// handles: { postgres?: { owner_url, app_url }, redis?: { url } }. A runtime process never sees owner_url.
const processUrls = (ports) => Object.fromEntries(Object.entries(ports?.processes ?? {}).map(([n, p]) => [n, { url: `http://127.0.0.1:${p}` }]));

function runtimeCtx(process, { ports, handles }) {
  const ctx = { process: processUrls(ports) };
  if (Number.isInteger(ports?.processes?.[process.name])) ctx.port = ports.processes[process.name];
  if (handles?.postgres?.app_url) ctx.postgres = { app_url: handles.postgres.app_url };
  if (handles?.redis?.url) ctx.redis = { url: handles.redis.url };
  return ctx;
}

const mapVals = (o, f) => Object.fromEntries(Object.entries(o ?? {}).map(([k, v]) => [k, f(v)]));

// One process's environment, resolved with THAT process's context only.
export function resolveProcessEnv(process, ctx) {
  const c = runtimeCtx(process, ctx);
  return mapVals(process.env, (v) => resolvePlaceholders(v, c));
}
export function resolveProcessStart(process, ctx) {
  const c = runtimeCtx(process, ctx);
  return process.start.map((v) => resolvePlaceholders(v, c));
}
export function resolveProcessReady(process, ctx) {
  const r = process.ready;
  return r.url === undefined ? { ...r } : { ...r, url: resolvePlaceholders(r.url, runtimeCtx(process, ctx)) };
}

// migrate / seed: { argv, env } resolved with the owner URL context and no {port} (they run before any process exists).
export function resolvePhase(phase, { handles }) {
  if (!phase) return null;
  const ctx = {};
  if (handles?.postgres) ctx.postgres = { owner_url: handles.postgres.owner_url, app_url: handles.postgres.app_url };
  if (handles?.redis?.url) ctx.redis = { url: handles.redis.url };
  return { argv: phase.argv.map((v) => resolvePlaceholders(v, ctx)), env: mapVals(phase.env, (v) => resolvePlaceholders(v, ctx)) };
}
