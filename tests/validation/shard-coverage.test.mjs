// Every heavy test file kept as <name>.cases.mjs must have all of its shard files, k = 1..n, all with the same n. A missing shard would
// silently drop a share of the tests from the full run.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const all = fs.readdirSync(dir);

test('every .cases.mjs has shards 1..n of one n, each importing it with its own k and n', () => {
  const cases = all.filter((f) => f.endsWith('.cases.mjs')).map((f) => f.slice(0, -'.cases.mjs'.length));
  assert.ok(cases.length > 0);
  for (const name of cases) {
    const shards = all.map((f) => f.match(new RegExp(`^${name}\\.s(\\d+)of(\\d+)\\.test\\.mjs$`))).filter(Boolean);
    assert.ok(shards.length >= 2, `${name}: needs at least 2 shards`);
    const n = Number(shards[0][2]);
    assert.equal(shards.length, n, `${name}: ${n} shards expected, ${shards.length} found`);
    assert.deepEqual(shards.map((m) => Number(m[2])), shards.map(() => n), `${name}: all shards share n`);
    assert.deepEqual(shards.map((m) => Number(m[1])).sort((a, b) => a - b), Array.from({ length: n }, (_, i) => i + 1), `${name}: shards 1..${n}`);
    for (const m of shards) assert.match(fs.readFileSync(path.join(dir, m[0]), 'utf8'), new RegExp(`runShard\\(${m[1]}, ${n}, new URL\\('./${name}\\.cases\\.mjs'`), `${m[0]} runs its own k and n`);
  }
});
