// Shard 2 of 2 of ui-scenarios-driver-runcontrol.cases.mjs (see shard.mjs).
import { runShard } from './shard.mjs';

await runShard(2, 2, new URL('./ui-scenarios-driver-runcontrol.cases.mjs', import.meta.url));
