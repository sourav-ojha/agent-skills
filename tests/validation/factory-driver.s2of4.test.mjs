// Shard 2 of 4 of factory-driver.cases.mjs (see shard.mjs).
import { runShard } from './shard.mjs';

await runShard(2, 4, new URL('./factory-driver.cases.mjs', import.meta.url));
