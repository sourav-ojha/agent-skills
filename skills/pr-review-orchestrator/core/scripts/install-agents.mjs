#!/usr/bin/env node
// Installs the seven PR-review specialists as Claude Code agents (pr-*.md) from core/specialists/.
// Optional: without them the orchestrator dispatches generic sub-agents with the same specialist files as instructions.
// usage: node install-agents.mjs --scope user|project [--project-dir DIR] [--dry-run] [--remove] [--force]
//   A file identical to the shipped one is left alone. A file identical to an EARLIER shipped version (core/specialists/shipped-hashes.json)
//   is upgraded. Any other existing file is treated as your edit: left alone and reported as a conflict (exit 1) unless --force.
//   A path that is not a readable regular file is never touched, even with --force.
//   --remove deletes only files identical to a shipped version, so a file you edited is never deleted.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CORE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOOLS = { read: ['Read'], search: ['Grep', 'Glob'], edit: ['Edit', 'Write'], shell: ['Bash'], 'shell-readonly': ['Bash'] };
const NAME_RE = /^pr-[a-z0-9]+(-[a-z0-9]+)*$/;

export function loadSpecialists() {
  const list = JSON.parse(fs.readFileSync(path.join(CORE, 'specialists', 'specialists.json'), 'utf8')).specialists;
  return list.map((s) => {
    if (!NAME_RE.test(s.name)) throw new Error(`invalid specialist name: ${JSON.stringify(s.name)}`);
    return { ...s, body: fs.readFileSync(path.join(CORE, 'specialists', `${s.name}.md`), 'utf8') };
  });
}

// One line of frontmatter: quote only when plain YAML would misread it (indicator characters, ": ", " #", a trailing colon,
// values YAML types as null/bool/number, unicode line breaks), so the common case stays readable.
const yamlLine = (v) => (/^[\s\-?:,\[\]{}#&*!|>'"%@`]|: | #|:$|\s$|[\u0085\u2028\u2029]|^(~|null|true|false|yes|no|on|off|[-+]?[0-9][0-9._e+-]*)$/i.test(v) ? JSON.stringify(v) : v);
export const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
export const shippedHashes = () => JSON.parse(fs.readFileSync(path.join(CORE, 'specialists', 'shipped-hashes.json'), 'utf8'));

export function renderClaude(s) {
  if (/[\r\n\u0085\u2028\u2029]/.test(s.description)) throw new Error(`${s.name}: description must be one line`);
  const tools = [...new Set(s.capabilities.flatMap((c) => TOOLS[c] || []))];
  if (!tools.length) throw new Error(`${s.name}: no tools`);
  return ['---', `name: ${s.name}`, `description: ${yamlLine(s.description)}`, `tools: ${tools.join(', ')}`, 'model: inherit', '---', '', s.body].join('\n');
}

function main() {
  const a = process.argv.slice(2);
  const opt = (k) => { const i = a.indexOf(`--${k}`); return i === -1 ? undefined : a[i + 1]; };
  const scope = opt('scope');
  if (!['user', 'project'].includes(scope)) { console.error('usage: install-agents.mjs --scope user|project [--project-dir DIR] [--dry-run] [--remove] [--force]'); process.exit(1); }
  const projectDir = path.resolve(opt('project-dir') || '.');
  const dir = path.join(scope === 'user' ? os.homedir() : projectDir, '.claude', 'agents');
  const dry = a.includes('--dry-run'), remove = a.includes('--remove'), force = a.includes('--force');
  const specs = loadSpecialists();
  // A cloned project could ship .claude (or the agent files) as symlinks pointing elsewhere: never write or delete through one.
  // User scope only checks the agent files themselves, since ~/.claude is often a deliberate dotfiles link.
  const isLink = (q) => { try { return fs.lstatSync(q).isSymbolicLink(); } catch { return false; } };
  const checkRoot = () => {
    if (scope !== 'project') return;
    for (let q = dir; q.startsWith(projectDir + path.sep); q = path.dirname(q)) if (isLink(q)) { console.error(`install-agents: refusing ${q}: it is a symbolic link`); process.exit(1); }
  };
  const files = specs.map((s) => path.join(dir, `${s.name}.md`));
  checkRoot();
  for (const file of files) if (isLink(file)) { console.error(`install-agents: refusing ${file}: it is a symbolic link`); process.exit(1); } // check everything before touching anything
  if (!dry && !remove) { fs.mkdirSync(dir, { recursive: true }); checkRoot(); }
  // Render everything first, so a bad manifest entry stops the run before any file is written.
  const texts = specs.map(renderClaude);
  const known = shippedHashes();
  // absent | file (readable regular file) | other (directory, unreadable, anything else): other is never touched.
  const inspect = (f) => {
    let st;
    try { st = fs.lstatSync(f); } catch (e) { return e.code === 'ENOENT' ? { kind: 'absent' } : { kind: 'other' }; }
    if (!st.isFile()) return { kind: 'other' };
    try { return { kind: 'file', text: fs.readFileSync(f, 'utf8') }; } catch { return { kind: 'other' }; }
  };
  let conflicts = 0;
  specs.forEach((s, i) => {
    const file = files[i], text = texts[i], cur = inspect(file);
    if (cur.kind === 'other') { conflicts++; console.log(`skipped ${file} (not a readable regular file; left as is, deal with it by hand)`); return; }
    const mine = cur.kind === 'file' && (cur.text === text || (known[s.name] || []).includes(sha(cur.text)));
    if (remove) {
      if (cur.kind === 'absent') console.log(`absent ${file}`);
      else if (!mine) { conflicts++; console.log(`kept ${file} (not an unedited shipped version; delete it by hand if you want it gone)`); }
      else { if (!dry) fs.rmSync(file, { force: true }); console.log(`remove ${file}`); }
      return;
    }
    if (cur.kind === 'file' && cur.text === text) { console.log(`unchanged ${file}`); return; }
    if (cur.kind === 'file' && !mine && !force) { conflicts++; console.log(`conflict ${file} (differs from every shipped version, so it looks edited; left as is, use --force to overwrite)`); return; }
    if (!dry) {
      const F = fs.constants, tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, text, { flag: F.O_WRONLY | F.O_CREAT | F.O_EXCL | (F.O_NOFOLLOW || 0) });
      fs.renameSync(tmp, file);
    }
    console.log(`${dry ? 'would ' : ''}${cur.kind === 'file' ? (mine ? 'upgrade' : 'overwrite') : 'write'} ${file}`);
  });
  if (conflicts) process.exit(1);
}
// Compare real paths: the script may be reached through a symlink (a symlinked skills folder, or /var -> /private/var on macOS).
const isMain = () => { try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (process.argv[1] && isMain()) main();
