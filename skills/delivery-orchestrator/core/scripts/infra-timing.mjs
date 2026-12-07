#!/usr/bin/env node
// Speed measurement for the Docker service lifecycle (phase 1c, Task 10). Times each phase of the verification lifecycle over N
// runs against a fixture app and prints the median and p95 per phase and per run.
//
//   node infra-timing.mjs <fixture-dir> [--runs N] [--json]
//
// <fixture-dir> holds .product/delivery.json with app.services and app.processes. Each run is a full lifecycle: provision,
// bootstrap, migrate, snapshot, then one scenario run (clone, redis restart, seed, ready = every process started and answering,
// as plain children without a sandbox: this measures Docker and the app, not the sandbox), then stop (processes, then services).
// It only creates containers labeled factory.run=<its own run id> and removes them in a finally. Needs the images present
// locally (`deliver prepare`). Exit: 0 done, 1 a run failed, 2 usage error, Docker unreachable or the fixture is missing.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseConfig, CONFIG_PATH } from './lib/config.mjs';
import { infraPlan, startOrder, resolveProcessEnv, resolveProcessStart, resolveProcessReady, resolvePhase } from './lib/infraplan.mjs';
import { provisionServices, sweepContainers, dockerCli } from './lib/services.mjs';
import * as proc from './lib/proc.mjs';

export const PHASES = ['provision', 'bootstrap', 'migrate', 'snapshot', 'clone', 'redis_restart', 'seed', 'ready', 'stop'];

export class UsageError extends Error {}

const sorted = (xs) => [...xs].sort((a, b) => a - b);
// Median and p95 (nearest rank) of a list of numbers; null for an empty list.
export function median(xs) {
  if (!xs.length) return null;
  const s = sorted(xs); const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
export function p95(xs) {
  if (!xs.length) return null;
  const s = sorted(xs);
  return s[Math.max(0, Math.ceil(0.95 * s.length) - 1)];
}
export const summarize = (xs) => ({ n: xs.length, median_ms: median(xs), p95_ms: p95(xs) });

export function parseArgs(argv) {
  const out = { dir: null, runs: 10, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') out.json = true;
    else if (a === '--runs') {
      const v = argv[++i];
      if (!/^\d+$/.test(v ?? '') || Number(v) < 1 || Number(v) > 200) throw new UsageError('--runs needs an integer from 1 to 200');
      out.runs = Number(v);
    } else if (a.startsWith('-')) throw new UsageError(`unknown flag ${a}`);
    else if (out.dir === null) out.dir = a;
    else throw new UsageError('only one fixture directory is allowed');
  }
  if (!out.dir) throw new UsageError('usage: infra-timing.mjs <fixture-dir> [--runs N] [--json]');
  return out;
}

const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.once('error', reject);
  srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
});

const baseEnv = () => Object.fromEntries(['PATH', 'HOME', 'TMPDIR'].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));

// One full lifecycle; returns { phase: ms }. Everything it started is removed in the finally.
async function oneRun({ dir, plan, config, docker, deps }) {
  const t = {};
  const timed = async (name, fn) => { const t0 = deps.now(); try { return await fn(); } finally { t[name] = deps.now() - t0; } };
  const runId = `t-${crypto.randomBytes(8).toString('hex')}`;
  let handles = null; const started = [];
  try {
    handles = await timed('provision', () => deps.provision(config.app.services, { runId, docker }));
    await timed('bootstrap', async () => { for (const h of Object.values(handles)) await h.bootstrap(); });
    const hs = () => ({ ...(handles.postgres ? { postgres: { owner_url: handles.postgres.ownerUrl, app_url: handles.postgres.appUrl } } : {}), ...(handles.redis ? { redis: { url: handles.redis.url } } : {}) });
    const phase = async (p, name) => {
      const ph = resolvePhase(p, { handles: hs() });
      const r = await deps.runCapture(ph.argv, { cwd: dir, env: { ...baseEnv(), ...ph.env }, timeoutS: 300 });
      if (r.code !== 0) throw new Error(`${name} failed (code ${r.code}${r.timedOut ? ', timed out' : ''})`);
    };
    if (plan.migrate) await timed('migrate', () => phase(plan.migrate, 'migrate')); else t.migrate = 0;
    if (handles.postgres) {
      await timed('snapshot', () => handles.postgres.snapshotTemplate());
      await timed('clone', async () => { await handles.postgres.cloneFromTemplate(); await handles.postgres.assertClean(); });
    }
    if (handles.redis) await timed('redis_restart', () => handles.redis.restart());
    if (plan.seed) await timed('seed', () => phase(plan.seed, 'seed')); else t.seed = 0;
    await timed('ready', async () => {
      const ports = { processes: {} };
      for (const p of plan.processes) ports.processes[p.name] = await deps.allocatePort();
      for (const name of startOrder(plan.processes)) {
        const p = plan.processes.find((x) => x.name === name);
        const ctx = { ports, handles: hs() };
        const h = deps.startApp(resolveProcessStart(p, ctx), { cwd: dir, env: { ...baseEnv(), ...resolveProcessEnv(p, ctx) } });
        started.push(h);
        if (!(await deps.waitReady(resolveProcessReady(p, ctx), h))) throw new Error(`process ${name} was not ready`);
      }
    });
  } finally {
    await timed('stop', async () => {
      for (const h of started.reverse()) await deps.stopApp(h).catch(() => {});
      try { await handles?.stop(); } finally { await sweepContainers({ docker, runId }); }
    });
  }
  return t;
}

// Returns { code, out, err }. deps are seams for tests: docker, provision, runCapture, startApp, waitReady, stopApp, allocatePort, now.
export async function main(argv, deps = {}) {
  const d = { docker: dockerCli, provision: provisionServices, runCapture: proc.runCapture, startApp: proc.startApp, waitReady: proc.waitReady, stopApp: proc.stopApp, allocatePort: freePort, now: () => performance.now(), ...deps };
  let args;
  try { args = parseArgs(argv); } catch (e) { return { code: 2, out: '', err: `${e.message}\n` }; }
  const dir = path.resolve(args.dir);
  const file = path.join(dir, CONFIG_PATH);
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return { code: 2, out: '', err: `fixture not usable: cannot read ${file} (${e.code ?? e.message})\n` }; }
  const { config, errors } = parseConfig(raw);
  if (errors.length) return { code: 2, out: '', err: `fixture config is invalid: ${errors.join('; ')}\n` };
  let plan;
  try { plan = infraPlan(config); } catch (e) { return { code: 2, out: '', err: `fixture config is not usable: ${e.message}\n` }; }
  if (!Array.isArray(config.app.processes) || !config.app.services) return { code: 2, out: '', err: 'fixture needs app.services and app.processes\n' };
  let v = null;
  try { v = await d.docker(['version', '--format', '{{.Server.Version}}'], {}); } catch { v = null; }
  if (v?.code !== 0) return { code: 2, out: '', err: 'Docker is not reachable (docker version failed); start Docker and run again\n' };

  const samples = Object.fromEntries([...PHASES, 'total'].map((p) => [p, []]));
  for (let i = 0; i < args.runs; i++) {
    let t;
    try { t = await oneRun({ dir, plan, config, docker: d.docker, deps: d }); } catch (e) { return { code: 1, out: '', err: `run ${i + 1} failed: ${e.message}\n` }; }
    for (const p of PHASES) if (t[p] !== undefined) samples[p].push(t[p]);
    samples.total.push(PHASES.reduce((a, p) => a + (t[p] ?? 0), 0));
  }
  const result = Object.fromEntries(Object.entries(samples).map(([k, xs]) => [k, summarize(xs)]));
  if (args.json) return { code: 0, out: `${JSON.stringify({ runs: args.runs, phases: result }, null, 2)}\n`, err: '' };
  const f = (n) => (n === null ? '-' : n.toFixed(0)).padStart(9);
  const lines = [`phase          median ms    p95 ms   (runs: ${args.runs})`, ...Object.entries(result).map(([k, s]) => `${k.padEnd(14)}${f(s.median_ms)}${f(s.p95_ms)}`)];
  return { code: 0, out: `${lines.join('\n')}\n`, err: '' };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const r = await main(process.argv.slice(2));
  process.stdout.write(r.out); process.stderr.write(r.err);
  process.exitCode = r.code;
}
