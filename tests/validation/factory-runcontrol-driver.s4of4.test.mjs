// Shard 4 of 4 of factory-runcontrol-driver.cases.mjs (see shard.mjs).
import { runShard } from './shard.mjs';

await runShard(4, 4, new URL('./factory-runcontrol-driver.cases.mjs', import.meta.url));
