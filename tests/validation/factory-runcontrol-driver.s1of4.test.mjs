// Shard 1 of 4 of factory-runcontrol-driver.cases.mjs (see shard.mjs).
import { runShard } from './shard.mjs';

await runShard(1, 4, new URL('./factory-runcontrol-driver.cases.mjs', import.meta.url));
