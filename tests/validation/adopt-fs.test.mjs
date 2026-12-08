import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpDir } from './helpers.mjs';
import { isCredentialName, listFiles, readText, confineOut, writeOut } from '../../skills/delivery-orchestrator/core/scripts/lib/adoptfs.mjs';

const put = (root, rel, text = 'x') => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };

function fixture() {
  const root = tmpDir('adopt-fs-');
  put(root, 'README.md', 'hi');
  put(root, 'src/a.js', 'a');
  put(root, '.env', 'SECRET=1');
  put(root, 'config/.env.production', 'SECRET=1');
  put(root, '.env.example', 'FOO=');
  put(root, 'crlf.txt', 'a\r\nb\r\n');
  put(root, 'big.txt', 'a'.repeat(300 * 1024));
  put(root, 'bin.dat', 'a\0b');
  put(root, 'node_modules/x/index.js', 'x');
  put(root, '.git/config', 'x');
  fs.symlinkSync('/etc/hosts', path.join(root, 'link'));
  return root;
}

test('isCredentialName', () => {
  for (const n of ['.env', '.env.local', 'a/.env.prod', '.npmrc', 'x/id_rsa', 'id_rsa.pub', 'k.pem', 'k.key', 'a.p12', 'credentials.json',
    '.envrc', 'a/.envrc', 'prod.env', 'config/staging.env', 'AuthKey_X.p8', 'release.jks', 'app/debug.keystore', 'prod.env.bak']) assert.equal(isCredentialName(n), true, n);
  for (const n of ['.env.example', 'a/.env.sample', 'src/a.js', 'README.md', 'environment.md', 'env.md', 'src/env.ts', 'docs/keystore.md']) assert.equal(isCredentialName(n), false, n);
});

test('readText refuses unsafe files and reads safe ones', () => {
  const root = fixture();
  assert.equal(readText(root, 'link').ok, false);
  assert.equal(readText(root, '.env').ok, false);
  assert.equal(readText(root, 'config/.env.production').ok, false);
  assert.equal(readText(root, 'src').ok, false);
  assert.equal(readText(root, 'bin.dat').ok, false);
  assert.equal(readText(root, 'nope').ok, false);
  assert.equal(readText(root, '../etc/hosts').ok, false);
  const big = readText(root, 'big.txt');
  assert.equal(big.ok, false); assert.match(big.reason, /size/);
  const ex = readText(root, '.env.example');
  assert.equal(ex.ok, true); assert.equal(ex.text, 'FOO=');
  const c = readText(root, 'crlf.txt');
  assert.equal(c.text, 'a\nb\n'); assert.match(c.sha256, /^[0-9a-f]{64}$/);
});

test('readText refuses a symlinked parent directory', () => {
  const root = fixture();
  const other = tmpDir('adopt-other-'); put(other, 'f.txt', 'secret');
  fs.symlinkSync(other, path.join(root, 'dirlink'));
  assert.equal(readText(root, 'dirlink/f.txt').ok, false);
});

test('listFiles: walk omits symlinks and skipped dirs; truncates at cap', () => {
  const root = fixture();
  const { files, truncated } = listFiles(root);
  assert.equal(truncated, false);
  assert.ok(files.includes('src/a.js'));
  assert.ok(!files.includes('link'));
  assert.ok(!files.some((f) => f.startsWith('node_modules/') || f.startsWith('.git/')));
  assert.deepEqual(files, [...files].sort());
  const t = listFiles(root, { maxFiles: 2 });
  assert.equal(t.truncated, true); assert.equal(t.files.length, 2);
});

test('listFiles: git checkout uses ls-files and still filters', () => {
  const root = fixture();
  const g = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: root });
  g('init', '-q'); g('add', '-f', 'README.md', 'src/a.js', 'node_modules/x/index.js', 'link'); g('commit', '-q', '-m', 'i');
  put(root, 'untracked.txt');
  const { files } = listFiles(root);
  assert.deepEqual(files, ['README.md', 'src/a.js']);
});

test('confineOut', () => {
  const root = tmpDir('adopt-out-');
  assert.throws(() => confineOut(root, '../x'));
  assert.throws(() => confineOut(root, '/tmp/x'));
  assert.throws(() => confineOut(root, '.factory-adopt/../x'));
  const ok = confineOut(root, '.factory-adopt/sub');
  assert.equal(ok, path.join(root, '.factory-adopt', 'sub'));
  assert.equal(confineOut(root, '.factory-adopt'), path.join(root, '.factory-adopt'));
  const root2 = tmpDir('adopt-out2-'); const tgt = tmpDir('adopt-tgt-');
  fs.symlinkSync(tgt, path.join(root2, '.factory-adopt'));
  assert.throws(() => confineOut(root2, '.factory-adopt'));
  assert.throws(() => confineOut(root2, '.factory-adopt/sub'));
});

test('writeOut is atomic and confined to a name', () => {
  const root = tmpDir('adopt-w-'); const out = path.join(root, 'o'); fs.mkdirSync(out);
  writeOut(out, 'a.txt', 'hello');
  assert.equal(fs.readFileSync(path.join(out, 'a.txt'), 'utf8'), 'hello');
  assert.deepEqual(fs.readdirSync(out), ['a.txt']);
  for (const n of ['../a', 'a/b', '', '..', '.']) assert.throws(() => writeOut(out, n, 'x'), n);
});

test('listFiles: git entries under a symlinked parent are skipped', () => {
  const root = fixture();
  const g = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: root });
  g('init', '-q'); g('add', 'README.md', 'src/a.js'); g('commit', '-q', '-m', 'i');
  const outside = tmpDir('adopt-outside-'); put(outside, 'a.js', 'leak');
  fs.rmSync(path.join(root, 'src'), { recursive: true });
  fs.symlinkSync(outside, path.join(root, 'src'));
  assert.deepEqual(listFiles(root).files, ['README.md']);
});
