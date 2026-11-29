// Shard 1 of 2 of factory-probe.cases.mjs (see shard.mjs).
import { runShard } from './shard.mjs';

await runShard(1, 2, new URL('./factory-probe.cases.mjs', import.meta.url));
