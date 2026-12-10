#!/usr/bin/env node
// skill-insights: read-only analysis of Claude Code or Antigravity CLI (agy) sessions. Zero dependencies. Never prints paths or message text.
// usage: node si.mjs <inventory|runs|report|export|runs-factory> [--host claude-code|antigravity] [--projects-dir D] [--skills-dir D ...] [--since YYYY-MM-DD] [--skill NAME] [--json]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseSession } from './lib/transcripts.mjs';
import { readConversations, workspaces } from './lib/agyio.mjs';
import { windows, inventory, dedupeSessions } from './lib/analyze.mjs';
import { parseRunLog, summarizeRuns } from './lib/runs.mjs';
import { joinTokens, coverage, latestPerFeature, attributeFeatures, stageSummary, route, assignAuthorSessions } from './lib/factory.mjs';
import { STAGES as STAGE_ORDER } from './lib/stages.mjs';
import { turnTokens } from './lib/stages.mjs';

const argv = process.argv.slice(2);
const cmd = argv[0];
const opt = { skillsDir: [] };
for (let i = 1; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--json') opt.json = true;
  else if (a === '--no-notes') opt.noNotes = true;
  else if (a === '--skills-dir') opt.skillsDir.push(argv[++i]);
  else if (a.startsWith('--')) opt[a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = argv[++i];
}
const die = (m) => { console.error(`si: ${m}`); process.exit(1); };
if (!['inventory', 'runs', 'report', 'export', 'runs-factory'].includes(cmd)) die('usage: si.mjs <inventory|runs|report|export|runs-factory> [--projects-dir D] [--skills-dir D ...] [--since YYYY-MM-DD] [--skill NAME] [--dir PROJECT] [--out FILE] [--no-notes] [--json]\n  runs-factory [--dir PROJECT | --repo OWNER/NAME] [--out FILE]   join <PROJECT>/.skill-runs/factory-runs.jsonl, or (driver mode) $FACTORY_HOME/records/<owner>__<repo>.jsonl, (latest per feature) to transcript tokens, subagents included');
const home = os.homedir();
const host = opt.host || 'claude-code';
if (!['claude-code', 'antigravity'].includes(host)) die('--host must be claude-code or antigravity');
const agyHome = path.join(home, '.gemini', 'antigravity-cli');
const projectsDir = path.resolve(opt.projectsDir || (host === 'antigravity' ? path.join(agyHome, 'conversations') : path.join(home, '.claude', 'projects')));
const defaultSkills = host === 'antigravity' ? [path.join(home, '.gemini', 'antigravity', 'skills'), path.join(home, '.agents', 'skills')] : [path.join(home, '.claude', 'skills')];
const skillDirs = (opt.skillsDir.length ? opt.skillsDir : defaultSkills).map((d) => path.resolve(d));
if (cmd !== 'export' && cmd !== 'runs-factory' && !fs.existsSync(projectsDir)) die(`${host === 'antigravity' ? 'conversations' : 'projects'} dir not found (use --projects-dir)`);
const hash = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 6);

// agy: one SQLite file per conversation; the project is the conversation's workspace. Sub-conversations are subagents.
async function loadAgySessions({ subagents = false } = {}) {
  const ws = workspaces(path.dirname(projectsDir));
  const out = [];
  for (const c of await readConversations(projectsDir)) {
    if (!c.entries.length || (c.parent && !subagents)) continue;
    const date = new Date(c.entries[0].ts).toISOString().slice(0, 10);
    if (opt.since && date < opt.since) continue;
    out.push({ project: hash(ws.get(c.id) || ws.get(c.parent) || 'agy'), sessionId: hash(c.id), date, ...(c.parent ? { subagent: true } : {}), entries: c.entries, skippedLines: c.skippedLines });
  }
  return dedupeSessions(out);
}
function loadSessions(onlyDir, { subagents = false } = {}) {
  const out = [];
  for (const p of fs.readdirSync(projectsDir, { withFileTypes: true })) {
    if (!p.isDirectory() || (onlyDir && p.name !== onlyDir)) continue;
    const dir = path.join(projectsDir, p.name);
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.jsonl')) continue;
      let text;
      try { text = fs.readFileSync(path.join(dir, f), 'utf8'); } catch { continue; }
      const s = parseSession(text);
      if (!s.entries.length) continue;
      const date = new Date(s.entries[0].ts).toISOString().slice(0, 10);
      if (opt.since && date < opt.since) continue;
      out.push({ project: hash(p.name), sessionId: hash(f), date, ...s });
    }
    if (!subagents) continue;
    // Subagent transcripts live at <project>/<session-id>/subagents/agent-*.jsonl; tag them with the parent project hash.
    for (const sd of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!sd.isDirectory()) continue;
      const sub = path.join(dir, sd.name, 'subagents');
      let names; try { names = fs.readdirSync(sub); } catch { continue; }
      for (const f of names) {
        if (!f.endsWith('.jsonl')) continue;
        let text; try { text = fs.readFileSync(path.join(sub, f), 'utf8'); } catch { continue; }
        const s = parseSession(text);
        if (!s.entries.length) continue;
        out.push({ project: hash(p.name), sessionId: hash(`${sd.name}/${f}`), date: new Date(s.entries[0].ts).toISOString().slice(0, 10), subagent: true, ...s });
      }
    }
  }
  return dedupeSessions(out);
}
function installed() {
  const names = new Set();
  for (const d of skillDirs) {
    if (!fs.existsSync(d)) continue;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory() && fs.existsSync(path.join(d, e.name, 'SKILL.md'))) names.add(e.name);
  }
  return [...names].sort();
}
const match = (skill) => !opt.skill || skill === opt.skill || skill.split(':').pop() === opt.skill;
const k = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const min = (ms) => (ms / 60000).toFixed(1);

function runRows(sessions) {
  const rows = [];
  for (const s of sessions) {
    for (const w of windows(s)) {
      if (w.skill === '(none)' && opt.skill !== '(none)') continue;
      if (!match(w.skill) || w.surveyOnly) continue;
      rows.push({ skill: w.skill, project: s.project, session: s.sessionId, date: s.date, tokens: w.tokens, wallMin: Number(min(w.wallMs)), toolCalls: w.toolCalls, toolErrors: w.toolErrors, filesRead: new Set(w.reads).size, repeatedReads: w.repeatedReads, fileReads: w.fileReads, repeatedFileReads: w.repeatedFileReads, largestResultBytes: w.largestResults[0] || 0 });
    }
  }
  return rows;
}

// Print, or write to --out (never through a symlink, owner-only).
function emit(text, protect) {
  if (!opt.out) { console.log(text); return; }
  const f = path.resolve(opt.out);
  if (protect) { let a, b = null; try { a = fs.realpathSync(protect); } catch { a = null; } try { b = path.join(fs.realpathSync(path.dirname(f)), path.basename(f)); } catch { /* dir missing */ } if (a && b && a === b) die('--out is the source run log; refusing to overwrite it'); }
  try { if (fs.lstatSync(f).isSymbolicLink()) die('--out is a symlink; refusing to write through it'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  fs.writeFileSync(f, text + '\n', { mode: 0o600 });
  console.log(`wrote ${path.basename(f)}`);
}

function exportBundle() {
  const dir = path.resolve(opt.dir || '.');
  const rl = path.join(dir, '.skill-runs');
  const files = fs.existsSync(rl) ? fs.readdirSync(rl).filter((f) => f.endsWith('.jsonl')) : [];
  if (!files.length) { console.log('no run logs found in this project (.skill-runs is empty). Run a skill first, then export.'); return; }
  const events = files.flatMap((f) => parseRunLog(fs.readFileSync(path.join(rl, f), 'utf8')).events);
  const runs = summarizeRuns(events, { notes: !opt.noNotes });
  // Transcript cost for this project only: transcript folders are the project path with non-alphanumerics replaced by "-".
  const mine = dir.replace(/[^A-Za-z0-9]/g, '-');
  const cost = fs.existsSync(path.join(projectsDir, mine))
    ? loadSessions(mine).flatMap((s) => windows(s).filter((w) => w.skill !== '(none)').map((w) => ({ skill: w.skill, date: s.date, tokens: w.tokens, wallMin: Number(min(w.wallMs)), toolErrors: w.toolErrors, repeatedReads: w.repeatedReads })))
    : [];
  if (opt.json) { emit(JSON.stringify({ runs, cost }, null, 2)); return; }
  const L = ['# Skill run bundle (redacted)', '', 'Metadata-only run logs plus agent self-report. No prompts, code, paths or emails. Review it, then bring it to the skill author (use --no-notes to leave out the agent self-report).', '', '## Runs', ''];
  for (const r of runs) {
    L.push(`### ${r.skill} (${r.run})`, `- window: ${r.start} .. ${r.end}; commands: ${r.commands}; failed commands: ${r.failedCommands.join(', ') || 'none'}; waits (CI still running, re-run needed): ${r.waitingCommands}`);
    if (r.skill === 'implementer') L.push(`- tier: ${r.tier || '?'}; input spec: ${r.spec || 'idea'}; tasks passed: ${r.passed}; fix rounds: ${r.fixRounds}; blocked: ${r.blocked}; rulings: ${r.rulings}; delivery: ${r.delivery || 'not reported'}`);
    else L.push(`- opportunities touched: ${r.ids.join(', ') || 'none'}; validate runs: ${r.validate.map((v) => `${v.errors}E/${v.warnings}W`).join(', ') || 'none'}`);
    for (const n of r.notes) for (const [k, v] of Object.entries(n)) L.push(`- ${k}: ${v}`);
    L.push('');
  }
  if (cost.length) {
    L.push('## Transcript cost for these skills', '', '| Skill | Date | In | Out | Cache-read | Min | Tool errors | Repeated reads |', '|---|---|---|---|---|---|---|---|');
    for (const c of cost) L.push(`| ${c.skill} | ${c.date} | ${k(c.tokens.in)} | ${k(c.tokens.out)} | ${k(c.tokens.cacheRead)} | ${c.wallMin} | ${c.toolErrors} | ${c.repeatedReads} |`);
  }
  emit(L.join('\n'));
}

// Transcripts of the recorded session ids (Ruling 3): one listing per project folder; a folder is read only when it holds
// <id>.jsonl or <id>/ for a recorded id, and then every transcript in it (main and subagents) is parsed and deduped together, so a
// fork that repeats its parent counts each turn once. Recorded ids go to byId; the turns of every other transcript there are
// windowTurns, for the unlinked share. Folder names are hashed; nothing here is printed.
function loadById(ids) {
  const byId = new Map(); const windowTurns = [];
  if (!ids.size || !fs.existsSync(projectsDir)) return { byId, windowTurns };
  const read = (f) => { try { return parseSession(fs.readFileSync(f, 'utf8')); } catch { return null; } };
  for (const p of fs.readdirSync(projectsDir, { withFileTypes: true })) {
    if (!p.isDirectory()) continue;
    const dir = path.join(projectsDir, p.name);
    let names; try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    if (!names.some((e) => (e.isFile() && e.name.endsWith('.jsonl') && ids.has(e.name.slice(0, -6))) || (e.isDirectory() && ids.has(e.name)))) continue;
    const folder = hash(p.name);
    // Only real files and directories are read (Dirent and lstat types: a symlink is never followed out of the projects dir). A
    // recorded id is found only when its main transcript counts tokens (in + out + cache_create > 0); an empty, corrupt, zero-usage or subagent-only id stays
    // missing (its recorded tokens already include its subagents), so a gap can only lower coverage.
    const sessions = []; const found = new Set();
    for (const e of names) {
      if (e.isFile() && e.name.endsWith('.jsonl')) {
        const id = e.name.slice(0, -6); const s = read(path.join(dir, e.name));
        if (s) { sessions.push({ project: folder, sessionId: id, id, entries: s.entries }); if (ids.has(id) && s.entries.some((x) => x.usage && turnTokens(x.usage) > 0)) found.add(id); }
      } else if (e.isDirectory()) {
        const subDir = path.join(dir, e.name, 'subagents');
        try { if (!fs.lstatSync(subDir).isDirectory()) continue; } catch { continue; }
        let subs; try { subs = fs.readdirSync(subDir, { withFileTypes: true }); } catch { continue; }
        for (const f of subs) {
          if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
          const s = read(path.join(subDir, f.name));
          if (s) sessions.push({ project: folder, sessionId: `${e.name}/${f.name}`, id: e.name, sub: true, entries: s.entries });
        }
      }
    }
    // A transcript that only repeats another (dedupe drops it) is still found: it adds no tokens, and it is not missing.
    for (const id of found) if (!byId.has(id)) byId.set(id, { entries: [], subagents: [], folder });
    for (const s of dedupeSessions(sessions)) {
      if (ids.has(s.id)) {
        if (!found.has(s.id)) continue;
        const t = byId.get(s.id);
        if (s.sub) t.subagents.push({ entries: s.entries }); else t.entries = t.entries.concat(s.entries);
      } else for (const e of s.entries) if (e.usage) windowTurns.push({ id: s.id, folder, ts: e.ts, tokens: turnTokens(e.usage), cache_read: e.usage.cacheRead });
    }
  }
  return { byId, windowTurns };
}

// Filters (exit 2 on an invalid value, one line): --route selects records of one configured route, --skills a delivery-orchestrator
// stamp sha prefix (7-40 hex), so a baseline and a candidate file can be cut from one records file.
const ROUTE_ARG = /^builder=(?:default|[A-Za-z0-9][A-Za-z0-9._:-]{0,79}(?:\[[0-9a-z]{1,8}\])?);author=(?:default|[A-Za-z0-9][A-Za-z0-9._:-]{0,79}(?:\[[0-9a-z]{1,8}\])?);evaluator=(?:default|[A-Za-z0-9][A-Za-z0-9._:-]{0,79}(?:\[[0-9a-z]{1,8}\])?)$/;
const fail2 = (m) => { console.error(`si: ${m}`); process.exit(2); };
async function runsFactory() {
  let log, folders, source, missing, fh;
  if (Object.hasOwn(opt, 'route') && !(typeof opt.route === 'string' && ROUTE_ARG.test(opt.route))) fail2('--route must be builder=<model|default>;author=<model|default>;evaluator=<model|default>');
  if (Object.hasOwn(opt, 'skills') && !(typeof opt.skills === 'string' && /^[0-9a-fA-F]{7,12}$/.test(opt.skills))) fail2('--skills must be 7 to 12 hex digits (a prefix of the 12-hex delivery-orchestrator stamp sha)');
  const skillsPrefix = Object.hasOwn(opt, 'skills') ? opt.skills.toLowerCase() : null;
  if (opt.repo !== undefined) {
    // Driver-mode records: $FACTORY_HOME/records/<owner>__<repo>.jsonl. The record carries only the project hash, so the transcript
    // folders are the ones in the projects dir whose name hashes to a project in the records.
    if (!/^[\w.-]+\/[\w.-]+$/.test(String(opt.repo)) || String(opt.repo).split('/').some((x) => x.startsWith('.'))) die('--repo must be OWNER/NAME');
    fh = process.env.FACTORY_HOME || path.join(home, '.factory');
    log = path.join(fh, 'records', `${String(opt.repo).replace(/\//g, '__')}.jsonl`);
    source = 'FACTORY_HOME/records/' + path.basename(log);
    missing = `no factory run records found (${source} is missing). Run \`factory run\` first.`;
    try { if (fs.lstatSync(log).isSymbolicLink() || fs.lstatSync(path.dirname(log)).isSymbolicLink()) die('the records file or its directory is a symlink; refusing to read it'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  } else {
    let dir = path.resolve(opt.dir || '.');
    try { dir = fs.realpathSync(dir); } catch { /* keep resolved path */ }
    log = path.join(dir, '.skill-runs', 'factory-runs.jsonl');
    missing = 'no factory run records found (.skill-runs/factory-runs.jsonl is missing). Run `deliver.mjs run` first.';
    // The record's project hash is sha1 of the real path with non-alphanumerics as "-"; transcripts live in the folder of that name.
    folders = [dir.replace(/[^A-Za-z0-9]/g, '-')];
  }
  if (!fs.existsSync(log)) { console.log(missing); return; }
  const parsed = [];
  for (const l of fs.readFileSync(log, 'utf8').split('\n')) { if (!l.trim()) continue; try { parsed.push(JSON.parse(l)); } catch { /* skip */ } }
  const allRecords = latestPerFeature(parsed).filter((r) => Number.isFinite(Date.parse(r.ts_start)) && Number.isFinite(Date.parse(r.ts_end)));
  const records = allRecords.filter((r) => (!Object.hasOwn(opt, 'route') || route(r) === opt.route) && (skillsPrefix === null || (typeof r.skills?.['delivery-orchestrator']?.sha === 'string' && r.skills['delivery-orchestrator'].sha.toLowerCase().startsWith(skillsPrefix))));
  if (!folders) {
    const want = new Set(records.map((r) => r.project));
    folders = fs.existsSync(projectsDir) ? fs.readdirSync(projectsDir, { withFileTypes: true }).filter((e) => e.isDirectory() && want.has(hash(e.name))).map((e) => e.name) : [];
  }
  const turns = [];
  const haveFolder = folders.some((f) => fs.existsSync(path.join(projectsDir, f)));
  for (const folder of folders) {
    if (!fs.existsSync(path.join(projectsDir, folder))) continue;
    for (const s of loadSessions(folder, { subagents: true })) {
      for (const e of s.entries) if (e.usage) turns.push({ project: s.project, ts: e.ts, tokens: { in: e.usage.in, out: e.usage.out, cache_create: e.usage.cacheWrite, cache_read: e.usage.cacheRead } });
    }
  }
  const rows = joinTokens(records, turns);
  const cov = coverage(records, turns);

  // Per-stage attribution (Phase 4). In --repo mode the feature's author sessions come from FACTORY_HOME/records/<key>/author-usage.jsonl,
  // read with the delivery-orchestrator's own reader when that skill is installed beside this one.
  let authorNote = null;
  let readAuthorSessions = null;
  if (opt.repo !== undefined) {
    try { ({ readAuthorSessions } = await import(new URL('../../../delivery-orchestrator/core/scripts/lib/usage.mjs', import.meta.url))); } catch (e) {
      authorNote = e?.code === 'ERR_MODULE_NOT_FOUND' ? 'author sessions not joined: the delivery-orchestrator skill is not installed beside skill-insights' : 'author sessions not joined: the delivery-orchestrator usage reader failed to load';
    }
    if (typeof readAuthorSessions !== 'function') { readAuthorSessions = null; authorNote ||= 'author sessions not joined: the delivery-orchestrator usage reader has no readAuthorSessions'; }
  }
  const key = opt.repo !== undefined ? String(opt.repo).replace(/\//g, '__') : null;
  // Each author session is charged to exactly one record, chosen over ALL records (before the --skills/--route cut): see
  // assignAuthorSessions. A re-authoring during a candidate period is therefore never added to the baseline's rows.
  const assigned = readAuthorSessions
    ? assignAuthorSessions(allRecords, (f) => readAuthorSessions(fh, key, f), allRecords.map((r) => r.feature).filter((f) => typeof f === 'string'))
    : { byRecord: new Map(), unattributed: [] };
  const recIndex = new Map(allRecords.map((r, i) => [r, i]));
  const attrRecs = records.map((r) => ({ ...r, sessions: [...(Array.isArray(r.sessions) ? r.sessions : []), ...(assigned.byRecord.get(recIndex.get(r)) || []).map((a) => ({ role: 'author', id: a.id, tokens: a.tokens }))] }));
  const ids = new Set(attrRecs.flatMap((r) => r.sessions).map((s) => s?.id).filter((id) => typeof id === 'string' && /^[A-Za-z0-9-]{1,128}$/.test(id)));
  const { byId, windowTurns } = loadById(ids);
  const stageRows = attributeFeatures(attrRecs, byId, windowTurns);
  const summary = stageSummary(stageRows);
  if (readAuthorSessions) summary.author_unattributed = { sessions: assigned.unattributed.length, tokens: assigned.unattributed.reduce((t, a) => t + (Number.isFinite(a.tokens) && a.tokens > 0 ? a.tokens : 0), 0) };
  if (opt.json) { emit(JSON.stringify({ rows: stageRows, summary }, null, 2), log); return; }

  if (!haveFolder) console.log('no transcript folder found for this project: the token columns and run coverage below are unavailable (the per-stage tables join by session id instead)');
  if (opt.out) emit(rows.map((r) => JSON.stringify(r)).join('\n'), log);
  else {
    console.log('feature | tier | outcome | turns | in | out | cache-create | cache-read | status');
    for (const r of rows) console.log(`${r.feature} | ${r.tier ?? '-'} | ${r.outcome} | ${r.turns} | ${k(r.tokens_in)} | ${k(r.tokens_out)} | ${k(r.cache_create)} | ${k(r.cache_read)} | ${r.status}${r.ambiguous_turns ? ` (${r.ambiguous_turns} shared turn(s), ${k(r.ambiguous_tokens)} tokens)` : ''}`);
  }
  const pct = (v) => (v == null ? 'n/a' : `${(v * 100).toFixed(0)}%`);
  const kk = (v) => (v == null ? '-' : k(v));
  for (const c of cov) console.log(`attribution run ${c.run}: ${pct(c.ratio_tokens)} of tokens, ${pct(c.ratio_turns)} of ${c.turns_total} turn(s) in the run window fall inside a feature window`);
  if (rows.some((r) => r.status === 'ambiguous')) console.log('note: ambiguous rows share turns with another feature; their tokens are counted in each row, so do not sum ambiguous rows');
  console.log('\ntokens by role and brief kind (median, p90)\nrole/brief | sessions | median | p90');
  for (const g of summary.role_group) console.log(`${g.key} | ${g.n} | ${kk(g.median)} | ${kk(g.p90)}`);
  console.log('\ntokens by stage (per feature with linked transcripts; median, p90)\nstage | features | median | p90');
  for (const g of summary.stage) console.log(`${g.stage} | ${g.n} | ${kk(g.median)} | ${kk(g.p90)}`);
  // Tokens by (stage, model): the model of each assistant message in a linked transcript, from the validated pattern only; a message
  // with no model (or one outside the pattern) is 'unknown'. Counts only.
  const byModel = new Map();
  for (const r of stageRows) for (const [stage, ms] of Object.entries(r.stage_models || {})) for (const [model, n] of Object.entries(ms)) byModel.set(`${stage}\u0000${model}`, (byModel.get(`${stage}\u0000${model}`) || 0) + n);
  console.log(`\ntokens by stage and model (${Object.hasOwn(opt, 'route') ? `route ${opt.route} only` : 'all runs in the records file, every route pooled; cut with --route'}; the implementer subagent tiers show as the model each ran on)\nstage | model | tokens`);
  const order = (st) => { const i = STAGE_ORDER.indexOf(st); return i < 0 ? 99 : i; };
  for (const key of [...byModel.keys()].sort((a, b) => { const [sa, ma] = a.split('\u0000'); const [sb, mb] = b.split('\u0000'); return order(sa) - order(sb) || (ma < mb ? -1 : ma > mb ? 1 : 0); })) { const [stage, model] = key.split('\u0000'); console.log(`${stage} | ${model} | ${k(byModel.get(key))}`); }
  const total = stageRows.filter((r) => r.coverage !== null).reduce((t, r) => t + r.linked_tokens + r.unlinked_tokens + r.missing_tokens, 0);
  console.log(`attribution: ${pct(summary.coverage.overall)} of ${k(total)} tokens over ${summary.coverage.features} features; rule (>=90% on >=10 features): ${summary.coverage.rule_met ? 'met' : 'not met'}`);
  const miss = stageRows.reduce((t, r) => t + r.missing_ids, 0); const shared = stageRows.filter((r) => r.shared_ids).length;
  if (miss) console.log(`note: ${miss} recorded session(s) have no transcript; their recorded tokens count against coverage`);
  if (shared) console.log(`note: ${shared} row(s) share a session id with another record; it is counted once, in the record that ended last`);
  if (authorNote) console.log(`note: ${authorNote}`);
  if (summary.author_unattributed?.sessions) console.log(`note: ${summary.author_unattributed.sessions} author session(s) (${summary.author_unattributed.tokens} recorded tokens) fall outside every record window of their feature (scenarios authored before or between runs, or no time), so no record is charged for them; an author session is charged only to the record whose window holds it`);
}

if (cmd === 'export') { exportBundle(); process.exit(0); }
// Exit only after stdout has drained: a pipe on macOS is asynchronous, and process.exit would cut a large --json at 64 KiB.
if (cmd === 'runs-factory') { await runsFactory(); await new Promise((r) => process.stdout.write('', r)); process.exit(0); }
const sessions = host === 'antigravity' ? await loadAgySessions() : loadSessions();
if (!sessions.length) { console.log('no sessions found (0 sessions in range)'); process.exit(0); }

if (cmd === 'inventory') {
  const inv = inventory(sessions, installed());
  if (opt.json) console.log(JSON.stringify(inv, null, 2));
  else {
    console.log(`${sessions.length} session(s)\nskill | invocations | sessions | projects | last used`);
    for (const u of inv.used) console.log(`${u.skill} | ${u.invocations} | ${u.sessions} | ${u.projects} | ${u.lastUsed}`);
    console.log(`\ninstalled but never used in range: ${inv.unused.join(', ') || '(none)'}`);
    if (inv.surveyOnly.length) console.log(`opened but not worked in (read only, no turns): ${inv.surveyOnly.map((x) => `${x.skill} x${x.reads}`).join(', ')}`);
  }
} else if (cmd === 'runs') {
  const rows = runRows(sessions);
  if (opt.json) console.log(JSON.stringify(rows, null, 2));
  else for (const r of rows) console.log(`${r.date} ${r.project}/${r.session} ${r.skill}: in ${k(r.tokens.in)} out ${k(r.tokens.out)} cache-read ${k(r.tokens.cacheRead)} | ${r.wallMin} min | tools ${r.toolCalls} errors ${r.toolErrors} | skill files read ${r.filesRead} repeated ${r.repeatedReads} | file reads ${r.fileReads} repeated ${r.repeatedFileReads} | largest result ${k(r.largestResultBytes)}B`);
} else {
  const inv = inventory(sessions, installed());
  const rows = runRows(sessions);
  const by = new Map();
  for (const r of rows) { const a = by.get(r.skill) || []; a.push(r); by.set(r.skill, a); }
  const lines = [`# Skill insights (${sessions.length} sessions)`, '', '> Attribution is approximate: a skill owns activity from its invocation until the next skill invocation. Idle gaps over 10 min are excluded.', '', '## Usage', '', '| Skill | Invocations | Sessions | Projects | Last used |', '|---|---|---|---|---|'];
  for (const u of inv.used) lines.push(`| ${u.skill} | ${u.invocations} | ${u.sessions} | ${u.projects} | ${u.lastUsed} |`);
  lines.push('', `Installed but never used in range: ${inv.unused.join(', ') || '(none)'}`);
  if (inv.surveyOnly.length) lines.push('', `Opened but not worked in (SKILL.md read, no turns of its own; left out of the tables, e.g. an agent browsing skills to pick one): ${inv.surveyOnly.map((x) => `${x.skill} x${x.reads}`).join(', ')}`);
  lines.push('', '## Cost and friction per skill', '', '| Skill | Runs | Avg in | Avg out | Avg cache-read | Total min | Longest run min | Tool errors | Repeated skill-file reads | Repeated file reads (worst run) | Largest result |', '|---|---|---|---|---|---|---|---|---|---|---|');
  const flags = [];
  const total = (rs) => rs.reduce((t, r) => t + r.wallMin, 0);
  let ranked = [...by.entries()].sort((a, b) => total(b[1]) - total(a[1]));
  const top = Number(opt.top);
  if (Number.isInteger(top) && top > 0) ranked = ranked.slice(0, top);
  for (const [skill, rs] of ranked) {
    const n = rs.length; const avg = (f) => Math.round(rs.reduce((t, r) => t + f(r), 0) / n);
    const errs = rs.reduce((t, r) => t + r.toolErrors, 0); const rep = rs.reduce((t, r) => t + r.repeatedReads, 0); const repF = rs.reduce((t, r) => t + r.repeatedFileReads, 0);
    const big = Math.max(...rs.map((r) => r.largestResultBytes));
    lines.push(`| ${skill} | ${n} | ${k(avg((r) => r.tokens.in))} | ${k(avg((r) => r.tokens.out))} | ${k(avg((r) => r.tokens.cacheRead))} | ${rs.reduce((t, r) => t + r.wallMin, 0).toFixed(1)} | ${Math.max(...rs.map((r) => r.wallMin)).toFixed(1)} | ${errs} | ${rep} | ${repF} (${Math.max(...rs.map((r) => r.repeatedFileReads))}) | ${k(big)}B |`);
    const tot = total(rs); const longest = Math.max(...rs.map((r) => r.wallMin));
    if (n >= 2 && tot >= 10 && longest / tot >= 0.8) flags.push(`${skill}: one run holds ${Math.round((longest / tot) * 100)}% of its ${tot.toFixed(0)} min (that run is a long session after the skill loaded, not necessarily the skill's own cost): read it with \`si runs --skill ${skill}\` before changing the skill`);
    if (errs / n >= 2) flags.push(`${skill}: ${(errs / n).toFixed(1)} tool errors per run`);
    const worstF = Math.max(...rs.map((r) => r.repeatedFileReads));
    if (repF / n >= 3) flags.push(`${skill}: ${repF} file(s) re-read without an edit in between (${(repF / n).toFixed(1)} per run${n > 1 && worstF >= repF * 0.8 ? `; ${worstF} of them in one run` : ''})`);
    if (rep > 0) flags.push(`${skill}: ${rep} repeated read(s) of the same skill file`);
    if (big > 100_000) flags.push(`${skill}: a single tool result of ${k(big)}B (large outputs inflate every later turn)`);
  }
  lines.push('', '## Flags', '', ...(flags.length ? flags.map((f) => `- ${f}`) : ['- none']));
  console.log(lines.join('\n'));
}
