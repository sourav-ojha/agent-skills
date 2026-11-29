// Shard 2 of 3 of factory-runcontrol-exit.cases.mjs (see shard.mjs).
import { runShard } from './shard.mjs';

await runShard(2, 3, new URL('./factory-runcontrol-exit.cases.mjs', import.meta.url));
