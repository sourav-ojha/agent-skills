// Shard 3 of 3 of factory-verify.cases.mjs (see shard.mjs).
import { runShard } from './shard.mjs';

await runShard(3, 3, new URL('./factory-verify.cases.mjs', import.meta.url));
