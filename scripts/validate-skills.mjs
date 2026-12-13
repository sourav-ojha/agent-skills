#!/usr/bin/env node
// Repository validator: Agent Skills compatibility, structure, reference integrity,
// template completeness, schema validity, adapter sync, portability, install docs.
// usage: node scripts/validate-skills.mjs [skillsRoot] [--json]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { lockErrors } from './lib/skillsync.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const json = args.includes('--json');
const root = path.resolve(args.find((a) => !a.startsWith('--')) || path.join(REPO, 'skills'));

const SPEC_KEYS = ['name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools'];
const CLAUDE_KEYS = ['when_to_use', 'argument-hint', 'arguments', 'disable-model-invocation', 'user-invocable', 'disallowed-tools', 'model', 'effort', 'context', 'agent', 'background', 'hooks', 'paths', 'shell'];
// Host-specific tokens that must not leak into the agent-neutral methodology.
const HOST_TOKENS = [/AskUserQuestion/, /\bTask tool\b/, /mcp__/, /\$ARGUMENTS/, /\$\{CLAUDE_/, /\.claude\//, /\.codex\//, /\.agents\//, /\/plugin\b/, /CLAUDE\.md/];
// Exemption from the host-token check ONLY, for files whose subject is the Claude Code runtime itself: the factory's
// `claude -p` session runner and the settings files it passes to Claude Code (they must name its config dir layout, e.g.
// the memory file). Narrowest list: exact skill-relative paths, nothing else in those skills is exempt.
const HOST_TOKEN_EXEMPT = { 'delivery-orchestrator': ['core/scripts/lib/sessions.mjs', 'core/settings/builder.json', 'core/settings/author.json', 'core/settings/evaluator.json'] };
const SECRET_PATTERNS = [/AKIA[0-9A-Z]{16}/, /ghp_[A-Za-z0-9]{30,}/, /sk-[A-Za-z0-9]{32,}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/];

// Imported (first-party legacy) and vendored (third-party) skills get the spec-level checks only: they are not written to this repo's
// host-neutral rules, and vendored content must stay identical to upstream. The lock records which are which.
const LOCK = safeJsonSync(path.join(REPO, 'skills.lock.json'));
const relaxed = (name) => ['imported', 'vendored'].includes(LOCK?.skills?.[name]?.origin);
function safeJsonSync(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }

class SkipSync extends Error {}
const results = [];
const safeJson = (p, S) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
function add(skill, level, msg) { results.push({ skill, level, msg }); }

function walk(dir, acc = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.git' || e.name === '.DS_Store') continue;
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) continue; // never read through a link; findLinks() reports it
    if (e.isDirectory()) walk(p, acc);
    else acc.push(p);
  }
  return acc;
}
// Symlinks inside a skill: an installed or packaged copy would carry a pointer to a file outside the skill (the installer
// and the lock refuse them for the same reason), so they are an error, not something to follow.
function findLinks(dir, acc = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) acc.push(p);
    else if (e.isDirectory()) findLinks(p, acc);
  }
  return acc;
}

async function validateSkill(dirName) {
  const dir = path.join(root, dirName);
  const S = (level, msg) => add(dirName, level, msg);
  const skillMd = path.join(dir, 'SKILL.md');
  for (const l of findLinks(dir)) S('error', `${path.relative(dir, l)}: symlink inside a skill (installing or packaging it would carry a pointer outside the skill)`);
  if (!fs.existsSync(skillMd)) return S('error', 'missing SKILL.md');
  const { splitFrontmatter } = await import(pathToFileURL(path.join(dir, 'core/scripts/lib/fm.mjs')).href).catch(() => import(pathToFileURL(path.join(REPO, 'skills/product-intelligence/core/scripts/lib/fm.mjs')).href));
  const text = fs.readFileSync(skillMd, 'utf8');
  const { data, error, hasFrontmatter } = splitFrontmatter(text);
  if (!hasFrontmatter) return S('error', 'SKILL.md has no YAML frontmatter');
  if (error) return S('error', `frontmatter: ${error}`);

  // --- Agent Skills spec ---
  if (!data.name) S('error', 'frontmatter: name is required');
  else {
    if (data.name !== dirName) S('error', `name "${data.name}" must match directory "${dirName}"`);
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(data.name) || data.name.length > 64) S('error', `name "${data.name}" must be lowercase alphanumeric/hyphens (no leading/trailing/double hyphen), max 64`);
  }
  if (!data.description) S('error', 'frontmatter: description is required');
  else {
    if (data.description.length > 1024) S('error', `description is ${data.description.length} chars (max 1024)`);
    if (!/\b(use when|when )/i.test(data.description)) S('warn', 'description should say when to use the skill');
  }
  if (data.compatibility && data.compatibility.length > 500) S('error', 'compatibility exceeds 500 chars');
  if (data.metadata && typeof data.metadata === 'object') {
    for (const [k, v] of Object.entries(data.metadata)) if (typeof v !== 'string') S('error', `metadata.${k} must be a string`);
  }
  for (const k of Object.keys(data)) if (![...SPEC_KEYS, ...CLAUDE_KEYS].includes(k)) S('warn', `unknown frontmatter key "${k}" (not in Agent Skills spec or Claude Code docs)`);
  const lines = text.split('\n').length;
  if (lines > 500) S('error', `SKILL.md is ${lines} lines (keep under 500; move detail to references/)`);
  if (!data.license && !relaxed(dirName)) S('warn', 'no license declared');

  if (relaxed(dirName)) {
    for (const f of walk(dir)) {
      if (/\.(png|jpg|gif|ico|zip)$/.test(f)) continue;
      const t = fs.readFileSync(f, 'utf8');
      for (const re of SECRET_PATTERNS) if (re.test(t)) S('error', `${path.relative(dir, f)}: looks like a secret (${re})`);
    }
    return;
  }

  // --- Required files ---
  const need = [
    'references/research-methodology.md', 'references/competitor-analysis.md', 'references/evidence-standards.md',
    'references/opportunity-prioritization.md', 'references/feature-specification.md', 'references/artifact-contracts.md', 'references/orchestration.md',
    'templates/product-understanding.md', 'templates/competitor-profile.md', 'templates/opportunity.md', 'templates/feature-specification.md',
    'core/config.default.json', 'core/schemas/artifacts.json', 'core/schemas/lifecycle.json', 'core/schemas/config.schema.json',
    'core/scripts/pi.mjs', 'core/validators/validate-artifacts.mjs', 'core/roles/roles.json', 'agents/openai.yaml',
    'adapters/claude-code/README.md', 'adapters/codex/README.md',
  ];
  if (dirName === 'skill-insights') for (const f of ['references/metrics.md', 'core/scripts/si.mjs', 'core/scripts/lib/transcripts.mjs', 'core/scripts/lib/analyze.mjs', 'core/scripts/lib/runs.mjs', 'core/scripts/lib/agy.mjs', 'core/scripts/lib/proto.mjs', 'core/scripts/lib/agyio.mjs', 'adapters/claude-code/README.md', 'adapters/antigravity/README.md']) if (!fs.existsSync(path.join(dir, f))) S('error', `required file missing: ${f}`);
  if (dirName === 'delivery-orchestrator') for (const f of ['references/states.md', 'references/safety.md', 'references/config.md', 'templates/delivery.json', 'core/scripts/deliver.mjs', 'core/scripts/lib/queue.mjs', 'core/scripts/lib/config.mjs', 'core/scripts/lib/runlog.mjs', 'references/readiness.md', 'core/scripts/lib/readiness.mjs', 'core/scripts/lib/proc.mjs', 'core/scripts/lib/runrecord.mjs', 'core/scripts/lib/limits.mjs', 'core/scripts/lib/factoryhome.mjs', 'adapters/claude-code/README.md',
    // factory phase 1a: driver, its libraries, session settings and prompts, references
    'core/scripts/factory.mjs', 'core/scripts/lib/criteria.mjs', 'core/scripts/lib/scenarios.mjs', 'core/scripts/lib/antigaming.mjs',
    'core/scripts/lib/gitsafe.mjs', 'core/scripts/lib/sandbox.mjs', 'core/scripts/lib/sessions.mjs', 'core/scripts/lib/verdict.mjs',
    'core/scripts/lib/apicheck.mjs', 'core/scripts/lib/verify.mjs', 'core/scripts/lib/lock.mjs', 'core/scripts/lib/driver.mjs',
    'core/settings/builder.json', 'core/settings/author.json', 'core/prompts/scenario-author.md', 'core/prompts/continue-brief.md',
    'references/verification.md', 'references/factory-driver.md', 'references/run-control.md']) if (!fs.existsSync(path.join(dir, f))) S('error', `required file missing: ${f}`);
  if (dirName === 'experience-audit') for (const f of ['references/audit-method.md', 'references/checks.md', 'references/evidence-and-severity.md', 'templates/finding.json', 'core/config.default.json', 'core/probes/collect.js', 'core/scripts/ea.mjs', 'core/scripts/lib/checks.mjs', 'core/scripts/lib/audit.mjs', 'core/scripts/lib/runlog.mjs', 'core/scripts/install-agents.mjs', 'core/roles/roles.json', 'adapters/claude-code/README.md']) if (!fs.existsSync(path.join(dir, f))) S('error', `required file missing: ${f}`);
  if (dirName === 'growth-strategy') for (const f of ['references/research-standards.md', 'references/workflow.md', 'references/coverage.md', 'references/integrations.md', 'references/artifacts.md', 'templates/baseline.json', 'templates/keyword.json', 'templates/item.json', 'templates/source.json', 'templates/review.json', 'core/config.default.json', 'core/schemas/records.schema.json', 'core/schemas/artifacts.json', 'core/schemas/config.schema.json', 'core/scripts/gs.mjs', 'core/scripts/lib/state.mjs', 'core/scripts/lib/evidence.mjs', 'core/scripts/lib/config.mjs', 'core/scripts/lib/runlog.mjs', 'core/scripts/install-agents.mjs', 'core/roles/roles.json', 'agents/openai.yaml', 'adapters/claude-code/README.md', 'adapters/codex/README.md']) if (!fs.existsSync(path.join(dir, f))) S('error', `required file missing: ${f}`);
  if (dirName === 'feature-intake') for (const f of ['references/intake-procedure.md', 'references/writing-criteria.md', 'references/codebase-analysis.md', 'references/risk-marking.md', 'templates/feature-specification.md', 'core/scripts/fi.mjs', 'core/scripts/lib/spec.mjs', 'core/scripts/lib/criteria.mjs', 'core/scripts/lib/runlog.mjs', 'adapters/claude-code/README.md']) if (!fs.existsSync(path.join(dir, f))) S('error', `required file missing: ${f}`);
  // project-adopt has no helper of its own: it drives delivery-orchestrator's core/scripts/adopt.mjs.
  if (dirName === 'project-adopt') for (const f of ['references/procedure.md', 'references/rule-classification.md', 'references/profile-template.md', 'adapters/claude-code/README.md']) if (!fs.existsSync(path.join(dir, f))) S('error', `required file missing: ${f}`);
  if (dirName === 'implementer') for (const f of ['references/triage.md', 'references/tdd-and-acceptance.md', 'templates/mini-spec.md', 'core/config.default.json', 'core/scripts/impl.mjs', 'core/scripts/lib/ledger.mjs', 'core/scripts/install-agents.mjs', 'core/roles/roles.json', 'adapters/claude-code/README.md']) if (!fs.existsSync(path.join(dir, f))) S('error', `required file missing: ${f}`);
  if (dirName === 'product-intelligence') for (const f of need) if (!fs.existsSync(path.join(dir, f))) S('error', `required file missing: ${f}`);

  const files = walk(dir);
  const rel = (p) => path.relative(dir, p).split(path.sep).join('/');

  // --- JSON validity ---
  for (const f of files.filter((p) => p.endsWith('.json'))) {
    try { JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { S('error', `${rel(f)}: invalid JSON (${e.message})`); }
  }

  // --- Reference integrity (links and skill-relative backtick paths) ---
  const mdFiles = files.filter((p) => p.endsWith('.md') && !rel(p).startsWith('adapters/'));
  const adapterMd = files.filter((p) => p.endsWith('.md') && rel(p).startsWith('adapters/') && p.endsWith('README.md'));
  for (const f of [...mdFiles, ...adapterMd]) {
    const t = fs.readFileSync(f, 'utf8');
    const base = path.dirname(f);
    for (const m of t.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
      const target = m[1];
      if (/^(https?:|mailto:)/.test(target)) continue;
      if (!fs.existsSync(path.resolve(base, target))) S('error', `${rel(f)}: broken link "${target}"`);
    }
    for (const m of t.matchAll(/`((?:core|references|templates|adapters)\/[A-Za-z0-9_./-]+)`/g)) {
      const p = m[1].replace(/\/$/, '');
      if (!fs.existsSync(path.join(dir, p))) S('error', `${rel(f)}: referenced path "${m[1]}" does not exist`);
    }
  }

  // --- Roles <-> adapters sync ---
  if (fs.existsSync(path.join(dir, 'core/roles/roles.json'))) {
    const roles = JSON.parse(fs.readFileSync(path.join(dir, 'core/roles/roles.json'), 'utf8')).roles;
    for (const r of roles) {
      if (!fs.existsSync(path.join(dir, 'core/roles', `${r.name}.md`))) S('error', `role "${r.name}" has no core/roles/${r.name}.md`);
      if (!['reasoning', 'standard', 'fast'].includes(r.tier)) S('error', `role "${r.name}" has invalid tier "${r.tier}"`);
      if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(r.name)) S('error', `role name "${r.name}" invalid`);
    }
    try {
      const inst = await import(pathToFileURL(path.join(dir, 'core/scripts/install-agents.mjs')).href);
      if (typeof inst.renderAll !== 'function') throw new SkipSync(); // skills that generate agents on demand only (no committed adapter copies)
      const { loadConfig } = await import(pathToFileURL(path.join(dir, 'core/scripts/lib/config.mjs')).href);
      const { config } = loadConfig(null);
      for (const f of inst.renderAll(config)) {
        const p = path.join(dir, 'adapters', f.platform, 'agents', f.file);
        if (!fs.existsSync(p)) S('error', `adapter file missing: adapters/${f.platform}/agents/${f.file}`);
        else if (fs.readFileSync(p, 'utf8') !== f.content) S('error', `adapter file out of sync with roles/config: adapters/${f.platform}/agents/${f.file} (run install-agents.mjs --generate-defaults)`);
      }
    } catch (e) { if (!(e instanceof SkipSync)) S('error', `adapter sync check failed: ${e.message}`); }
  }

  // --- Cross-agent portability: neutral core ---
  const neutral = files.filter((p) => {
    const r = rel(p);
    if (r.startsWith('adapters/') || r === 'agents/openai.yaml' || r === 'core/scripts/install-agents.mjs') return false;
    return /\.(md|json|mjs)$/.test(r);
  });
  for (const f of neutral) {
    if ((Object.hasOwn(HOST_TOKEN_EXEMPT, dirName) ? HOST_TOKEN_EXEMPT[dirName] : []).includes(rel(f))) continue;
    const t = fs.readFileSync(f, 'utf8');
    for (const re of HOST_TOKENS) if (re.test(t)) S('error', `${rel(f)}: host-specific token ${re} in agent-neutral content (move to adapters/)`);
  }

  // --- Template completeness ---
  if (dirName === 'product-intelligence') {
    const arts = safeJson(path.join(dir, 'core/schemas/artifacts.json'));
    const lc = safeJson(path.join(dir, 'core/schemas/lifecycle.json'));
    const cfg = safeJson(path.join(dir, 'core/config.default.json'));
    if (!arts || !lc || !cfg) return S('error', 'core schemas/config unreadable; skipping dependent checks');
    const heads = (f) => [...fs.readFileSync(path.join(dir, f), 'utf8').matchAll(/^##\s+(?:\d+\.\s*)?(.+?)\s*$/gm)].map((m) => m[1].toLowerCase());
    for (const [tpl, secs] of [['templates/product-understanding.md', arts.product.sections], ['templates/feature-specification.md', arts.feature.sections]]) {
      if (!fs.existsSync(path.join(dir, tpl))) continue;
      const h = heads(tpl);
      for (const s of secs) if (!h.some((x) => x.startsWith(s.toLowerCase()))) S('error', `${tpl}: missing section "${s}"`);
    }
    const oppTpl = path.join(dir, 'templates/opportunity.md');
    if (fs.existsSync(oppTpl)) {
      const t = fs.readFileSync(oppTpl, 'utf8');
      for (const c of arts.registry.landscape_categories) if (!t.includes(`### ${c}`)) S('error', `templates/opportunity.md: missing landscape category "${c}"`);
      for (const c of ['## Registry', '## Decision Log', '## Opportunity Details', '## Review Summary']) if (!t.includes(c)) S('error', `templates/opportunity.md: missing "${c}"`);
      const hdr = t.match(/^\|\s*ID\s*\|.*$/m);
      if (!hdr) S('error', 'templates/opportunity.md: no Registry header row');
      else for (const col of arts.registry.registry_columns) if (!new RegExp(`\\|\\s*${col}\\s*\\|`, 'i').test(hdr[0] + '|')) S('error', `templates/opportunity.md: Registry column "${col}" missing`);
    }
    // Invocation interface
    for (const c of ['init', 'research', 'opportunities', 'feature', 'refresh', 'handoff', 'full']) if (!new RegExp(`\`${c}`).test(text)) S('error', `SKILL.md does not document command "${c}"`);
    // Approval gates are documented and tool-backed
    for (const k of ['approve-product', 'decide', 'STOP']) if (!text.includes(k)) S('error', `SKILL.md missing approval-gate marker "${k}"`);
    // Lifecycle completeness
    for (const s of ['Discovered', 'Under Evaluation', 'Proposed', 'Approved', 'Rejected', 'Deferred', 'Ready for Implementation', 'Implemented', 'Validated']) if (!lc.statuses.includes(s)) S('error', `lifecycle missing status ${s}`);
    // Default weights sum to 100%
    const sum = Object.values(cfg.scoring.criteria).reduce((a, b) => a + b, 0);
    if (Math.abs(sum - 1) > 1e-9) S('error', `default scoring weights sum to ${sum}, expected 1`);
    // No hardcoded model names in the methodology
    for (const f of neutral) {
      const t = fs.readFileSync(f, 'utf8');
      if (rel(f) === 'core/config.default.json') continue;
      if (/\b(claude-(opus|sonnet|haiku|fable)-[\w.-]+|gpt-\d[\w.-]*|gemini-[\w.-]+)\b/i.test(t)) S('error', `${rel(f)}: hardcoded model name (use tiers)`);
    }
  }

  // --- Secrets ---
  for (const f of files) {
    if (/\.(png|jpg|gif|ico|zip)$/.test(f)) continue;
    const t = fs.readFileSync(f, 'utf8');
    for (const re of SECRET_PATTERNS) if (re.test(t)) S('error', `${rel(f)}: looks like a secret (${re})`);
  }
}

if (!fs.existsSync(root)) { console.error(`skills root not found: ${root}`); process.exit(2); }
for (const e of fs.readdirSync(root, { withFileTypes: true })) if (e.isSymbolicLink()) add(e.name, 'error', `${e.name}: a symlink in the skills folder; a skill must be a real directory`);
const skills = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
if (!skills.length) add('-', 'error', 'no skills found');
for (const s of skills) await validateSkill(s);

// --- Repo-level ---
if (root === path.join(REPO, 'skills')) {
  for (const e of lockErrors(REPO)) add('lock', 'error', e);
  for (const f of ['README.md', 'LICENSE', 'CONTRIBUTING.md', 'CHANGELOG.md', '.gitignore', 'docs/installation.md', 'docs/architecture.md', 'docs/usage.md', 'docs/development.md']) {
    if (!fs.existsSync(path.join(REPO, f))) add('repo', 'error', `missing ${f}`);
  }
  const inst = path.join(REPO, 'docs/installation.md');
  if (fs.existsSync(inst)) {
    const t = fs.readFileSync(inst, 'utf8');
    for (const p of ['~/.claude/skills', '.claude/skills', '~/.agents/skills', '.agents/skills', 'npx skills add', '--skill product-intelligence']) {
      if (!t.includes(p)) add('repo', 'error', `docs/installation.md does not mention "${p}"`);
    }
  }
}

// --- Slash commands (commands/ next to skills/) ---
// allowed-tools pre-approves tools with no prompt, and a command's text is a prompt a PR or a fetched page can influence.
// So a command may pre-approve only an exact allowlist of read-only commands (a denylist misses `Bash(git:*)`, `Bash(*)`, `git branch -D`...).
// Not on the list on purpose: git diff/log/show (`--output=FILE` writes any file), git symbolic-ref (sets refs), gh api (can POST).
const READ_ONLY_BASH = new Set(['gh pr view', 'gh pr diff', 'gh pr checks', 'gh issue view', 'gh auth status', 'git merge-base', 'git rev-parse', 'git status']);
const NEVER_PREAPPROVED = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
export function commandToolErrors(text) {
  // Fail closed. Commands must write their frontmatter in a plain subset that this check reads exactly the way YAML does: lowercase unquoted
  // top-level keys, indented continuations, and plain unquoted allowed-tools values. Anything else (quoted keys, escapes, odd line starts,
  // non-ASCII in the tools list, a duplicate or differently-cased key) is an error, because a regex cannot see what a YAML parser would.
  const t = String(text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!t.startsWith('---')) return [];
  const fm = (t.match(/^---\n([\s\S]*?)\n---(?:\n|$)/) || [])[1];
  if (fm === undefined) return ['frontmatter is not closed or not readable; allowed-tools cannot be checked'];
  const lines = fm.split('\n');
  const KEY = /^[a-z][a-z0-9_-]*[ \t]*:/;
  const bad = lines.find((l) => l !== '' && !KEY.test(l) && !/^[ \t]/.test(l) && !/^-[ \t]/.test(l));
  if (bad !== undefined) return [`frontmatter line is not a plain "key: value", an indented continuation or a "- " item (${JSON.stringify(bad.slice(0, 40))}); allowed-tools cannot be checked reliably`];
  const keyed = fm.match(/allowed[-_ ]?tools/gi) || [];
  if (!keyed.length) return [];
  const at = lines.map((l, i) => (/^allowed-tools[ \t]*:/.test(l) ? i : -1)).filter((i) => i !== -1);
  if (at.length !== 1 || keyed.length !== 1) return ['allowed-tools must appear exactly once, as a plain lowercase key at the start of a line'];
  let end = at[0] + 1;
  while (end < lines.length && !KEY.test(lines[end])) end++;
  const value = [lines[at[0]].replace(/^allowed-tools[ \t]*:/, ''), ...lines.slice(at[0] + 1, end)].join('\n');
  if (/[^\x20-\x7e\n]/.test(value) || /["'\\#&!{}|]/.test(value.replace(/\([^)]*\)/g, '')) || /\*/.test(value.replace(/:\*\)/g, ')')) || /["'\\]/.test(value)) return ['allowed-tools must be plain ASCII with no quotes, escapes, comments, anchors, aliases, tags or maps; list the tools plainly so they can be checked'];
  if ((value.match(/\[/g) || []).length !== (value.match(/\]/g) || []).length) return ['allowed-tools has an unbalanced flow list'];
  const errs = [];
  for (const t of value.match(/[A-Za-z_][\w.-]*(?:\([^)]*\))?/g) || []) {
    const mm = /^([\w.-]+)(?:\(([^)]*)\))?$/.exec(t);
    if (mm[1] === 'Bash') {
      const pat = (mm[2] ?? '').trim();
      const pre = pat.replace(/\s+/g, ' ').replace(/:\*$/, '');
      if (!mm[2] || !READ_ONLY_BASH.has(pre) || !/:\*$/.test(pat)) errs.push(`allowed-tools pre-approves ${mm[2] === undefined ? 'bare Bash (every shell command)' : `Bash(${pat})`}; only exact read-only commands may be pre-approved (${[...READ_ONLY_BASH].join(', ')}), as Bash(<command>:*)`);
    } else if (NEVER_PREAPPROVED.has(mm[1])) errs.push(`allowed-tools pre-approves ${mm[1]}; a command may not pre-approve file writes`);
  }
  return errs;
}
const cmdDir = path.join(path.dirname(root), 'commands');
if (path.basename(root) === 'skills' && fs.existsSync(cmdDir)) {
  for (const f of fs.readdirSync(cmdDir).filter((x) => x.endsWith('.md'))) {
    for (const e of commandToolErrors(fs.readFileSync(path.join(cmdDir, f), 'utf8'))) add(`commands/${f}`, 'error', e);
  }
}

const errors = results.filter((r) => r.level === 'error');
const warns = results.filter((r) => r.level === 'warn');
if (json) console.log(JSON.stringify({ skills, errors, warns }, null, 2));
else {
  for (const r of results) console.log(`${r.level === 'error' ? 'ERROR  ' : 'warning'} [${r.skill}] ${r.msg}`);
  console.log(`\nvalidated ${skills.length} skill(s): ${errors.length} error(s), ${warns.length} warning(s)`);
}
process.exit(errors.length ? 1 : 0);
