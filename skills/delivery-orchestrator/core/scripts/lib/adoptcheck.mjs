// Project profile drift check (`adopt <repo> --check`, the `deliver init` warning). Zero dependencies (node: builtins only).
// Reads the committed profile ONLY from refs/remotes/origin/<base> (specFromBase), never a worktree copy, and compares:
//  - its front-matter source hashes with the rule documents on origin/<base> now (doc-changed, doc-removed; a rule document the
//    inventory finds that the front matter does not record is doc-changed too);
//  - the package-manager scripts its Commands section names with the scripts in the repo's package.json (script-renamed);
//  - when it names CI jobs at all, the CI jobs in the repo's workflows it does not name (ci-job-added).
// Profile and repo text is data: details carry only names, flattened (no control or format characters), redacted and capped.
// Never throws: a missing or malformed front matter is reported as drift; git or inventory failures land in `problems`.
import crypto from 'node:crypto';
import { specFromBase } from './criteria.mjs';
import { inventory } from './adoptinv.mjs';
import { parseFrontMatter, redactSecrets, fmFileProblem } from './adoptprofile.mjs';

export const PROFILE_PATH = '.factory/project.md';
const PROFILE_MAX = 256 * 1024;
const DRIFT_CAP = 50;

// A repo string fit for a terminal or JSON line: redacted first, then control/format characters flattened, then capped.
export const safeName = (s, n = 80) => {
  const t = redactSecrets(String(s ?? '')).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}...` : t;
};
const sha256 = (text) => crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');

// Section `name` of the profile body: the lines after `## name` up to the next `## ` heading.
function section(lines, name) {
  const i = lines.findIndex((l) => /^ {0,3}##[ \t]+/.test(l) && l.replace(/^ {0,3}##[ \t]+/, '').replace(/[ \t#]+$/, '') === name);
  if (i < 0) return [];
  const out = [];
  for (let j = i + 1; j < lines.length && !/^ {0,3}##[ \t]/.test(lines[j]); j++) out.push(lines[j]);
  return out;
}

// Script names a Commands line runs: `npm run x`, `npm test|start|stop|restart`, `pnpm|yarn|bun [run] x` (not their own subcommands).
const PM_CALL = /(?<![A-Za-z0-9_-])(npm|pnpm|yarn|bun)[ \t]+(?:(run|run-script)[ \t]+)?([A-Za-z][A-Za-z0-9:_.-]{0,99})/g;
const NPM_SCRIPT_CMDS = new Set(['test', 'start', 'stop', 'restart']);
const PM_BUILTINS = new Set(['install', 'i', 'ci', 'add', 'remove', 'rm', 'uninstall', 'update', 'up', 'upgrade', 'exec', 'dlx', 'x', 'create', 'init',
  'publish', 'pack', 'link', 'unlink', 'why', 'list', 'ls', 'outdated', 'audit', 'config', 'store', 'import', 'rebuild', 'prune', 'fetch', 'patch',
  'dedupe', 'licenses', 'help', 'workspace', 'workspaces', 'info', 'global', 'cache', 'set', 'version', 'node', 'env', 'bin', 'root', 'setup', 'pm',
  'build', 'test', 'run']);
function scriptRefs(lines) {
  const names = new Set();
  for (const l of lines) {
    for (const m of l.matchAll(PM_CALL)) {
      const [, pm, run, raw] = m;
      const name = raw.replace(/[.:]+$/, '');
      if (!name) continue;
      if (run) { names.add(name); continue; }
      if (pm === 'npm') { if (NPM_SCRIPT_CMDS.has(name)) names.add(name); continue; }
      if (pm === 'bun' ? !PM_BUILTINS.has(name) : (name === 'test' || name === 'build' || !PM_BUILTINS.has(name))) names.add(name);
    }
  }
  return [...names];
}

const mentions = (text, s) => typeof s === 'string' && s.length > 0 && new RegExp(`(?<![A-Za-z0-9_-])${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-])`).test(text);

// driftCheck({ git, base, root }) -> { profile, drift: [{ kind, detail, file? }], problems: string[] } (`file`: the rule document, for
// doc-changed / doc-removed entries about one). `git` is (...argv) => { code, out, err }
// with untrimmed output (gitSafe); `root` is the checkout the inventory reads (scripts, workflows, rule-document names).
export function driftCheck({ git, base, root } = {}) {
  const res = { profile: false, drift: [], problems: [] };
  const add = (kind, detail, file) => { if (res.drift.length < DRIFT_CAP) res.drift.push(file === undefined ? { kind, detail } : { kind, detail, file: safeName(file, 200) }); };
  let s;
  try { s = specFromBase(git, base, PROFILE_PATH); } catch { res.problems.push(`cannot read ${PROFILE_PATH} on origin/${safeName(base, 60)}: git failed`); return res; }
  if (!s.ok) {
    if (s.reason !== 'path_missing') res.problems.push(`cannot read ${PROFILE_PATH} on origin/${safeName(base, 60)} (${s.reason})`);
    return res;
  }
  res.profile = true;
  if (typeof s.text !== 'string' || s.text.length > PROFILE_MAX) { add('doc-changed', 'the profile is too large to check; run adopt again'); return res; }
  const fm = parseFrontMatter(s.text);
  const known = new Set();
  if (!fm.ok) add('doc-changed', `the profile front matter is missing or malformed (${fm.why}); its source hashes cannot be checked, run adopt again`);
  else {
    for (const d of fm.docs) {
      known.add(d.file);
      let r;
      try { r = specFromBase(git, base, d.file); } catch { r = { ok: false, reason: 'git_error' }; }
      if (r.ok) { if (sha256(r.text) !== d.sha256) add('doc-changed', `${safeName(d.file)} changed since the profile was written`, d.file); }
      else if (r.reason === 'path_missing') add('doc-removed', `${safeName(d.file)} is no longer on origin/${safeName(base, 60)}`, d.file);
      else add('doc-changed', `${safeName(d.file)} cannot be read on origin/${safeName(base, 60)} (${r.reason})`, d.file);
    }
    for (const d of fm.skipped) known.add(d.file);
  }
  const lines = s.text.replace(/\r\n?/g, '\n').split('\n');
  const body = fm.ok ? lines.slice(lines.indexOf('---', 1) + 1) : lines;
  const bodyText = body.join('\n');
  let inv = null;
  try { inv = inventory(root); } catch { res.problems.push('cannot inventory the checkout (scripts, CI jobs and new rule documents were not compared)'); }
  if (inv) {
    if (fm.ok) for (const f of inv.ruleDocs) if (!known.has(f) && fmFileProblem(f) === null) add('doc-changed', `${safeName(f)} is a rule document the profile does not record (added since it was written)`, f);
    const scripts = new Set(inv.scripts.map((x) => x.name));
    for (const n of scriptRefs(section(body, 'Commands'))) if (!scripts.has(n)) add('script-renamed', `${safeName(n)} is named in Commands but package.json has no such script`);
    const jobs = inv.workflows.flatMap((w) => w.jobs.map((j) => ({ ...j, file: w.file })));
    if (jobs.some((j) => mentions(bodyText, j.id) || mentions(bodyText, j.name))) {
      for (const j of jobs) if (!mentions(bodyText, j.id) && !mentions(bodyText, j.name)) add('ci-job-added', `CI job ${safeName(j.id)} in ${safeName(j.file)} is not in the profile`);
    }
  }
  return res;
}

// The one `deliver init` warning for a drift result, or null. Names the first changed or removed rule document when there is one.
export function driftWarning(d) {
  if (!d?.profile || !d.drift.length) return null;
  const doc = d.drift.find((x) => typeof x.file === 'string');
  const n = d.drift.length;
  const what = doc ? `older than ${safeName(doc.file)}` : /front matter/.test(d.drift[0].detail) ? 'cannot be checked (malformed front matter)' : `out of date (${d.drift[0].kind})`;
  return `project profile ${what}; run adopt --check (${n} drift item${n === 1 ? '' : 's'})`;
}
