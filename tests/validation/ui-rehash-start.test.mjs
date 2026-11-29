// Re-hash of the browser tools tree at `factory run` start (Phase 1b.2, U50): a changed tree refuses a ui feature with `needs browser`;
// the re-hash runs once per start, and an api-only or cli set never reaches the browser status. No model, no download, no browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SCRIPTS, builderRuns } from './factory-world.mjs';
import { uworld, BVER } from './ui-driver-world.mjs';

const BR = await import(pathToFileURL(path.join(SCRIPTS, 'lib/browser.mjs')).href);
const FX = await import(pathToFileURL(path.join(SCRIPTS, 'factory.mjs')).href);

test('factory run: a one-byte change in the tools tree refuses the ui feature (needs browser); an untouched tree passes the check', async (t) => {
  const w = await uworld(t);
  const pkg = path.join(BR.browserToolsDir(w.fhome, BVER), 'package.json');
  const orig = fs.readFileSync(pkg);
  fs.writeFileSync(pkg, Buffer.concat([orig, Buffer.from(' ')]));
  const bad = w.factory(['run']);
  assert.equal(bad.code, 1, bad.out + bad.err);
  assert.match(bad.out, /refused: FEATURE-001 has scenarios the verifier cannot run \(needs browser\)/);
  assert.match(bad.out, /fix: run factory browser --check/);
  assert.equal(builderRuns(w, 'FEATURE-001').length, 0);
  // `factory scenarios` keeps the cheap status (no re-hash): the tampered tree is not what it reports
  assert.ok(!/unverifiable/.test(w.factory(['scenarios']).out));
  fs.writeFileSync(pkg, orig);
  const ok = w.factory(['run']);
  assert.ok(!/cannot run/.test(ok.out), ok.out);
  assert.ok(builderRuns(w, 'FEATURE-001').length > 0, ok.out);
});

test('unverifiableWhy: the start re-hash runs once however many ui sets; without rehash it never does; an api or cli set never reads the status', () => {
  const calls = [];
  const ctx = { fh: '/x', policy: { app: { start: ['n'], base_url: 'http://127.0.0.1:1', ready: { url: 'http://127.0.0.1:1/' }, ui: { entry: '/' } } }, deps: { browserStatus: (fh, o) => { calls.push(o.rehash); return { ok: true }; } } };
  const ui = { scenarios: [{ kind: 'ui' }] };
  assert.equal(FX.unverifiableWhy(ctx, ui, null, { rehash: true }), null);
  assert.equal(FX.unverifiableWhy(ctx, ui, null, { rehash: true }), null);
  assert.deepEqual(calls, [true], 'one re-hash for two ui features');
  FX.unverifiableWhy(ctx, ui, null);
  assert.deepEqual(calls, [true, false], 'a non-start caller keeps the cheap status');
  FX.unverifiableWhy(ctx, { scenarios: [{ kind: 'api' }] }, null, { rehash: true });
  FX.unverifiableWhy(ctx, { scenarios: [{ kind: 'cli' }] }, null, { rehash: true });
  assert.equal(calls.length, 2, 'api and cli sets do not read the browser status');
});
