// Install-time safety: what installing, packaging or validating a skill may write, follow or pre-approve.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO, tmpDir } from './helpers.mjs';
import { checkRepoUrl } from '../../scripts/lib/skillsync.mjs';

const node = (args, opt = {}) => spawnSync('node', args, { encoding: 'utf8', ...opt });
const validate = (root) => node([path.join(REPO, 'scripts/validate-skills.mjs'), root, '--json']);

// ---- the five agent installers must never write or delete through a symbolic link ------------------------------------------
const INSTALLERS = [
  { skill: 'product-intelligence', extra: ['--agent', 'claude-code'] },
  { skill: 'growth-strategy', extra: ['--agent', 'claude-code'] },
  { skill: 'experience-audit', extra: [] },
  { skill: 'implementer', extra: [] },
  { skill: 'pr-review-orchestrator', extra: [] },
];
const run = (skill, extra, proj, ...more) => node([path.join(REPO, 'skills', skill, 'core/scripts/install-agents.mjs'), '--scope', 'project', '--project-dir', proj, ...extra, ...more]);

for (const { skill, extra } of INSTALLERS) {
  // a cloned project may ship any level of the agent folder as a link, dangling or not
  for (const level of ['.claude', '.claude/agents']) {
    for (const dangling of [false, true]) {
      for (const more of [[], ['--remove']]) {
        test(`${skill}: ${more[0] || 'install'} refuses a project whose ${level} is a ${dangling ? 'dangling ' : ''}symlink, and touches nothing outside`, () => {
          const proj = tmpDir('ia-proj-');
          const outside = path.join(tmpDir('ia-out-'), 'target');
          if (!dangling) fs.mkdirSync(outside);
          if (level === '.claude/agents') fs.mkdirSync(path.join(proj, '.claude'));
          fs.symlinkSync(outside, path.join(proj, level));
          const r = run(skill, extra, proj, ...more);
          assert.notEqual(r.status, 0, r.stdout);
          assert.match(r.stderr, /symbolic link/);
          assert.ok(!dangling ? fs.readdirSync(outside).length === 0 : !fs.existsSync(outside), 'nothing was created behind the link');
        });
      }
    }
  }

  test(`${skill}: install-agents refuses an agent file that is a symlink, and leaves its target alone`, () => {
    const proj = tmpDir('ia-proj-');
    assert.equal(run(skill, extra, proj).status, 0);
    const dir = path.join(proj, '.claude', 'agents');
    const file = path.join(dir, fs.readdirSync(dir)[0]);
    const victim = path.join(tmpDir('ia-victim-'), 'precious.txt');
    fs.writeFileSync(victim, 'keep me\n');
    fs.rmSync(file);
    fs.symlinkSync(victim, file);
    for (const more of [[], ['--remove']]) {
      const r = run(skill, extra, proj, ...more);
      assert.notEqual(r.status, 0, `${more.join(' ')}: ${r.stdout}`);
      assert.match(r.stderr, /symbolic link/);
      assert.equal(fs.readFileSync(victim, 'utf8'), 'keep me\n', 'the link target is untouched');
    }
  });

  test(`${skill}: install-agents still installs and removes in a normal project`, () => {
    const proj = tmpDir('ia-proj-');
    assert.equal(run(skill, extra, proj).status, 0);
    const dir = path.join(proj, '.claude', 'agents');
    assert.ok(fs.readdirSync(dir).length > 0);
    assert.equal(run(skill, extra, proj, '--remove').status, 0);
    assert.deepEqual(fs.readdirSync(dir), []);
  });
}

// ---- the validator: no symlinks in a skill, and no unscoped Bash pre-approved by a slash command --------------------------
function skillRoot(mutate) {
  const root = tmpDir('sec-root-');
  fs.cpSync(path.join(REPO, 'skills', 'implementer'), path.join(root, 'implementer'), { recursive: true });
  mutate(root);
  return root;
}
const errorsOf = (r) => JSON.parse(r.stdout).errors.map((x) => x.msg);

test('validator: a symlink anywhere inside a skill is an error (a packaged archive could carry the target)', () => {
  const root = skillRoot((r) => fs.symlinkSync('/etc/hosts', path.join(r, 'implementer', 'references-link.md')));
  const r = validate(root);
  assert.notEqual(r.status, 0);
  assert.ok(errorsOf(r).some((m) => /symlink/i.test(m)), r.stdout);
});

test('validator: the same skill without the symlink is clean of that error', () => {
  const r = validate(skillRoot(() => {}));
  assert.ok(!errorsOf(r).some((m) => /symlink/i.test(m)), r.stdout);
});

function commandRoot(frontmatter) {
  const base = tmpDir('sec-cmd-');
  fs.cpSync(path.join(REPO, 'skills', 'implementer'), path.join(base, 'skills', 'implementer'), { recursive: true });
  fs.mkdirSync(path.join(base, 'commands'));
  fs.writeFileSync(path.join(base, 'commands', 'x.md'), frontmatter);
  return path.join(base, 'skills');
}
const cmdErrors = (fm) => errorsOf(validate(commandRoot(fm))).filter((m) => /allowed-tools/.test(m));
const doc = (tools) => `---\ndescription: x\n${tools}\n---\nbody\n`;

test('validator: a slash command may pre-approve only the exact read-only commands', () => {
  for (const ok of ['allowed-tools: Read, Grep', 'allowed-tools: [Read,\n  Bash(gh pr view:*)]', 'allowed-tools: Bash(gh pr view:*), Bash(git  merge-base:*), Read', 'allowed-tools:\n  - Read\n  - Bash(gh pr diff:*)', 'allowed-tools: [Read, Bash(git status:*)]']) assert.deepEqual(cmdErrors(doc(ok)), [], ok);
});

test('validator: bare Bash, wildcards, broad prefixes and write-capable commands are errors in every YAML form', () => {
  const bad = [
    'allowed-tools: Bash, Read', 'allowed-tools: Bash(*), Read', 'allowed-tools: Bash(:*)',
    'allowed-tools: Bash(git:*)', 'allowed-tools: Bash(gh:*)', 'allowed-tools: Bash(node:*)', 'allowed-tools: Bash(sh:*)',
    'allowed-tools: Bash(git push:*)', 'allowed-tools: Bash(git branch:*)', 'allowed-tools: Bash(git -C . push:*)', 'allowed-tools: Bash(gh api:*)', 'allowed-tools: Bash(gh pr merge:*)',
    'allowed-tools: Bash(git diff:*)', 'allowed-tools: Bash(git show:*)', 'allowed-tools: Bash(git log:*)', 'allowed-tools: Bash(git symbolic-ref:*)',
    'allowed-tools: Bash(gh pr view)', 'allowed-tools: Bash(gh pr view:x)',
    'allowed-tools:\n  - Read\n  - Bash', 'allowed-tools: Read\nallowed-tools: Bash', '"allowed-tools": Bash', "'allowed-tools': Bash", 'allowed_tools: Bash', 'allowed-tools: &t Bash', 'allowed-tools: "Bash"', "allowed-tools: 'Bash'", 'allowed-tools: Read # Bash', 'allowed-tools: Read\n"x": 1\n', '"allowed\\x2dtools": Bash', 'allowed-tools: [Read,\n"Bash"]', 'allowed-tools: [Read,\nBash]', 'allowed-tools: Bаsh', 'Allowed-Tools: Bash', 'allowed-tools: Read\nBash', 'allowed-tools: {a: Bash}', 'allowed-tools: |\n  Bash', 'allowed-tools: *t', 'allowed-tools: !!str Bash', 'allowed-tools: [Read,\n  Bash]', 'allowed-tools: >-\n  Bash', 'allowed-tools: Write, Read', 'allowed-tools: Edit',
  ];
  for (const b of bad) assert.ok(cmdErrors(doc(b)).length > 0, b);
  assert.ok(cmdErrors(doc('allowed-tools: Bash').replace(/\n/g, '\r\n')).length > 0, 'CRLF file');
});

test('validator: a command whose frontmatter cannot be read is an error, not a pass', () => {
  assert.ok(cmdErrors('---\ndescription: x\nallowed-tools: Bash\nbody with no closing marker\n').length > 0, 'unclosed frontmatter');
  assert.ok(cmdErrors('\uFEFF' + doc('allowed-tools: Bash')).length > 0, 'BOM before the frontmatter');
  assert.deepEqual(cmdErrors('no frontmatter at all\n'), []);
});

test('the repository slash commands pass the validator (read-only pre-approvals only)', () => {
  const r = node([path.join(REPO, 'scripts/validate-skills.mjs'), '--json']);
  assert.deepEqual(JSON.parse(r.stdout).errors.filter((e) => /^commands\//.test(e.skill)), []);
  for (const f of fs.readdirSync(path.join(REPO, 'commands'))) assert.match(fs.readFileSync(path.join(REPO, 'commands', f), 'utf8'), /^allowed-tools:.*Bash\(gh pr view:\*\)/m, f);
});

test('validator: a skill that is itself a symlink, or a link inside node_modules, is an error', () => {
  const outside = tmpDir('sec-skill-out-');
  fs.cpSync(path.join(REPO, 'skills', 'implementer'), path.join(outside, 'real'), { recursive: true });
  const root = tmpDir('sec-root-');
  fs.symlinkSync(path.join(outside, 'real'), path.join(root, 'linked'));
  assert.ok(errorsOf(validate(root)).some((m) => /symlink/i.test(m)));
  const root2 = skillRoot((r) => { fs.mkdirSync(path.join(r, 'implementer', 'node_modules')); fs.symlinkSync('/etc/hosts', path.join(r, 'implementer', 'node_modules', 'y')); });
  assert.ok(errorsOf(validate(root2)).some((m) => /symlink/i.test(m)));
});

// ---- the packager ------------------------------------------------------------------------------------------------------
test('package-skill refuses a name that leaves skills/', () => {
  for (const bad of ['../scripts', '..', 'implementer/../../tests', '/etc', 'Implementer', 'a b']) {
    const r = node([path.join(REPO, 'scripts/package-skill.mjs'), bad]);
    assert.notEqual(r.status, 0, bad);
    assert.match(r.stderr, /invalid skill name|no such skill/, bad);
  }
});

// ---- vendoring: an upstream URL must not be able to smuggle an ssh option -------------------------------------------------
test('checkRepoUrl accepts ordinary upstreams and refuses hosts that ssh would read as options', () => {
  for (const ok of ['https://github.com/o/r.git', 'ssh://git@github.com/o/r.git', 'git@github.com:o/r.git', 'file:///tmp/r', 'https://github.com:443/o/r', 'ssh://git@[::1]:22/o/r', 'ssh://user@host.example.com/o/r']) assert.ok(checkRepoUrl(ok), ok);
  for (const bad of ['git@-oProxyCommand=touch /tmp/x:r', 'ssh://-oProxyCommand=x/r', 'ssh://git@-oProxyCommand=x/r', 'ssh://-oProxyCommand=x@host/r', 'ssh://a@b@-oX/r', 'ssh://a@-oX@host/r', 'ssh://host%2d/r', 'ssh://-oX:22/r', 'ssh://[::1/r', 'https://host name/r', 'https://h\\evil/r', 'git@host name:r', 'git@-oX:r', 'git@a@b:r', 'file://', 'ssh://', 'https://user@-x/r', 'https://-x/r', 'ext::sh -c id', '-u', 'http://github.com/o/r', '/etc/passwd']) assert.ok(!checkRepoUrl(bad), bad);
});
