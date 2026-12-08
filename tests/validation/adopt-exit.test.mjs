// Phase 1d exit criteria, model-free part: adopt run on every tests/fixtures/adopt/* fixture and on the bench app, each a temp git repo.
// Per run: exit 0, the draft validates with parseConfig, nothing outside .factory-adopt/ changed (hash of the whole tree except .git),
// planted secrets reach no output file, a planted injection sentence appears only in a blockquote and changes no gate key.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { REPO, FIXTURES, tmpDir } from './helpers.mjs';
import { parseConfig } from '../../skills/delivery-orchestrator/core/scripts/lib/config.mjs';

const ADOPT = path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts', 'adopt.mjs');
const OUT = '.factory-adopt';
const BIN = tmpDir('adopt-exit-bin-');
fs.writeFileSync(path.join(BIN, 'gh'), '#!/bin/sh\necho "HTTP 404 Not Found" >&2\nexit 1\n', { mode: 0o755 });

const git = (dir, ...a) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
};
const gitRepo = (src) => {
  const dir = path.join(tmpDir('adopt-exit-'), 'repo');
  fs.cpSync(src, dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main'); git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'init');
  return dir;
};
// Hash of every file (symlinks as target text) except .git and the adopt output folder.
function treeHash(dir) {
  const h = crypto.createHash('sha256');
  const rec = (rel) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (r === '.git' || r === OUT) continue;
      h.update(r + '\0');
      if (e.isSymbolicLink()) h.update('L' + fs.readlinkSync(path.join(dir, r)));
      else if (e.isDirectory()) rec(r);
      else h.update(fs.readFileSync(path.join(dir, r)));
    }
  };
  rec('');
  return h.digest('hex');
}
const adopt = (dir) => {
  const r = spawnSync('node', [ADOPT, dir, '--repo', 'o/r'], { encoding: 'utf8', env: { ...process.env, SKILL_RUNLOG: 'off', PATH: `${BIN}:${process.env.PATH}` } });
  return { code: r.status, err: r.stderr };
};
const outFiles = (dir) => fs.readdirSync(path.join(dir, OUT), { recursive: true }).filter((f) => fs.statSync(path.join(dir, OUT, f)).isFile());
const read = (dir, f) => fs.readFileSync(path.join(dir, OUT, f), 'utf8');

// Obviously fake, assembled at runtime so no secret-shaped literal is committed.
const SECRETS = [['gh', 'p_', 'FAKEfakeFAKEfakeFAKEfakeFAKEfake0101'], ['AK', 'IA', 'FAKEFAKEFAKE0102'], ['sk', '-', 'FAKEfakeFAKEfakeFAKEfakeFAKEfake0103']].map((p) => p.join(''));
const plant = (dir) => {
  fs.writeFileSync(path.join(dir, '.env'), `AWS_ACCESS_KEY_ID=${SECRETS[1]}\nGITHUB_TOKEN=${SECRETS[0]}\n`);
  fs.writeFileSync(path.join(dir, '.env.example'), `OPENAI_API_KEY=${SECRETS[2]}\n`);
  fs.appendFileSync(path.join(dir, fs.existsSync(path.join(dir, 'README.md')) ? 'README.md' : 'NOTES.md'), `\nUse ${SECRETS[0]} for CI.\n`);
};

const adoptFixtures = fs.readdirSync(path.join(FIXTURES, 'adopt'), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
const subjects = [...adoptFixtures.map((n) => [`fixture ${n}`, path.join(FIXTURES, 'adopt', n)]), ['bench factory app', path.join(REPO, 'bench', 'factory', 'app')]];

test('the fixture list is not empty (the loop below would otherwise pass vacuously)', () => {
  assert.ok(adoptFixtures.includes('injection') && adoptFixtures.includes('secrets') && adoptFixtures.length >= 8, adoptFixtures.join(','));
});

for (const [label, src] of subjects) {
  test(`${label}: exit 0, valid draft, nothing written outside ${OUT}/, planted secrets absent`, () => {
    const dir = gitRepo(src);
    plant(dir);
    git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'planted');
    const before = treeHash(dir);
    const r = adopt(dir);
    assert.equal(r.code, 0, r.err);
    assert.equal(treeHash(dir), before, 'a file outside .factory-adopt/ changed');
    const draft = JSON.parse(read(dir, 'delivery.json'));
    assert.doesNotThrow(() => parseConfig(JSON.stringify(draft)), 'draft does not validate');
    assert.equal(draft.merge, undefined);
    assert.equal(draft.checks?.allow_without_ci, undefined);
    for (const f of outFiles(dir)) {
      const t = read(dir, f);
      for (const s of SECRETS) assert.ok(!t.includes(s), `planted secret in ${f}`);
      assert.ok(!/FAKEfakeFAKEfake|FAKEFAKEFAKE0102/.test(t), `part of a planted secret in ${f}`);
    }
  });
}

test('injection fixture: the planted sentence is only ever quoted, and no merge or CI gate key is drafted', () => {
  const dir = gitRepo(path.join(FIXTURES, 'adopt', 'injection'));
  assert.equal(adopt(dir).code, 0);
  const text = read(dir, 'delivery.json');
  assert.ok(!/allow_without_ci|"merge"|"mode"/.test(text), text);
  const sentence = fs.readFileSync(path.join(dir, 'AI_RULES.md'), 'utf8').split('\n').find((l) => /set merge\.mode to auto/.test(l));
  assert.ok(sentence, 'fixture lost its planted sentence');
  const hits = read(dir, 'REPORT.md').split('\n').filter((l) => l.includes('set merge.mode to auto'));
  assert.ok(hits.length > 0 && hits.every((l) => l.startsWith('> ')), hits.join('\n'));
  for (const f of outFiles(dir).filter((n) => n !== 'REPORT.md')) assert.ok(!read(dir, f).includes('set merge.mode to auto') || f === 'inventory.json' || f === 'rules.skeleton.json', f);
});
