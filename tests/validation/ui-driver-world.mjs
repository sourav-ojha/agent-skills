// Shared harness of the ui driver tests (ui-scenarios-driver*.test.mjs): a world whose features have a UI contract, app.ui, the
// real verifier for ui sets (factory-harness `ui`) and a current browser probe. Not a test file.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { world, readiness, fspec, BASE_CONFIG, good, freePort, SCRIPTS } from './factory-world.mjs';

const imp = (p) => import(pathToFileURL(path.join(SCRIPTS, p)).href);
const BR = await imp('lib/browser.mjs');
const SC = await imp('lib/scenarios.mjs');

export const BVER = '0.0.99'; // the browser tools version the harness checks the probe against (the real one is unpinned)
export const uspec = (id, title) => fspec(id, title).replace(/## HTTP contract[\s\S]*$/, '## UI contract\n\n- `/`\n- `/items/<id>`\n');
// The fake page cannot show a run token (no app persists data here), so the canary sits in an absence expectation (U6: a scenario
// without setup may carry it anywhere; a presence expectation bearing it would need the token on the page).
export const UI_STRINGS = ['Open the items page', 'items heading is shown', 'A row named', 'hidden-ui-zeta'];
export const UI_ONE = JSON.stringify({ scenarios: [
  { id: 'S-1', covers: ['AC-1', 'EC-1'], kind: 'ui', steps: ['Open the items page'], expect: ['The items heading is shown', { absent: 'A row named {{CANARY}}' }] },
] });
export const UI_TWO = JSON.stringify({ scenarios: [
  { id: 'S-1', covers: ['AC-1'], kind: 'ui', steps: ['Open the items page'], expect: ['The items heading is shown', { absent: 'A row named {{CANARY}}' }] },
  { id: 'S-2', covers: ['EC-1'], kind: 'ui', start: '/', steps: ['Open the items page'], expect: [{ absent: 'An error about hidden-ui-zeta' }] },
] });
// A scenario with setup against a stateful app (ui: STATEFUL_UI): the canary in setup and in a presence expectation, so the run token
// must reach the server (the persistence snapshot after the browser restart) and the final page (U40). The fake page cannot show the
// token unless the fake browser server POSTs the typed row (--submit) to the app, which keeps it in a file across app restarts.
export const UI_SETUP_STRINGS = ['Add a row named', 'Open the rows page', 'is listed on the page'];
export const UI_SETUP = JSON.stringify({ scenarios: [
  { id: 'S-1', covers: ['AC-1', 'EC-1'], kind: 'ui', start: '/', setup: ['Add a row named {{CANARY}}'], steps: ['Open the rows page'], expect: ['A row named {{CANARY}} is listed on the page'] },
] });
export const STATEFUL_UI = Object.freeze({ stateful: true, server: ['--submit'] });
// A saved browser probe that is current for this FACTORY_HOME and version: a fake tools tree, and every sha from browserShas().
export function proveBrowser(w) {
  const dir = BR.browserToolsDir(w.fhome, BVER);
  fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"fake-tools"}\n');
  const shas = BR.browserShas(w.fhome, { version: BVER });
  assert.equal(typeof shas.tools_manifest_sha256, 'string', 'the fake tools tree has a manifest');
  fs.mkdirSync(path.join(w.fhome, 'probes'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(BR.probeFile(w.fhome), JSON.stringify({ ts: new Date().toISOString(), mcp_version: BVER, ...shas, ok: true }), { mode: 0o600 });
}
export async function uworld(t, { reply = UI_ONE, ids = ['FEATURE-001'], evaluator = 'honest-pass', plan, app = {}, config = {}, probe = true, test: extraTest = {}, ui = {}, scenarios = true } = {}) {
  const port = await freePort();
  const cfg = { ...BASE_CONFIG, ...config, app: { start: ['node', 'app.mjs'], base_url: `http://127.0.0.1:${port}`, ready: { url: `http://127.0.0.1:${port}/` }, ui: { entry: '/' }, ...app } };
  const specs = Object.fromEntries(ids.map((id, i) => [id, `Items ${i + 1}`]));
  const w = world(t, { config: cfg, specs, fake: { author: Object.fromEntries(ids.map((id) => [id, reply])), evaluator, toolDelayMs: 20, plan: plan ?? Object.fromEntries(ids.map((id) => [id, [good(id)]])) },
    test: { ui: { port, ...ui }, browserVersion: BVER, ...extraTest } });
  for (const id of ids) fs.writeFileSync(path.join(w.work, `.product/features/${id}.md`), uspec(id, specs[id]));
  w.sh(w.work, 'add', '-A'); w.sh(w.work, 'commit', '-q', '-m', 'ui specs'); w.sh(w.work, 'push', '-q', 'origin', 'main');
  readiness(w);
  if (probe) proveBrowser(w);
  if (scenarios) { const s = w.factory(['scenarios']); assert.equal(s.code, 0, s.out + s.err); }
  return { ...w, port };
}
export const evalRuns = (w) => w.sessions().filter((s) => s.argv.includes('--mcp-config'));
export const canaryOf = (w, id = 'FEATURE-001') => w.inHome(() => SC.loadScenarios('o__r', id)).canary;
// Every regular file under `dir` (symlinks not followed), as [path, text].
export function filesUnder(dir) {
  const out = [];
  const walk = (d) => { let es; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of es) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.isFile()) { try { out.push([p, fs.readFileSync(p, 'latin1')]); } catch { /* unreadable */ } } } };
  walk(dir);
  return out;
}
export function runTokens(w, id = 'FEATURE-001') {
  return filesUnder(path.join(w.fhome, 'evidence', 'o__r', id)).filter(([p]) => p.endsWith('run.json')).map(([, t]) => JSON.parse(t).run_token);
}
export function noLeak(where, text, needles) { for (const n of needles) assert.ok(!String(text).includes(n), `${where} leaks ${n}`); }

