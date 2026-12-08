// Project profile drift check (`adopt <repo> --check`, the `deliver init` warning). Zero dependencies (node: builtins only).
// Everything is read from git objects, never from a checkout: the committed profile from refs/remotes/origin/<base>, and
//  - doc-changed / doc-removed: each front-matter rule document's committed bytes on origin/<base>, hashed raw (sha256), against the
//    recorded hash. `adopt finish` records the hash of the same committed bytes (the blob at HEAD), so eol attributes, autocrlf,
//    smudge filters and non-UTF-8 text cannot make a fresh profile drift. A rule document on origin/<base> that the front matter
//    does not record is doc-changed too.
//  - script-renamed: a script the Commands section runs that was in the root package.json at the front matter's recorded `commit:`
//    and is not in it on origin/<base> (tool calls like `pnpm prisma` and workspace scripts were never root scripts, so never count).
//  - ci-job-added: a workflow job on origin/<base> that was not there at the recorded commit.
// With no usable recorded commit (null, or not in this clone) the script and CI comparisons are skipped and `problems` says so.
// Front-matter names are untrusted: credential-named, path-escaping or otherwise unrecordable names are flagged, never read.
// Details carry only names, redacted, flattened (no control or format characters) and capped. Never throws.
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { specFromBase } from './criteria.mjs';
import { readWorkflow, isRuleDoc, RULE_DOC_NAMES } from './adoptinv.mjs';
import { parseFrontMatter, redactSecrets, fmFileProblem } from './adoptprofile.mjs';
import { isCredentialName } from './adoptfs.mjs';
import { GIT_SAFE_FLAGS, gitEnv } from './gitsafe.mjs';

export const PROFILE_PATH = '.factory/project.md';
// The most profile body (after the front matter) the factory driver injects into a builder brief; `adopt finish` refuses a larger one.
// One constant for both, so the two caps cannot drift apart.
export const PROFILE_MAX_BYTES = 32 * 1024;
const PROFILE_MAX = 256 * 1024; // bytes
const BLOB_MAX = 16 * 1024 * 1024;
const TEXT_MAX = 1024 * 1024; // package.json, workflows
const DRIFT_CAP = 50;
const OR = (b) => `refs/remotes/origin/${b}`;
const validBase = (b) => /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(String(b)) && !String(b).includes('..') && !String(b).endsWith('.lock') && !String(b).endsWith('/');

// A repo string fit for a terminal or JSON line: redacted first, then control/format characters flattened, then capped.
export const safeName = (s, n = 80) => {
  const t = redactSecrets(String(s ?? '')).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}...` : t;
};

// git returning raw bytes (Buffer stdout), with the gitSafe flags and environment (no hooks, fsmonitor, replace refs, filters on
// `cat-file blob <oid>`). Used only for `cat-file blob <oid>`.
export function makeGitBytes(root) {
  return (...a) => {
    const r = spawnSync('git', [...GIT_SAFE_FLAGS, ...a], { cwd: root, env: gitEnv(), encoding: 'buffer', maxBuffer: BLOB_MAX + 1024, timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] });
    return { code: r.error || r.signal ? 1 : r.status ?? 1, out: Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.alloc(0) };
  };
}

// The regular-file blob at `ref:file` -> { ok: true, oid } | { ok: false, reason: 'path_missing'|'not_a_file'|'git_error' }.
// Exact-path match on `ls-tree -z` output (locale independent).
export function treeBlob(git, ref, file) {
  if (typeof file !== 'string' || !file || /[\0\n]/.test(file)) return { ok: false, reason: 'git_error' };
  let t;
  try { t = git('ls-tree', '-z', '--full-tree', ref, '--', file); } catch { return { ok: false, reason: 'git_error' }; }
  if (t.code !== 0) return { ok: false, reason: 'git_error' };
  const e = String(t.out).split('\0').filter(Boolean).map((l) => /^(\d+) (\w+) ([0-9a-f]{40,64})\t([\s\S]*)$/.exec(l)).find((m) => m && m[4] === file);
  if (!e) return { ok: false, reason: 'path_missing' };
  if (e[2] !== 'blob' || !/^100(644|755)$/.test(e[1])) return { ok: false, reason: 'not_a_file' };
  return { ok: true, oid: e[3] };
}
// sha256 of the committed bytes of `ref:file` -> { ok: true, sha256 } | { ok: false, reason }.
export function committedHash(git, gitBytes, ref, file) {
  const b = treeBlob(git, ref, file);
  if (!b.ok) return b;
  let r;
  try { r = gitBytes('cat-file', 'blob', b.oid); } catch { return { ok: false, reason: 'git_error' }; }
  if (r.code !== 0) return { ok: false, reason: 'git_error' };
  return { ok: true, sha256: crypto.createHash('sha256').update(r.out).digest('hex') };
}
// Text of a small blob at `ref:file` -> { ok: true, text } | { ok: false, reason }.
function textAt(git, ref, file) {
  const b = treeBlob(git, ref, file);
  if (!b.ok) return b;
  let r;
  try { r = git('cat-file', 'blob', b.oid); } catch { return { ok: false, reason: 'git_error' }; }
  if (r.code !== 0) return { ok: false, reason: 'git_error' };
  if (String(r.out).length > TEXT_MAX) return { ok: false, reason: 'too_large' };
  return { ok: true, text: String(r.out) };
}
// Recursive regular-file listing under `paths` at `ref` -> string[] | null (git failed).
function listAt(git, ref, paths) {
  let t;
  try { t = git('ls-tree', '-r', '-z', '--full-tree', ref, '--', ...paths); } catch { return null; }
  if (t.code !== 0) return null;
  return String(t.out).split('\0').filter(Boolean).map((l) => /^(100644|100755) blob [0-9a-f]{40,64}\t([\s\S]*)$/.exec(l)).filter(Boolean).map((m) => m[2]);
}

// Root package.json scripts at `ref` -> { set } | { missing: true } | { error }.
function scriptsAt(git, ref) {
  const r = textAt(git, ref, 'package.json');
  if (!r.ok) return r.reason === 'path_missing' ? { set: new Set(), missing: true } : { error: r.reason };
  try {
    const p = JSON.parse(r.text);
    const s = p && typeof p === 'object' && p.scripts && typeof p.scripts === 'object' && !Array.isArray(p.scripts) ? p.scripts : {};
    return { set: new Set(Object.keys(s).filter((k) => typeof s[k] === 'string')) };
  } catch { return { error: 'not valid JSON' }; }
}
// Workflow jobs at `ref` -> Map(file -> Set(jobId) | null when unparseable) | null (git failed).
function jobsAt(git, ref) {
  const files = listAt(git, ref, ['.github/workflows']);
  if (files === null) return null;
  const out = new Map();
  for (const f of files.filter((x) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(x))) {
    const r = textAt(git, ref, f);
    const jobs = r.ok ? readWorkflow(r.text.replace(/\r\n/g, '\n'), f) : null;
    out.set(f, jobs ? new Set(jobs.map((j) => j.id)) : null);
  }
  return out;
}

// Section `name` of the profile body: the lines after `## name` up to the next `## ` heading.
function section(lines, name) {
  const i = lines.findIndex((l) => /^ {0,3}##[ \t]+/.test(l) && l.replace(/^ {0,3}##[ \t]+/, '').replace(/[ \t#]+$/, '') === name);
  if (i < 0) return [];
  const out = [];
  for (let j = i + 1; j < lines.length && !/^ {0,3}##[ \t]/.test(lines[j]); j++) out.push(lines[j]);
  return out;
}
// Words a Commands line runs through a package manager: `npm run x`, `npm test|start|stop|restart`, `pnpm|yarn|bun [run] x`. Only names
// that were root scripts at the recorded commit count, so tool calls (`pnpm prisma`) and workspace scripts drop out there.
const PM_CALL = /(?<![A-Za-z0-9_-])(npm|pnpm|yarn|bun)[ \t]+(?:(run|run-script)[ \t]+)?([A-Za-z][A-Za-z0-9:_.-]{0,99})/g;
const NPM_SCRIPT_CMDS = new Set(['test', 'start', 'stop', 'restart']);
function scriptRefs(lines) {
  const names = new Set();
  for (const l of lines) {
    for (const m of l.matchAll(PM_CALL)) {
      const [, pm, run, raw] = m;
      const name = raw.replace(/[.:]+$/, '');
      if (name && (run || pm !== 'npm' || NPM_SCRIPT_CMDS.has(name))) names.add(name);
    }
  }
  return [...names];
}

// A front-matter name adopt could have recorded: not credential-named, a normalised relative path, and accepted by the profile lint.
const nameOk = (f) => typeof f === 'string' && !isCredentialName(f) && !f.startsWith('/') && !f.split('/').some((s) => s === '' || s === '.' || s === '..') && fmFileProblem(f) === null;

// driftCheck({ git, base, root, gitBytes? }) -> { profile, drift: [{ kind, detail, file? }], problems: string[] } (`file`: the rule
// document, for entries about one). `git` is (...argv) => { code, out, err } with untrimmed output (gitSafe); `gitBytes` the same with
// a Buffer `out` (default: makeGitBytes(root)). `root` is only the directory git runs in.
export function driftCheck({ git, base, root, gitBytes } = {}) {
  const res = { profile: false, drift: [], problems: [] };
  const add = (kind, detail, file) => { if (res.drift.length < DRIFT_CAP) res.drift.push(file === undefined ? { kind, detail } : { kind, detail, file: safeName(file, 200) }); };
  const where = `origin/${safeName(base, 60)}`;
  if (!validBase(base)) { res.problems.push('the base branch name is not valid'); return res; }
  let s;
  try { s = specFromBase(git, base, PROFILE_PATH); } catch { res.problems.push(`cannot read ${PROFILE_PATH} on ${where}: git failed`); return res; }
  if (!s.ok) {
    if (s.reason !== 'path_missing') res.problems.push(`cannot read ${PROFILE_PATH} on ${where} (${s.reason})`);
    return res;
  }
  res.profile = true;
  if (typeof s.text !== 'string' || Buffer.byteLength(s.text) > PROFILE_MAX) { add('doc-changed', `the profile is over ${PROFILE_MAX / 1024} KiB and cannot be checked; run adopt again`); return res; }
  const fm = parseFrontMatter(s.text);
  if (!fm.ok) { add('doc-changed', `the profile front matter is missing or malformed (${fm.why}); its source hashes cannot be checked, run adopt again`); return res; }
  let gb = gitBytes;
  if (!gb) { try { gb = makeGitBytes(root); } catch { gb = () => ({ code: 1, out: Buffer.alloc(0) }); } }

  // rule documents: committed bytes on origin/<base> against the recorded hashes
  const known = new Set();
  for (const d of fm.docs) {
    known.add(d.file);
    if (!nameOk(d.file)) { add('doc-changed', `${safeName(d.file)} cannot be checked (not a name adopt records); run adopt again`, d.file); continue; }
    const h = committedHash(git, gb, OR(base), d.file);
    if (h.ok) { if (h.sha256 !== d.sha256) add('doc-changed', `${safeName(d.file)} changed since the profile was written`, d.file); }
    else if (h.reason === 'path_missing') add('doc-removed', `${safeName(d.file)} is no longer on ${where}`, d.file);
    else add('doc-changed', `${safeName(d.file)} cannot be read on ${where} (${h.reason})`, d.file);
  }
  for (const d of fm.skipped) known.add(d.file);
  const docsNow = listAt(git, OR(base), [...RULE_DOC_NAMES, '.cursor/rules']);
  if (docsNow === null) res.problems.push(`cannot list the rule documents on ${where}; new ones were not looked for`);
  else for (const f of docsNow) if (isRuleDoc(f) && !known.has(f) && nameOk(f)) add('doc-changed', `${safeName(f)} is a rule document the profile does not record (added since it was written)`, f);

  // scripts and CI jobs: the recorded commit is the baseline
  const commit = fm.commit;
  let baseline = false;
  if (commit === null) res.problems.push('the profile records no commit, so scripts and CI jobs have no baseline and were not compared; run adopt finish in a git checkout');
  else {
    let v;
    try { v = git('rev-parse', '--verify', '--quiet', `${commit}^{commit}`); } catch { v = { code: 1 }; }
    if (v.code === 0) baseline = true;
    else res.problems.push(`the profile's recorded commit ${commit.slice(0, 12)} is not in this clone (fetch it, or run adopt finish again), so scripts and CI jobs have no baseline and were not compared`);
  }
  if (baseline) {
    const lines = s.text.replace(/\r\n?/g, '\n').split('\n');
    const body = lines.slice(lines.indexOf('---', 1) + 1);
    const then = scriptsAt(git, commit);
    const now = scriptsAt(git, OR(base));
    if (then.error || now.error) res.problems.push(`cannot read package.json ${then.error ? 'at the recorded commit' : `on ${where}`} (${then.error || now.error}); scripts were not compared`);
    else for (const n of scriptRefs(section(body, 'Commands'))) if (then.set.has(n) && !now.set.has(n)) add('script-renamed', `${safeName(n)} is named in Commands and was a package.json script, but ${where} has no such script`);
    const jThen = jobsAt(git, commit);
    const jNow = jobsAt(git, OR(base));
    if (!jThen || !jNow) res.problems.push('cannot list the CI workflows; CI jobs were not compared');
    else {
      for (const [file, ids] of jNow) {
        const before = jThen.has(file) ? jThen.get(file) : new Set();
        if (ids === null) { if (before !== null) res.problems.push(`workflow ${safeName(file)} cannot be parsed on ${where}; its jobs were not compared`); continue; }
        if (before === null) continue; // unparseable at the baseline (adopt reported it then): nothing to compare against
        for (const id of ids) if (!before.has(id)) add('ci-job-added', `CI job ${safeName(id)} in ${safeName(file)} is not in the profile's baseline`);
      }
    }
  }
  return res;
}

// The one `deliver init` warning for a drift result, or null. Names the first changed or removed rule document when there is one.
export function driftWarning(d) {
  if (!d?.profile) return null;
  const n = d.drift.length;
  if (!n) return d.problems?.length ? `project profile drift check incomplete (${safeName(d.problems[0], 160)}); run adopt --check` : null;
  const doc = d.drift.find((x) => typeof x.file === 'string');
  const what = doc ? `older than ${safeName(doc.file)}` : /front matter/.test(d.drift[0].detail) ? 'cannot be checked (malformed front matter)' : `out of date (${d.drift[0].kind})`;
  return `project profile ${what}; run adopt --check (${n} drift item${n === 1 ? '' : 's'})`;
}
