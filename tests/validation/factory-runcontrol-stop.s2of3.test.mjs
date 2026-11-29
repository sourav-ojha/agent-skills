// Shard 2 of 3 of factory-runcontrol-stop.cases.mjs (see shard.mjs).
import { runShard } from './shard.mjs';

await runShard(2, 3, new URL('./factory-runcontrol-stop.cases.mjs', import.meta.url));
