// Test sharding. A heavy test file is kept as <name>.cases.mjs (it imports `test` from here instead of node:test) and run as several
// <name>.s<k>of<n>.test.mjs files, each in its own node --test worker. Shard k of n registers the tests whose registration index
// is k-1 modulo n, so the shards cover every test exactly once (shard-coverage.test.mjs checks that every cases file has all of its shard files).
import nodeTest from 'node:test';

let index = 0;

export default function test(...args) {
  const spec = globalThis.__TEST_SHARD; // { k, n }, set by runShard before the cases are imported; read per call, not at load
  const mine = !spec || index % spec.n === spec.k - 1;
  index += 1;
  return mine ? nodeTest(...args) : undefined;
}

// Run shard k of n of a cases module. Called from a shard file with top-level await.
export async function runShard(k, n, casesUrl) {
  globalThis.__TEST_SHARD = { k, n };
  await import(casesUrl);
}

