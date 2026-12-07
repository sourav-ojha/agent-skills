// Readiness checks C11-C14 (phase 1c, "services"). Applicable only when app.services is configured; readiness.mjs decides that and
// wires them in. Like C6-C9 these run the reviewed base code UNSANDBOXED with the allowlisted environment (the verification run adds
// the sandbox and no outbound network); what they prove is that the app starts with the services and with env_example alone, i.e.
// without any credential for an outside provider. Every failure is one line plus a fix item (HELP in readiness.mjs).
import fs from 'node:fs';
import net from 'node:net';
import crypto from 'node:crypto';
import { InfraFault, provisionServices, dockerCli, missingImages, PG_EXTENSIONS_ALLOWED } from './services.mjs';
import { infraPlan, startOrder, resolvePhase, resolveProcessEnv, resolveProcessStart, resolveProcessReady } from './infraplan.mjs';
import { allowEnv, runCmd, startApp, stopApp, waitReady, portInUse } from './proc.mjs';

export { PG_EXTENSIONS_ALLOWED };
const res = (status, reason = '') => ({ status, reason });
const one = (s, n = 200) => String(s ?? '').replace(/[\r\n\u0000-\u001f]+/g, ' ').trim().slice(0, n);
const docker = (ctx) => ctx.docker ?? ((a, o) => dockerCli(a, o));

// ---- C11 ----------------------------------------------------------------------------------------------------------------------
export async function c11(ctx) {
  const d = docker(ctx);
  let v;
  try { v = await d(['version', '--format', '{{.Server.Version}}'], {}); } catch (e) { v = { code: 1, stderr: e?.message }; }
  if (v?.code !== 0) return res('fail', `the Docker daemon is not reachable (${one(v?.stderr || v?.stdout, 100) || 'docker version failed'})`);
  let missing;
  try { missing = await missingImages({ config: ctx.config, docker: d }); } catch (e) { return res('fail', `could not check the pinned images: ${one(e?.message)}`); }
  if (missing.length) return res('fail', `image not present locally by digest: ${missing.map((m) => m.service).join(', ')}`);
  return res('pass', `Docker reachable; ${Object.keys(ctx.config.app.services).join(' and ')} image${Object.keys(ctx.config.app.services).length > 1 ? 's' : ''} present by digest`);
}

// ---- C13 ----------------------------------------------------------------------------------------------------------------------
// A literal port in a start argv: an explicit number after a port-style flag (--port 3000, -p 3000, --listen :3000, --port=3000, -p3000),
// a PORT=3000 element, or a local address with a port (localhost:3000, 127.0.0.1:3000, 0.0.0.0:3000, [::1]:3000, ":3000" after a listen
// flag). {port} and other placeholders are fine, and so is port 0 (the OS picks one). Conservative: only these shapes are flagged.
const PORT_FLAG = /^(?:--?(?:port|p|listen|http-port|server-port|bind|addr|address))$/i;
const PORT_FLAG_EQ = /^(?:--?(?:port|listen|http-port|server-port|bind|addr|address))=(.*)$/i;
const PORT_FLAG_SHORT = /^-p(\d+)$/;
const ADDR_PORT = /(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d+)/i;
const LISTEN_VALUE = /^(?:[A-Za-z0-9.\[\]:-]*:)?(\d+)$/;
const nonZero = (n) => Number(n) > 0;
export function literalPortIn(argv) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    let m;
    if ((m = /^PORT=(\d+)$/.exec(a)) && nonZero(m[1])) return i;
    if ((m = PORT_FLAG_SHORT.exec(a)) && nonZero(m[1])) return i;
    if ((m = PORT_FLAG_EQ.exec(a))) { const v = LISTEN_VALUE.exec(m[1]); if (v && nonZero(v[1])) return i; }
    if (PORT_FLAG.test(a) && argv[i + 1] !== undefined) { const v = LISTEN_VALUE.exec(argv[i + 1]); if (v && nonZero(v[1])) return i; }
    if ((m = ADDR_PORT.exec(a)) && nonZero(m[1])) return i;
  }
  return -1;
}
export function c13(ctx) {
  const a = ctx.config?.app ?? {};
  const starts = Array.isArray(a.processes) ? a.processes.map((p) => [`process "${p.name}"`, p.start]) : a.start ? [['app.start', a.start]] : [];
  if (!starts.length) return res('skip', 'no app.start or app.processes to check');
  const bad = [];
  for (const [label, argv] of starts) { const i = Array.isArray(argv) ? literalPortIn(argv) : -1; if (i >= 0) bad.push(`${label} start element ${i + 1}`); }
  if (bad.length) return res('fail', `literal port in ${bad.join('; ')}`);
  return res('pass', 'no literal port in any start argv');
}

// ---- scratch services ---------------------------------------------------------------------------------------------------------
const newRunId = () => `readiness-${crypto.randomBytes(6).toString('hex')}`;
const svcOpts = (ctx) => ({ docker: docker(ctx), runId: newRunId(), ...(ctx.svcOpts ?? {}) });
const handlesFor = (svc) => ({
  ...(svc.postgres ? { postgres: { owner_url: svc.postgres.ownerUrl, app_url: svc.postgres.appUrl } } : {}),
  ...(svc.redis ? { redis: { url: svc.redis.url } } : {}),
});
const cmdFail = (what, r) => `${what} ${r.timedOut ? 'timed out' : `exited ${r.code}`}${r.tail ? ` (${one(r.tail.split('\n').slice(-3).join(' '), 160)})` : ''}`;
const EXT_RE = /extension|permission denied to create|must be superuser/i;
const envFile = (dir, config) => { try { return config?.app?.env_example ? fs.readFileSync(`${dir}/${config.app.env_example}`, 'utf8') : null; } catch { return null; } };

async function withServices(ctx, specs, fn) {
  let svc = null;
  let out;
  try {
    svc = await provisionServices(specs, svcOpts(ctx));
    for (const h of [svc.postgres, svc.redis]) if (h) await h.bootstrap();
    out = await fn(svc);
  } catch (e) {
    out = res('fail', e instanceof InfraFault ? `the scratch services could not be provisioned: ${one(e.message)}` : `check crashed: ${one(e?.message)}`);
  } finally {
    if (svc) { try { await svc.stop(); } catch (e) { out = res('fail', `the scratch containers could not be removed: ${one(e?.message)}`); } }
  }
  return out;
}

// ---- C12 ----------------------------------------------------------------------------------------------------------------------
export async function c12Attempt(ctx, sha) {
  const { app } = ctx.config;
  if (!app.services.postgres) return res('skip', 'app.services has no postgres; there is no database to migrate');
  if (!app.migrate) return res('fail', 'app.migrate is not set but app.services.postgres is');
  const wt = await ctx.worktree(sha);
  try {
    const env = allowEnv(envFile(wt.dir, ctx.config));
    if (app.setup) { const r = await runCmd(app.setup, { cwd: wt.dir, env, timeoutS: 900 }); if (r.code !== 0 || r.timedOut) return res('fail', cmdFail('app.setup', r)); }
    return await withServices(ctx, { postgres: app.services.postgres }, async (svc) => {
      const ph = resolvePhase(app.migrate, { handles: handlesFor(svc) }); // owner URL only; migrate never gets the app role's
      for (const n of [1, 2]) {
        const r = await runCmd(ph.argv, { cwd: wt.dir, env: { ...env, ...ph.env }, timeoutS: 600 });
        if (r.code !== 0 || r.timedOut) {
          const ext = EXT_RE.test(r.tail || '') ? ' (it may create an extension that is not listed in app.services.postgres.extensions)' : '';
          return res('fail', `${n === 1 ? 'app.migrate failed on an empty database' : 'app.migrate is not idempotent: the second run failed'}: ${cmdFail('app.migrate', r)}${ext}`);
        }
      }
      return res('pass', 'app.migrate ran twice against a scratch database without error');
    });
  } finally { wt.remove(); }
}

// ---- C14 ----------------------------------------------------------------------------------------------------------------------
const freePort = () => new Promise((ok, bad) => { const s = net.createServer(); s.on('error', bad); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
export async function c14Attempt(ctx, sha) {
  const { app } = ctx.config;
  let plan;
  try { plan = infraPlan(ctx.config); } catch (e) { return res('fail', `the app plan is unusable: ${one(e.message)}`); }
  if (!Array.isArray(app.processes)) return res('fail', 'app.services needs app.processes (a legacy app.start cannot be given service URLs)');
  const wt = await ctx.worktree(sha);
  const running = new Map();
  let env;
  try {
    env = allowEnv(envFile(wt.dir, ctx.config));
    if (app.setup) { const r = await runCmd(app.setup, { cwd: wt.dir, env, timeoutS: 900 }); if (r.code !== 0 || r.timedOut) return res('fail', cmdFail('app.setup', r)); }
    return await withServices(ctx, app.services, async (svc) => {
      const handles = handlesFor(svc);
      if (plan.migrate) {
        const ph = resolvePhase(plan.migrate, { handles });
        const r = await runCmd(ph.argv, { cwd: wt.dir, env: { ...env, ...ph.env }, timeoutS: 600 });
        if (r.code !== 0 || r.timedOut) return res('fail', cmdFail('app.migrate', r));
      }
      if (plan.seed) {
        const ph = resolvePhase(plan.seed, { handles });
        const r = await runCmd(ph.argv, { cwd: wt.dir, env: { ...env, ...ph.env }, timeoutS: 600 });
        if (r.code !== 0 || r.timedOut) return res('fail', cmdFail('app.seed', r));
      }
      const alloc = ctx.allocatePort ?? freePort;
      const ports = { processes: {}, services: Object.fromEntries(Object.entries(svc).map(([n, h]) => [n, h.port])) };
      for (const p of plan.processes) ports.processes[p.name] = await alloc();
      const rt = { ports, handles: { postgres: handles.postgres && { app_url: handles.postgres.app_url }, redis: handles.redis } };
      let failure = null;
      try {
        for (const name of startOrder(plan.processes)) {
          const p = plan.processes.find((x) => x.name === name);
          const port = ports.processes[name];
          if (await portInUse(port, '127.0.0.1')) return res('fail', `port ${port} for process "${name}" was already in use`);
          const h = startApp(resolveProcessStart(p, rt), { cwd: wt.dir, env: { ...env, PORT: String(port), ...resolveProcessEnv(p, rt) } });
          running.set(name, h);
          if (!(await waitReady(resolveProcessReady(p, rt), h))) {
            const tail = one(h.output().split('\n').slice(-3).join(' '), 160);
            failure = res('fail', `process "${name}" did not become ready within ${p.ready.timeout_s}s with providers stubbed and no credentials${tail ? ` (${tail})` : ''}`);
            break;
          }
        }
      } finally {
        for (const h of [...running.values()].reverse()) await stopApp(h, { stopArgv: null, cwd: wt.dir, env }).catch(() => {});
      }
      if (failure) return failure;
      for (const [n, port] of Object.entries(ports.processes)) if (await portInUse(port, '127.0.0.1')) return res('fail', `process "${n}" still listens on port ${port} after stop`);
      return res('pass', `all ${plan.processes.length} process${plan.processes.length > 1 ? 'es' : ''} became ready with the services and env_example only`);
    });
  } finally {
    for (const h of running.values()) await stopApp(h, { stopArgv: null, cwd: wt.dir, env }).catch(() => {});
    wt.remove();
  }
}
