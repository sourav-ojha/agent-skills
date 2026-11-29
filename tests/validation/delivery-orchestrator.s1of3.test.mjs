// Shard 1 of 3 of delivery-orchestrator.cases.mjs (see shard.mjs).
import { runShard } from './shard.mjs';

await runShard(1, 3, new URL('./delivery-orchestrator.cases.mjs', import.meta.url));
