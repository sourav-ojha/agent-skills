#!/usr/bin/env node
// project adopt helper CLI. Zero dependencies (Node 20+). Deterministic: it inventories an existing repo, drafts a config, extracts
// the rule list, runs the static readiness checks and, on `finish`, validates what the agent wrote (rules.json, skills.json,
// project.md) and writes the report. It never interprets prose; repo text is data, quoted in the report and never obeyed.
// Writes only <repo>/.factory-adopt/ (through adoptfs confineOut/writeOut), plus the metadata-only run log inside it.
// Exit codes: 0 ok, 1 error or failed validation (finish then writes only the report's problem list), 2 usage.
// `--check` writes nothing: it compares the committed profile on origin/<base> with the repo (lib/adoptcheck.mjs); exit 0 clean,
// 1 when part of the check could not run, 2 on drift.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { logEvent, runId } from './lib/runlog.mjs';
import { confineOut, writeOut, readText } from './lib/adoptfs.mjs';
import { inventory } from './lib/adoptinv.mjs';
import { draftConfig } from './lib/adoptdraft.mjs';
import { extractRules, validateRules } from './lib/adoptrules.mjs';
import { validateSkillMap, lintProfile, sourceHashes, redactSecrets, hasSecret, fmFileLine, fmFileProblem } from './lib/adoptprofile.mjs';
import { makeCtx, staticReadiness } from './lib/readiness.mjs';
import { diffLines } from './lib/configedit.mjs';
import { gateKeys } from './lib/configcmd.mjs';
import { SCHEMA } from './lib/configschema.mjs';
import { CONFIG_PATH } from './lib/config.mjs';
import { renderReport } from './lib/adoptreport.mjs';
import { driftCheck, committedHash, treeBlob, PROFILE_PATH, PROFILE_MAX_BYTES } from './lib/adoptcheck.mjs';

const DEFAULT_OUT = '.factory-adopt';
const AGENT_FILES = ['rules.json', 'skills.json', 'project.md'];
// Written by every run: the out folder's own device and inode. A folder the repository shipped (or a copy of an adopted checkout)
// has another identity, so agent files in it are not trusted as this agent's work.
const MARKER = '.adopt-run.json';
const PROBLEM_CAP = 50;
const USAGE = `project adopt helper
usage: node adopt.mjs <repo-dir> [--out .factory-adopt] [--base <branch>] [--repo <owner/name>] [--fresh] [--json]
       node adopt.mjs finish <repo-dir> [--out .factory-adopt] [--base <branch>] [--repo <owner/name>] [--json]
       node adopt.mjs <repo-dir> --check [--base <branch>] [--json]

  <repo-dir>   inventory, draft config, rule and skill skeletons, static readiness. Writes inventory.json, delivery.json,
               rules.skeleton.json, skills.skeleton.json, readiness.static.json and REPORT.md under --out (which must be
               .factory-adopt or a folder inside it). Agent-written rules.json, skills.json and project.md are kept;
               --fresh removes them. Nothing outside --out is written; the live config is never touched.
  finish       validates rules.json (Classified[]), skills.json (SkillDecision[]) and project.md, then rewrites the outputs,
               prepends the source hashes to project.md and writes the full REPORT.md. On any problem it writes only the
               report's problem list and exits 1.
  --check      compares the committed .factory/project.md on origin/<base> with the repo now: rule documents changed or removed
               since its source hashes, scripts its Commands name that package.json no longer has, CI jobs it does not name.
               Prints the drift list. Exits 0 when there is no drift (or no profile, with a message), 1 when the check is
               incomplete (part of it could not run; the problems say which), 2 when there is drift. Writes nothing.

agent steps after the first run:
  1. rules.json: an array of {id, class: mechanical|scenario-checkable|judgement, reason, gate?: {kind: eslint|grep|test|other,
     file, summary}} using the ids in rules.skeleton.json; mechanical rules need a gate. Rules you leave out are listed.
  2. skills.json: an array of {name, decision: use|leave alone, role?: builder aid|reviewer|migration check, reason}, one per
     skill in skills.skeleton.json.
  3. project.md: at most 200 lines, the fixed ## headings Commands, Layout, Layering rules, Security invariants, Conventions,
     Docs to read, Local skills, in that order. Every statement ends with a [file:line] cite or inferred: <reason>.
     Write files with their directory (src/client.ts, not client.ts). Do not cite hostnames or write bare hosts or URLs.
     No secrets, no values from .env files.
  4. node adopt.mjs finish <repo-dir>`;

const BOOLEAN_FLAGS = new Set(['json', 'fresh', 'help', 'check']); // never take a value
const VALUE_FLAGS = new Set(['out', 'base', 'repo']);

function parseArgs(argv) {
  const pos = []; const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h') flags.help = true;
    else if (a.startsWith('--') && BOOLEAN_FLAGS.has(a.slice(2))) flags[a.slice(2)] = true;
    else if (a.startsWith('--') && VALUE_FLAGS.has(a.slice(2))) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) die(`${a} needs a value`, 2);
      flags[a.slice(2)] = next; i++;
    } else if (a.startsWith('-')) die(`unknown flag ${flat(a, 40)}`, 2);
    else pos.push(a);
  }
  return { pos, flags };
}

function die(msg, code = 1) {
  console.error(`adopt: ${msg}`);
  process.exit(code);
}
const flat = (s, n = 200) => { const t = String(s).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n)}...` : t; };

// git with the target repo's own hooks and fsmonitor disabled, a minimal environment, and no walking above the repo.
function safeGit(root, { raw = false, bytes = false } = {}) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_CEILING_DIRECTORIES: path.dirname(root) };
  return (...a) => {
    const r = spawnSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...a], { cwd: root, encoding: bytes ? 'buffer' : 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024, env: bytes ? { ...env, GIT_NO_REPLACE_OBJECTS: '1' } : env });
    if (bytes) return { code: r.error || r.signal ? 1 : r.status ?? 1, out: Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.alloc(0) };
    return { code: r.status ?? 1, out: raw ? (r.stdout || '') : (r.stdout || '').trim(), err: (r.stderr || '').trim() };
  };
}
const ghIn = (root) => (...a) => {
  const r = spawnSync('gh', a, { cwd: root, encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: '1' } });
  return { code: r.status ?? 1, out: (r.stdout || '').trim(), err: (r.stderr || r.error?.message || '').trim() };
};

const validRef = (s) => typeof s === 'string' && /^[A-Za-z0-9._/-]{1,200}$/.test(s) && !s.startsWith('-') && !s.includes('..') && !s.endsWith('/') && !s.endsWith('.lock');
const validRepo = (s) => typeof s === 'string' && /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(s);

// Repo-derived data for JSON outputs: every string redacted (sha256/commit values are our own hashes and are kept).
const KEEP = new Set(['sha256', 'commit']);
function scrub(v, key) {
  if (typeof v === 'string') return KEEP.has(key) ? v : redactSecrets(v);
  if (Array.isArray(v)) return v.map((x) => scrub(x));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrub(x, k)]));
  return v;
}
const json = (v) => `${JSON.stringify(v, null, 2)}\n`;
// Truncate only text that was already redacted (a cut can shorten a token below the secret patterns' length).
const trunc = (s, n) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n)}...` : t; };

// ---- main ----------------------------------------------------------------------------------------------------------
const t0 = Date.now();
const { pos, flags } = parseArgs(process.argv.slice(2));
if (flags.help) { console.log(USAGE); process.exit(0); }
let cmd = 'run';
if (pos[0] === 'finish') { cmd = 'finish'; pos.shift(); }
if (pos.length !== 1) die(`expected one repo directory\n${USAGE}`, 2);
if (flags.fresh && cmd === 'finish') die('--fresh applies to the first run only', 2);
if (flags.check && (cmd === 'finish' || flags.fresh || flags.out !== undefined || flags.repo !== undefined)) die('--check takes only <repo-dir>, --base and --json', 2);

let root;
try { root = fs.realpathSync(path.resolve(pos[0])); if (!fs.statSync(root).isDirectory()) throw new Error('not a directory'); } catch (e) { die(`repo directory ${flat(pos[0])}: ${e.code || e.message}`); }
const defaultBase = (git) => { const r = git('symbolic-ref', '--short', 'refs/remotes/origin/HEAD'); const b = r.code === 0 ? r.out.replace(/^origin\//, '') : ''; return validRef(b) ? b : 'main'; };

// ---- --check: read-only drift report (no out folder, no run log) ----
if (flags.check) {
  if (flags.base !== undefined && !validRef(flags.base)) die('--base is not a valid branch name', 2);
  const checkBase = flags.base ?? defaultBase(safeGit(root)); // trimmed git is fine for a branch name
  // untrimmed for blob and tree reads (a trimmed blob would hash differently), bytes for the hashed blobs
  const d = driftCheck({ git: safeGit(root, { raw: true }), gitBytes: safeGit(root, { bytes: true }), base: checkBase, root });
  // driftCheck details are already redacted and flattened; redacted and flattened again here (defence in depth).
  const say = (s, n = 300) => flat(redactSecrets(String(s)), n);
  const doc = { profile: d.profile, base: say(checkBase, 200), drift: d.drift.map((x) => ({ kind: x.kind, detail: say(x.detail) })), problems: d.problems.map((p) => say(p)) };
  // Exit: 2 when there is drift (even if part of the check could not run); else 1 when anything could not be checked (an unreadable
  // profile, or a partial check: the problems say what was skipped); else 0 (clean, or no profile at all).
  const incomplete = doc.problems.length > 0;
  doc.complete = !incomplete;
  if (flags.json) console.log(JSON.stringify(doc, null, 2));
  else {
    for (const p of doc.problems) console.error(`adopt: ${p}`);
    if (!d.profile) { if (!incomplete) console.log(`adopt: no project profile (${PROFILE_PATH}) on origin/${doc.base}; nothing to check`); }
    else if (!doc.drift.length) console.log(incomplete ? `adopt: ${PROFILE_PATH} on origin/${doc.base}: check incomplete (see above); nothing found in the parts that were checked` : `adopt: ${PROFILE_PATH} on origin/${doc.base}: no drift`);
    else {
      console.log(`adopt: ${PROFILE_PATH} on origin/${doc.base}: ${doc.drift.length} drift item${doc.drift.length === 1 ? '' : 's'}${incomplete ? ' (check incomplete, see above)' : ''}; re-run adopt and finish to refresh it`);
      for (const x of doc.drift) console.log(`  - ${x.kind}: ${x.detail}`);
    }
  }
  process.exit(d.drift.length ? 2 : incomplete ? 1 : 0);
}

const outArg = flags.out ?? DEFAULT_OUT;
if (!/^[A-Za-z0-9._/-]{1,200}$/.test(outArg)) die('--out must be a plain relative path inside .factory-adopt');
let outDir;
try { outDir = confineOut(root, outArg); } catch (e) { die(flat(e.message)); }
const outRel = path.relative(root, outDir).split(path.sep).join('/');
if (flags.repo !== undefined && !validRepo(flags.repo)) die('--repo must be <owner>/<name>', 2);
if (flags.base !== undefined && !validRef(flags.base)) die('--base is not a valid branch name', 2);

const git = safeGit(root);
const rawGit = safeGit(root, { raw: true });
const bytesGit = safeGit(root, { bytes: true });
const gh = ghIn(root);
let base = flags.base;
if (!base) base = defaultBase(git);

let logDir = null;
process.on('exit', (code) => { if (logDir) logEvent(logDir, 'delivery-orchestrator', runId('adopt', new Date().toISOString().slice(0, 10)), { event: `adopt-${cmd}`, ok: code === 0, ms: Date.now() - t0 }); });

// Live config, read the same safe way as the repo (no symlinks, size-capped). -> { exists, doc?, error? }
function readLive() {
  const r = readText(root, CONFIG_PATH, { maxBytes: 65536 });
  if (!r.ok) return /ENOENT|ENOTDIR/.test(r.reason) ? { exists: false } : { exists: true, error: r.reason };
  try { const doc = JSON.parse(r.text); return doc && typeof doc === 'object' && !Array.isArray(doc) ? { exists: true, doc } : { exists: true, error: 'not a JSON object' }; } catch { return { exists: true, error: 'not valid JSON' }; }
}

// ---- out folder identity (M5) and provenance (I2) ----
const idOf = (st) => ({ dev: String(st.dev), ino: String(st.ino) });
let outId = null; // recorded after the folder exists and was confined; every later write and unlink checks it
function checkOut() {
  let st;
  try { st = fs.lstatSync(outDir, { bigint: true }); } catch (e) { die(`${outRel} disappeared while adopt ran: ${e.code || e.message}`); }
  let real = null;
  try { real = fs.realpathSync(outDir); } catch { /* reported below */ }
  const id = idOf(st);
  if (real !== outDir || !st.isDirectory() || (outId && (id.dev !== outId.dev || id.ino !== outId.ino))) die(`${outRel} was replaced or redirected while adopt ran; refusing to write`);
  return id;
}
// Files under the out folder that git tracks: adopt output must never be repository content. Case-insensitive (`.Factory-Adopt/`
// checks out onto `.factory-adopt` on macOS). Inside a work tree, an ls-files failure counts as tracked (fail closed).
function trackedOut() {
  const r = git('ls-files', '-z', '--', `:(icase)${outRel}`);
  if (r.code === 0) return { files: r.out.split('\0').filter(Boolean) };
  const inside = git('rev-parse', '--is-inside-work-tree');
  return inside.code === 0 && inside.out === 'true' ? { files: [], error: flat(r.err || `exit ${r.code}`, 120) } : { files: [] };
}
// True when the marker names this very folder (same device and inode), i.e. an adopt run created or adopted it here.
function markerValid() {
  let st;
  try { st = fs.lstatSync(outDir, { bigint: true }); } catch { return false; }
  const r = readText(root, `${outRel}/${MARKER}`, { maxBytes: 4096 });
  if (!r.ok) return false;
  try { const m = JSON.parse(r.text); const id = idOf(st); return m && m.dev === id.dev && m.ino === id.ino; } catch { return false; }
}
const presentAgentFiles = () => AGENT_FILES.filter((f) => { try { fs.lstatSync(path.join(outDir, f)); return true; } catch { return false; } });
function refuseShipped() {
  const { files: tracked, error } = trackedOut();
  if (error) die(`cannot tell whether git tracks files under ${outRel}/ (git ls-files failed: ${error}); fix the repository (for example a damaged .git/index) and run adopt again`);
  if (tracked.length) die(`the repository tracks files under ${outRel}/ (${tracked.slice(0, 5).map((f) => flat(f, 80)).join(', ')}${tracked.length > 5 ? ', ...' : ''}); adopt output must not be repository content. Remove it from git and from the folder, then run adopt again`);
}

// Strings in the draft that redaction would change look like secrets (a token-shaped directory name in hold_paths): that key or list
// item is dropped and reported, never written and never fatal. Cites follow the renumbered list items.
const leafs = (v) => (typeof v === 'string' ? [v] : Array.isArray(v) ? v.flatMap(leafs) : v && typeof v === 'object' ? [...Object.keys(v), ...Object.values(v).flatMap(leafs)] : []);
const secretish = (v) => leafs(v).some((x) => redactSecrets(x) !== x || hasSecret(x));
function dropSecretish(draft) {
  const doc = draft.doc;
  const drop = (key) => { draft.dropped.push({ key, why: 'the value looks like a secret (a token-shaped name); not written, add it by hand if it is real' }); delete draft.cites[key]; };
  for (const list of ['hold_paths', 'local_checks']) {
    if (!Array.isArray(doc[list])) continue;
    const keep = [];
    const cites = {};
    doc[list].forEach((x, i) => {
      if (secretish(x)) { drop(`${list}[${i}]`); return; }
      if (draft.cites[`${list}[${i}]`] !== undefined) cites[`${list}[${keep.length}]`] = draft.cites[`${list}[${i}]`];
      delete draft.cites[`${list}[${i}]`];
      keep.push(x);
    });
    doc[list] = keep;
    Object.assign(draft.cites, cites);
  }
  for (const [k, v] of Object.entries(doc)) {
    if (k === 'hold_paths' || k === 'local_checks') continue;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const [k2, v2] of Object.entries(v)) {
        if (v2 && typeof v2 === 'object' && !Array.isArray(v2) && k === 'app' && k2 === 'services') { for (const k3 of Object.keys(v2)) if (secretish([k3, v2[k3]])) { delete v2[k3]; drop(`app.services.${k3}`); } continue; }
        if (secretish([k2, v2])) { delete v[k2]; drop(`${k}.${k2}`); }
      }
    } else if (secretish([k, v])) { delete doc[k]; drop(k); }
  }
}

// Front matter names: only names the profile lint accepts are written (fmFileProblem agrees with it by construction); any other name
// (non-ASCII, control characters, quotes, instruction-like words, too long) is reported with its reason, so finish can always pass.
const fmOk = (f) => fmFileProblem(f) === null;

async function analyse() {
  const inv = { ...inventory(root), root: '.' };
  const draft = await draftConfig(inv, { gh, repo: flags.repo, base });
  dropSecretish(draft);
  for (const f of inv.ruleDocs) {
    const why = fmFileProblem(f);
    if (why) draft.unsupported.push(`rule document ${JSON.stringify(f)}: ${why}, so it is not recorded in the profile's source hashes (a change to it will not show as drift); rename it`);
  }
  const rules = extractRules(root, inv.ruleDocs);
  const ctx = makeCtx({ root, config: null, base, git, gh, repo: flags.repo });
  ctx.draft = draft.doc;
  const readiness = await staticReadiness(ctx, { inventory: inv });
  const live = readLive();
  if (live.doc) {
    const entries = SCHEMA.filter((e) => e.file === 'project');
    live.diff = diffLines(live.doc, draft.doc);
    live.loosens = gateKeys(entries, live.doc, draft.doc, {}, 'project');
    live.looser = gateKeys(entries, draft.doc, live.doc, {}, 'project');
  }
  return { inv, draft, rules, readiness, live };
}

// The deterministic outputs (everything but the agent files and the report).
function baseOutputs(a) {
  const { inv, draft, rules, readiness } = a;
  return {
    'inventory.json': json(scrub(inv)),
    'delivery.json': json(draft.doc),
    'rules.skeleton.json': json(scrub({
      how: 'Write rules.json: an array of {id, class, reason, gate?}, one per rule you classify. class is mechanical, scenario-checkable or judgement; mechanical needs gate {kind: eslint|grep|test|other, file, summary}. Rules left out are listed in the report.',
      rules: rules.rules.map((r) => ({ id: r.id, file: r.file, line: r.line, text: trunc(redactSecrets(r.text), 300) })),
      skipped: rules.skipped,
    })),
    'skills.skeleton.json': json(scrub({
      how: 'Write skills.json: an array of {name, decision, role?, reason}, one per skill. decision is use or leave alone; use needs role builder aid, reviewer or migration check.',
      skills: inv.localSkills.map((s) => ({ name: s.name, file: s.file, description: trunc(redactSecrets(s.description), 300), decision: null, role: null, reason: '' })),
    })),
    'readiness.static.json': json(scrub(readiness)),
  };
}

// Confine again right before writing (the folder may have been swapped since the first check), refuse any secret shape, record the
// folder's identity, remove the agent files for --fresh, then write each file after re-checking that identity. The marker is
// rewritten each time so it always names this folder.
function writeAll(files, { fresh = false } = {}) {
  if (process.env.ADOPT_TEST_ABORT === 'before-write') die('test seam: stopped before the first write'); // tests: nothing may change before this point
  for (const [n, t] of Object.entries(files)) if (hasSecret(t)) die(`refusing to write ${n}: it would contain a secret-shaped string`);
  try { fs.mkdirSync(outDir, { recursive: true }); outDir = confineOut(root, outArg); } catch (e) { die(flat(e.message)); }
  outId = checkOut();
  logDir = outDir;
  if (fresh) {
    for (const f of AGENT_FILES) {
      const p = path.join(outDir, f);
      checkOut();
      try { if (fs.lstatSync(p).isDirectory()) die(`${f} in ${outRel} is a directory; remove it by hand`); fs.unlinkSync(p); } catch (e) { if (e.code !== 'ENOENT') die(`cannot remove ${f}: ${flat(e.message)}`); }
    }
  }
  const all = { ...files, [MARKER]: json({ note: 'written by adopt; names this folder so agent files can be told apart from repository content', ...outId }) };
  for (const [n, t] of Object.entries(all)) { checkOut(); try { writeOut(outDir, n, t); } catch (e) { die(`cannot write ${n}: ${flat(e.message)}`); } }
}

const FM_END = /^---\n[\s\S]*?\n---\n/;
function frontMatter(h) {
  const docs = h.docs.filter((d) => fmOk(d.file));
  const skipped = h.skipped.filter((d) => fmOk(d.file));
  const l = ['---', `commit: ${h.commit ?? 'null'}`];
  l.push(docs.length ? 'docs:' : 'docs: []');
  for (const d of docs) l.push(fmFileLine(d.file), `    sha256: ${d.sha256}`);
  l.push(skipped.length ? 'skipped:' : 'skipped: []');
  for (const s of skipped) l.push(fmFileLine(s.file), `    reason: ${String(s.reason).replace(/[^A-Za-z0-9 :._()/-]+/g, ' ').trim().slice(0, 80) || 'unreadable'}`);
  l.push('---', '');
  return l.join('\n');
}

const readAgent = (name, problems) => {
  const r = readText(root, `${outRel}/${name}`, { maxBytes: 262144 });
  if (!r.ok) { problems.push(/ENOENT/.test(r.reason) ? `${name} is missing: write it in ${outRel} (see USAGE)` : `${name} cannot be read: ${r.reason}`); return null; }
  return r.text;
};
const readAgentJson = (name, problems) => {
  const t = readAgent(name, problems);
  if (t === null) return null;
  try { return JSON.parse(t); } catch (e) { problems.push(`${name} is not valid JSON: ${flat(e.message, 120)}`); return null; }
};

async function runDefault() {
  refuseShipped();
  const present = presentAgentFiles();
  if (present.length && !flags.fresh && !markerValid()) die(`${present.join(', ')} in ${outRel} were not written after an adopt run in this folder; they may come from the repository or another checkout. Remove them, or run again with --fresh to delete them`);
  const a = await analyse();
  const files = baseOutputs(a);
  files['REPORT.md'] = renderReport({ stage: 'draft', out: outRel, inventory: a.inv, draft: a.draft, rules: a.rules, readiness: a.readiness, live: a.live });
  writeAll(files, { fresh: flags.fresh });
  const steps = [
    `classify the rules in ${outRel}/rules.skeleton.json into ${outRel}/rules.json`,
    `decide each skill in ${outRel}/skills.skeleton.json into ${outRel}/skills.json`,
    `write ${outRel}/project.md (fixed headings; cite [file:line] or inferred: <reason>; files with their directory, e.g. src/client.ts; no hostnames)`,
    `node adopt.mjs finish <repo-dir>${outRel === DEFAULT_OUT ? '' : ` --out ${outRel}`}`,
  ];
  if (flags.json) console.log(JSON.stringify({ out: outRel, written: Object.keys(files), rules: a.rules.rules.length, skills: a.inv.localSkills.length, imperatives: a.rules.imperatives.length, steps }, null, 2));
  else {
    console.log(`adopt: wrote ${Object.keys(files).join(', ')} to ${outRel}`);
    console.log(`  ${a.rules.rules.length} rules, ${a.inv.localSkills.length} local skills, ${a.rules.imperatives.length} quoted imperatives; see ${outRel}/REPORT.md`);
    console.log('remaining agent steps:');
    steps.forEach((s, i) => console.log(`  ${i + 1}. ${s}`));
  }
}

async function runFinish() {
  try { const st = fs.lstatSync(outDir); if (!st.isDirectory()) throw new Error('not a directory'); } catch { die(`${outRel} does not exist: run "node adopt.mjs <repo-dir>" first`); }
  refuseShipped();
  if (!markerValid()) die(`no adopt run is recorded in this ${outRel} (missing marker, or the folder was copied from elsewhere): run "node adopt.mjs <repo-dir>" first, with --fresh if it holds agent files you did not write`);
  const problems = [];
  const classified = readAgentJson('rules.json', problems);
  const decisions = readAgentJson('skills.json', problems);
  const profileRaw = readAgent('project.md', problems);
  const a = await analyse();
  if (classified !== null) { const v = validateRules(root, a.rules.rules, classified); for (const p of v.problems) problems.push(`rules.json: ${p}`); a.unclassified = v.unclassified; }
  if (decisions !== null) for (const p of validateSkillMap(a.inv.localSkills, decisions).problems) problems.push(`skills.json: ${p}`);
  let profile = null;
  let inferred = [];
  const notes = []; // advisory: printed as warnings and listed under "Decisions for a person"; never a problem
  if (profileRaw !== null) {
    const body = profileRaw.replace(/^﻿/, '').replace(/\r\n?/g, '\n').replace(FM_END, '');
    const c = git('rev-parse', '--verify', 'HEAD^{commit}');
    const commit = c.code === 0 && /^[0-9a-f]{40,64}$/.test(c.out) ? c.out : null;
    // With a commit, each rule document is hashed as committed at HEAD (the bytes that reach origin, which the drift check reads);
    // one with uncommitted edits, or not committed at all, is skipped with that reason rather than hashed from the worktree.
    const hashOf = commit ? (file) => {
      const st = git('status', '--porcelain', '-z', '--', `:(literal)${file}`);
      if (st.code !== 0) return { ok: false, reason: 'git status failed' };
      if (st.out) return { ok: false, reason: st.out.startsWith('??') ? 'not committed' : 'uncommitted changes' };
      const h = committedHash(rawGit, bytesGit, 'HEAD', file);
      return h.ok ? h : { ok: false, reason: h.reason === 'path_missing' ? 'not committed' : 'cannot read the committed copy' };
    } : undefined;
    const hashes = sourceHashes(root, a.inv.ruleDocs, commit, { hashOf });
    const fm = frontMatter(hashes);
    // N1: a document finish did not hash is never tracked by the drift check; say so.
    for (const s of hashes.skipped) if (fmOk(s.file) && /^(?:uncommitted changes|not committed)$/.test(s.reason)) notes.push(`${s.file} not hashed (${s.reason}): commit it and run finish again, or its later changes will not show as drift`);
    // N3: the drift check reads origin/<base>; warn when the hashed copies or HEAD are not there yet (advisory, the drift would be real).
    if (commit) {
      const ob = `refs/remotes/origin/${base}`;
      if (git('rev-parse', '--verify', '--quiet', `${ob}^{commit}`).code === 0) {
        for (const d of hashes.docs) {
          if (!fmOk(d.file)) continue;
          const h = treeBlob(rawGit, 'HEAD', d.file);
          const o = treeBlob(rawGit, ob, d.file);
          if (h.ok && !(o.ok && o.oid === h.oid)) notes.push(`${d.file} differs from origin/${base}: merge it with the profile or --check will report drift`);
        }
        if (git('merge-base', '--is-ancestor', 'HEAD', ob).code !== 0) notes.push(`HEAD is not on origin/${base}: if this branch is squash-merged, the scripts and CI baseline will be missing`);
      }
    }
    const fmLines = fm.split('\n').length - 1;
    profile = fm + body;
    const lint = lintProfile(profile, { rules: a.rules.rules, domains: [] });
    for (const p of lint.problems) problems.push(`project.md ${p.line === 0 ? '' : p.line <= fmLines ? '(generated front matter) ' : `line ${p.line - fmLines}: `}${p.why}`);
    // The factory injects at most PROFILE_MAX_BYTES of body and cuts the rest (dropping the last sections), so refuse it here.
    const bodyBytes = Buffer.byteLength(body.replace(/\n+$/, ''));
    if (bodyBytes > PROFILE_MAX_BYTES) problems.push(`project.md: profile body is ${bodyBytes} bytes (max ${PROFILE_MAX_BYTES}; the factory cuts it)`);
    inferred = body.split('\n').filter((l) => /\binferred:/.test(l)).map((l) => l.trim());
  }
  if (problems.length) {
    writeAll({ 'REPORT.md': renderReport({ stage: 'failed', out: outRel, problems }) });
    for (const p of problems.slice(0, PROBLEM_CAP)) console.error(`adopt: ${flat(redactSecrets(p), 300)}`);
    if (problems.length > PROBLEM_CAP) console.error(`adopt: ... and ${problems.length - PROBLEM_CAP} more problems (see the report)`);
    die(`finish failed with ${problems.length} problem${problems.length === 1 ? '' : 's'}; see ${outRel}/REPORT.md`);
  }
  const files = baseOutputs(a);
  files['project.md'] = profile;
  files['REPORT.md'] = renderReport({ stage: 'finished', out: outRel, inventory: a.inv, draft: a.draft, rules: a.rules, readiness: a.readiness, live: a.live, validation: { unclassified: a.unclassified || [] }, inferred, notes });
  writeAll(files);
  for (const n of notes) console.error(`adopt: warning: ${flat(redactSecrets(n), 300)}`);
  if (flags.json) console.log(JSON.stringify({ out: outRel, written: Object.keys(files), unclassified: (a.unclassified || []).map((r) => r.id), warnings: notes.map((n) => flat(redactSecrets(n), 300)) }, null, 2));
  else console.log(`adopt: finish passed; wrote ${Object.keys(files).join(', ')} to ${outRel}. Review ${outRel}/REPORT.md, then run its accept commands.`);
}

await (cmd === 'finish' ? runFinish() : runDefault());
