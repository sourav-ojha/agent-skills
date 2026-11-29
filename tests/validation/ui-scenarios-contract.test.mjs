// `## UI contract` in the spec: extraction, start matching, hash coverage, and feature-intake's mixed-contract warning.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO, tmpDir } from './helpers.mjs';

const cr = await import(path.join(REPO, 'skills', 'delivery-orchestrator', 'core', 'scripts', 'lib', 'criteria.mjs'));

const spec = (block) => `---
id: FEATURE-001
status: draft
---

# Projects

## 10. Acceptance criteria

| ID | Covers | Criterion |
|---|---|---|
| AC-1 | FR-1 | **Given** a user **When** they open projects **Then** a list shows |

## 11. Edge cases

- EC-1: none given shows an empty state

${block}## 13. Security and privacy considerations

Nothing.
`;
const UI = '## UI contract\n\n- `/projects`\n- `/projects/<id>`\n\n';

test('extractCriteria: UI contract patterns, with params set right', () => {
  const c = cr.extractCriteria(spec(UI));
  assert.deepEqual(c.errors, []);
  assert.deepEqual(c.uiContract, [{ segs: ['projects'], params: false }, { segs: ['projects', '<id>'], params: true }]);
  assert.deepEqual(cr.extractCriteria(spec('')).uiContract, []);
  assert.deepEqual(cr.extractCriteria(spec('## UI contract\n\n- `/`\n\n')).uiContract, [{ segs: [''], params: false }]);
});

test('extractCriteria: empty section, no backticks, placeholder and bad path are errors', () => {
  for (const block of ['## UI contract\n\n', '## UI contract\n\n- /projects\n\n', '## UI contract\n\n- `{{path}}`\n\n', '## UI contract\n\n- `/a?b=1`\n\n', '## UI contract\n\n- `projects`\n\n']) {
    const c = cr.extractCriteria(spec(block));
    assert.equal(c.ok, false, block);
    assert.ok(c.errors.some((e) => /UI contract/.test(e)), block);
  }
});

test('matchUiStart matches only fixed entries, exactly', () => {
  const c = cr.extractCriteria(spec(UI)).uiContract;
  assert.equal(cr.matchUiStart(c, '/projects'), true);
  assert.equal(cr.matchUiStart(c, '/projects/7'), false);
  assert.equal(cr.matchUiStart(c, '/projects/<id>'), false);
  assert.equal(cr.matchUiStart(c, '/projects/'), false);
  assert.equal(cr.matchUiStart(c, '/other'), false);
  assert.equal(cr.matchUiStart([], '/projects'), false);
  assert.equal(cr.matchUiStart(c, 5), false);
  assert.equal(cr.matchUiStart(c, '/projects?x=1'), false);
  assert.equal(cr.matchUiStart(cr.extractCriteria(spec('## UI contract\n\n- `/`\n\n')).uiContract, '/'), true);
});

test('changing one UI contract line changes criteriaHash', () => {
  const h = (t) => cr.criteriaHash(cr.extractCriteria(t).sections);
  assert.notEqual(h(spec(UI)), h(spec(UI.replace('/projects`', '/projectz`'))));
  assert.notEqual(h(spec(UI)), h(spec('')));
});

test('feature-intake check warns on a CLI plus UI contract and still passes', () => {
  const FI = path.join(REPO, 'skills', 'feature-intake', 'core', 'scripts', 'fi.mjs');
  const run = (dir, args) => spawnSync('node', [FI, ...args, '--dir', dir], { encoding: 'utf8', env: { ...process.env, SKILL_RUNLOG: '' } });
  const base = fs.readFileSync(path.join(REPO, 'tests', 'fixtures', 'intake', 'valid-minimal.md'), 'utf8').replace(/^status: ready$/m, 'status: draft');
  const withBlocks = (extra) => {
    const dir = tmpDir('fi-ui-');
    fs.mkdirSync(path.join(dir, '.product', 'features'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.product', 'features', 'FEATURE-001.md'), base.replace(/^## 9\./m, `${extra}## 9.`));
    return dir;
  };
  const both = run(withBlocks('## CLI contract\n\n- `seo about`\n\n' + UI), ['check', 'FEATURE-001']);
  assert.equal(both.status, 0, both.stdout + both.stderr);
  assert.match(both.stdout, /a CLI contract and a UI contract/);
  const noHttp = (dir) => { const f = path.join(dir, '.product', 'features', 'FEATURE-001.md'); fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/## HTTP contract[\s\S]*?(?=## UI contract)/, '')); return dir; };
  const only = run(noHttp(withBlocks(UI)), ['check', 'FEATURE-001']);
  assert.equal(only.status, 0, only.stdout + only.stderr);
  assert.doesNotMatch(only.stdout, /mixed contracts|split the feature/);
  // U5: api plus ui is allowed, so an HTTP plus UI contract does not warn
  const httpUi = run(withBlocks(UI), ['check', 'FEATURE-001']);
  assert.equal(httpUi.status, 0, httpUi.stdout + httpUi.stderr);
  assert.match(fs.readFileSync(path.join(REPO, 'tests', 'fixtures', 'intake', 'valid-minimal.md'), 'utf8'), /## HTTP contract/);
  assert.doesNotMatch(httpUi.stdout, /mixed contracts|split the feature/);
  // a CLI contract with both still warns once, naming all three
  const all = run(withBlocks('## CLI contract\n\n- `seo about`\n\n' + UI), ['check', 'FEATURE-001']);
  assert.equal((all.stdout.match(/mixed contracts/g) ?? []).length, 1, all.stdout);
});
