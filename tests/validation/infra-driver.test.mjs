// Phase 1c Task 8 (review I3, I4, M2): the driver around an InfraFault, through the factory harness (verify stub): stepVerify maps
// InfraFault to infra_fault, the hold counts f.infra_holds (count === true only), the recordRunId seam is wired to the lock, the
// third verification is refused after two infra holds, and `deliver retry` of that refusal resets the counter. Docker unreachable
// has its own hold (kind docker).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ready, good, builderRuns, deliverI, verifyCalls, fhLines, SCRIPTS as SCRIPTS_DIR } from './factory-world.mjs';

const ciAgain = (w, n) => w.setGh((s) => { s.checkQueue = [[{ name: 'ci', bucket: 'pass', link: `http://ci/${n}`, state: 'SUCCESS' }]]; });
const infraWorld = (t, text) => ready(t, { specs: { 'FEATURE-001': 'Items one' }, fake: { plan: { 'FEATURE-001': [{ ...good('FEATURE-001'), files: { 'src/FEATURE-001.txt': `${text}\n` } }] } } });

test('factory run: an InfraFault holds (kind infra, counted, no fix round); after two holds the third verification is refused; retry of the refusal resets', (t) => {
  const w = infraWorld(t, 'infra');
  const r = w.factory(['run']);
  assert.equal(r.code, 2, r.out + r.err);
  let f = w.queue().features[0];
  assert.equal(f.state, 'awaiting_human'); assert.equal(f.hold_kind, 'infra');
  assert.equal(f.infra_holds, 1); assert.equal(f.fix_rounds, 0); assert.equal(f.verdict, undefined);
  assert.equal(builderRuns(w, 'FEATURE-001').length, 1, 'no fix round');
  // final review I-5: the redacted fault reason reaches the driver's run log (never the brief)
  assert.match(r.out, /FEATURE-001 infra fault: postgres: docker run failed \(stub\)/);
  // the seams: the run id reached the lock before the (stub) provisioning; the docker client is wired
  const seen = fhLines(w, 'verify-seams.log').map((l) => JSON.parse(l));
  assert.equal(seen.length, 1); assert.equal(seen[0].lockHas, true); assert.equal(seen[0].docker, 'function');
  // second hold
  assert.equal(deliverI(w, ['retry', 'FEATURE-001']).code, 0);
  ciAgain(w, 2);
  w.factory(['run', '--continue']);
  f = w.queue().features[0];
  assert.equal(f.state, 'awaiting_human'); assert.equal(f.hold_kind, 'infra'); assert.equal(f.infra_holds, 2);
  assert.equal(verifyCalls(w).length, 2);
  // third attempt: refused without running verification (hold infra_limit, not counted)
  assert.equal(deliverI(w, ['retry', 'FEATURE-001']).code, 0);
  ciAgain(w, 3);
  w.factory(['run', '--continue']);
  f = w.queue().features[0];
  assert.equal(f.state, 'awaiting_human'); assert.equal(f.hold_kind, 'infra_limit');
  assert.equal(f.infra_holds, 2, 'a refusal is not counted');
  assert.equal(verifyCalls(w).length, 2, 'the third verification never ran');
  // a person fixed Docker and retries the refusal: the counter is reset, verification runs again
  assert.equal(deliverI(w, ['retry', 'FEATURE-001']).code, 0);
  assert.equal(w.queue().features[0].infra_holds, 0);
  ciAgain(w, 4);
  w.factory(['run', '--continue']);
  f = w.queue().features[0];
  assert.equal(verifyCalls(w).length, 3);
  assert.equal(f.hold_kind, 'infra'); assert.equal(f.infra_holds, 1);
});

test('factory run: Docker unreachable holds with its own text (kind docker), no fix round, no infra count', (t) => {
  const w = infraWorld(t, 'nodocker');
  const r = w.factory(['run']);
  assert.equal(r.code, 2, r.out + r.err);
  const f = w.queue().features[0];
  assert.equal(f.state, 'awaiting_human'); assert.equal(f.hold_kind, 'docker');
  assert.match(f.reason, /Docker is not reachable/);
  assert.equal(f.infra_holds, undefined); assert.equal(f.fix_rounds, 0);
  assert.ok(!fs.existsSync(path.join(w.fhome, 'verify-seams.log')));
});

test('stepVerify logs the redacted service faults a verification reports (service_faults), driver-side only', async () => {
  const F = await import(path.join(SCRIPTS_DIR, 'factory.mjs'));
  const lines = [];
  F.logVerifyFaults({ out: (m) => lines.push(m) }, 'FEATURE-001', null, { service_faults: ['redis: restart failed (code 1): see /Users/x/secret/path', 'postgres: clone timed out password=hunter2'] });
  assert.deepEqual(lines, ['FEATURE-001 service fault: redis: restart failed (code 1): see <path>', 'FEATURE-001 service fault: postgres: clone timed out <secret>']);
  const more = [];
  F.logVerifyFaults({ out: (m) => more.push(m) }, 'FEATURE-002', Object.assign(new Error('a\nb'), {}), { service_faults: Array.from({ length: 20 }, (_, i) => `f${i}`) });
  assert.equal(more.length, 10, 'capped');
  assert.ok(more.every((l) => !l.includes('\n')), 'one line each');
});
