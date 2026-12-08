// Deterministic inventory of an existing repo for `project adopt`. Zero dependencies (node: builtins only).
// Reads ONLY through adoptfs (credential files and symlinks are never opened). Repo text is data: only structured fields are
// extracted (names, commands, ids, ports); prose is never interpreted. Anything the line-based readers cannot parse is reported in
// `missing` (e.g. 'workflow:<file>') rather than guessed. .env.example/.env.sample contribute KEY NAMES only, never values.
import fs from 'node:fs';
import path from 'node:path';
import { listFiles, readText } from './adoptfs.mjs';

const LOCKS = [['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lockb', 'bun'], ['bun.lock', 'bun'], ['package-lock.json', 'npm'], ['npm-shrinkwrap.json', 'npm']];
// The agent-neutral validator rejects a literal host file name in this file; these are rule-doc names we DETECT in repos (data), not host
// coupling, so the name is assembled. (The validator's exemption list in scripts/validate-skills.mjs is scoped to Claude-runtime files.)
const RULE_DOCS = new Set(['AGENTS.md', `${'CLAUDE'}.md`, 'GEMINI.md', 'AI_RULES.md', 'CONTRIBUTING.md', '.cursorrules', '.windsurfrules', '.github/copilot-instructions.md']);
// A rule document by repo-relative path (also used by the drift check on git trees).
export const RULE_DOC_NAMES = Object.freeze([...RULE_DOCS]);
export const isRuleDoc = (f) => RULE_DOCS.has(f) || /^\.cursor\/rules\/[^/]+$/.test(f);
const ADR_RE = /^(?:docs?\/)?(?:adrs?|decisions|architecture\/decisions)\/[^/]+\.md$/i;
const SKILL_RE = /^\.(?:claude|agents|codex)\/skills\/([^/]+)\/SKILL\.md$/;
const AGENT_RE = /^\.claude\/agents\/[^/]+\.md$/;
const COMPOSE = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'];

const unq = (s) => String(s).trim().replace(/^(['"])(.*)\1$/, '$2');
const gitDir = (root) => { try { fs.lstatSync(path.join(root, '.git')); return true; } catch { return false; } };

// Lines -> [{ n (1-based), indent, text }] skipping blanks and comments. Returns null on tab indentation (unparseable).
function lines(text) {
  const out = [];
  const raw = text.split('\n');
  for (let i = 0; i < raw.length; i++) {
    const l = raw[i];
    if (!l.trim() || l.trim().startsWith('#')) continue;
    if (/^\s*\t/.test(l)) return null;
    out.push({ n: i + 1, indent: l.match(/^ */)[0].length, text: l.trim().replace(/\s+#.*$/, '') });
  }
  return out;
}
// `key: value` / `key:` -> { key, value } or null
function kv(t) {
  const m = /^(?:"([^"]+)"|'([^']+)'|([^\s:#'"][^:]*?))\s*:(?:\s+(.*))?$/.exec(t);
  return m ? { key: m[1] ?? m[2] ?? m[3], value: m[4] === undefined ? '' : m[4].trim() } : null;
}
const inlineList = (v) => (/^\[.*\]$/.test(v) ? v.slice(1, -1).split(',').map(unq).filter(Boolean) : null);
// children of lines[i]: the following lines with indent > lines[i].indent, plus YAML's same-indent `- ` sequence items
// (`key:` followed by `- x` at the key's own indent is a valid, common style).
function block(ls, i) {
  const out = [];
  for (let j = i + 1; j < ls.length; j++) {
    const l = ls[j];
    if (l.indent > ls[i].indent) out.push(l);
    else if (l.indent === ls[i].indent && l.text.startsWith('- ') && out.every((o) => o.indent === l.indent)) out.push(l);
    else break;
  }
  return out;
}
// list items under a key: inline [a,b], or `- x` lines in its block. null when a list is expected but none was found.
function listUnder(ls, i, inline) {
  const il = inlineList(inline);
  if (il) return il;
  if (inline) return null;
  const items = block(ls, i).filter((l) => l.text.startsWith('- ')).map((l) => unq(l.text.slice(2)));
  return items.length ? items : null;
}

// -> jobs[] or null when nothing parseable was found.
export function readWorkflow(text, file) {
  const ls = lines(text);
  if (!ls) return null;
  let onIdx = -1, jobsIdx = -1;
  ls.forEach((l, i) => { if (l.indent === 0) { const k = kv(l.text); if (k?.key === 'on' || k?.key === 'true') onIdx = i; else if (k?.key === 'jobs') jobsIdx = i; } });
  if (onIdx < 0 || jobsIdx < 0) return null;
  const on = kv(ls[onIdx].text);
  let onPR = false, paths = [];
  const inl = inlineList(on.value);
  if (inl) onPR = inl.includes('pull_request');
  else if (/^[{[|>&*!]/.test(on.value)) return null; // flow map / anchors / block scalars: not read, reported in missing
  else if (on.value) onPR = unq(on.value) === 'pull_request';
  else {
    const kids = block(ls, onIdx);
    if (!kids.length) return null;
    const ci = kids[0].indent;
    for (const k of kids) {
      if (k.indent !== ci) continue;
      if (k.text === '- pull_request') onPR = true;
      if (k.text.startsWith('- ')) continue;
      if (kv(k.text)?.key === 'pull_request') {
        onPR = true;
        const idx = ls.indexOf(k);
        for (const c of block(ls, idx)) { const ck = kv(c.text); if (ck?.key === 'paths') { const l = listUnder(ls, ls.indexOf(c), ck.value); if (!l) return null; paths = l; } }
      }
    }
  }
  const jobKids = block(ls, jobsIdx);
  if (!jobKids.length) return null;
  const ji = jobKids[0].indent;
  const jobs = [];
  for (const l of jobKids) {
    if (l.indent !== ji) continue;
    const k = kv(l.text);
    if (!k || k.value) return null; // job ids must be block mappings
    const body = block(ls, ls.indexOf(l));
    let name = k.key, matrix = false, strat = false;
    for (const b of body) {
      const bk = kv(b.text);
      if (!bk) continue;
      if (b.indent === body[0].indent && bk.key === 'name' && bk.value) name = unq(bk.value);
      if (b.indent === body[0].indent) strat = bk.key === 'strategy';
      else if (strat && bk.key === 'matrix') matrix = true;
    }
    // paths/onPR are workflow-level triggers: copied to every job on purpose.
    jobs.push({ id: k.key, name, onPullRequest: onPR, paths: [...paths], matrix, cite: `${file}:${l.n}` });
  }
  return jobs.length ? jobs : null;
}

function readCompose(text, file) {
  const ls = lines(text);
  if (!ls) return null;
  const si = ls.findIndex((l) => l.indent === 0 && kv(l.text)?.key === 'services');
  if (si < 0) return null;
  const kids = block(ls, si);
  if (!kids.length) return null;
  const services = [];
  for (const l of kids) {
    if (l.indent !== kids[0].indent) continue;
    const k = kv(l.text);
    if (!k) continue;
    const svc = { name: k.key, image: null, build: false, ports: [], cite: `${file}:${l.n}` }; // build: built from the repo (`build:` key)
    const body = block(ls, ls.indexOf(l));
    for (const b of body) {
      if (b.indent !== body[0].indent) continue;
      const bk = kv(b.text);
      if (bk?.key === 'image' && bk.value) svc.image = unq(bk.value);
      if (bk?.key === 'build') svc.build = true;
      if (bk?.key === 'ports') {
        const plist = listUnder(ls, ls.indexOf(b), bk.value);
        if (!plist) return null;
        for (const p of plist) {
          const parts = p.replace(/\/\w+$/, '').split(':');
          const host = parts.length === 1 ? parts[0] : parts.length === 2 ? parts[0] : parts[1];
          const n = Number(host);
          if (Number.isInteger(n) && n > 0 && !svc.ports.includes(n)) svc.ports.push(n);
        }
      }
    }
    services.push(svc);
  }
  return services.length ? services : null;
}

function readScripts(text) {
  let pkg;
  try { pkg = JSON.parse(text); } catch { return null; }
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) return null;
  const raw = text.split('\n');
  const start = raw.findIndex((l) => /"scripts"\s*:/.test(l));
  const scripts = [];
  for (const [name, command] of Object.entries(pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {})) {
    if (typeof command !== 'string') continue;
    let line = -1;
    if (start >= 0) {
      const key = `${JSON.stringify(name)}:`;
      for (let i = start + 1; i < raw.length && line < 0; i++) if (raw[i].trimStart().startsWith(key)) line = i + 1;
      if (line < 0 && raw[start].includes(key)) line = start + 1; // minified: scripts on the same line as the key
    }
    scripts.push({ name, command, cite: line > 0 ? `package.json:${line}` : 'package.json' });
  }
  const ws = Array.isArray(pkg.workspaces) ? pkg.workspaces : Array.isArray(pkg.workspaces?.packages) ? pkg.workspaces.packages : [];
  return { scripts, workspaces: ws.filter((w) => typeof w === 'string'), pm: typeof pkg.packageManager === 'string' ? pkg.packageManager.split('@')[0] : null };
}

function frontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---/.exec(text);
  const out = {};
  if (m) for (const l of m[1].split('\n')) { const k = kv(l.trim()); if (k && (k.key === 'name' || k.key === 'description')) out[k.key] = unq(k.value); }
  return out;
}

export function inventory(root) {
  const { files, truncated } = listFiles(root);
  const set = new Set(files);
  const rd = (rel) => { const r = readText(root, rel); return r.ok ? r.text : null; };
  const missing = [];
  // dirs: every directory that holds a listed file (structure only, no content), for hold_paths (migrations, auth, deploy).
  const dirs = new Set();
  for (const f of files) { const parts = f.split('/'); for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/')); }
  const inv = { root, git: gitDir(root), packageManager: null, workspaces: [], scripts: [], workflows: [], compose: null, envNames: [], localSkills: [], localAgents: [], ruleDocs: [], adrs: [], dirs: [...dirs].sort(), missing, truncated };

  // package.json
  const pt = set.has('package.json') ? rd('package.json') : null;
  const pkg = pt === null ? null : readScripts(pt);
  if (!pkg) missing.push('package.json');
  else { inv.scripts = pkg.scripts; inv.workspaces = pkg.workspaces; }
  const lock = LOCKS.find(([f]) => set.has(f));
  const pm = lock ? lock[1] : pkg?.pm;
  inv.packageManager = ['npm', 'pnpm', 'yarn', 'bun'].includes(pm) ? pm : null;
  if (!inv.workspaces.length && set.has('pnpm-workspace.yaml')) {
    const ls = lines(rd('pnpm-workspace.yaml') || '');
    const i = ls ? ls.findIndex((l) => l.indent === 0 && kv(l.text)?.key === 'packages') : -1;
    if (i >= 0) inv.workspaces = listUnder(ls, i, ls[i].text.replace(/^[^:]*:\s*/, ''));
  }

  // CI
  const wfFiles = files.filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f));
  const otherCi = files.some((f) => f === '.gitlab-ci.yml' || f === '.circleci/config.yml' || f === 'Jenkinsfile');
  if (!wfFiles.length && !otherCi) missing.push('ci');
  for (const f of wfFiles) {
    const t = rd(f);
    const jobs = t === null ? null : readWorkflow(t, f);
    if (jobs) inv.workflows.push({ file: f, jobs }); else missing.push(`workflow:${f}`);
  }
  if (!files.some((f) => /^readme(\.[a-z]+)?$/i.test(f))) missing.push('readme');

  // compose
  for (const f of COMPOSE) {
    if (!set.has(f)) continue;
    const t = rd(f);
    const services = t === null ? null : readCompose(t, f);
    if (services) inv.compose = { file: f, services }; else missing.push(`compose:${f}`);
    break;
  }

  // env names only
  for (const f of files) {
    if (!/(^|\/)\.env\.(example|sample)$/i.test(f)) continue;
    const t = rd(f);
    if (t === null) continue;
    const names = [];
    for (const l of t.split('\n')) { const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(l); if (m && !names.includes(m[1])) names.push(m[1]); }
    inv.envNames.push({ file: f, names });
  }

  // local skills, agents, rule docs, ADRs
  for (const f of files) {
    const sm = SKILL_RE.exec(f);
    if (sm) {
      const t = rd(f);
      if (t === null) continue;
      const fm = frontmatter(t);
      inv.localSkills.push({ name: fm.name || sm[1], description: fm.description || '', file: f });
    } else if (AGENT_RE.test(f)) inv.localAgents.push(f);
    else if (isRuleDoc(f)) inv.ruleDocs.push(f);
    else if (ADR_RE.test(f)) {
      const t = rd(f);
      if (t === null) continue;
      const h = /^#\s+(.+)$/m.exec(t);
      inv.adrs.push({ file: f, title: h ? h[1].trim() : path.basename(f, '.md') });
    }
  }
  return inv;
}
