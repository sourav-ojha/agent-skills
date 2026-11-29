// Shard 3 of 3 of delivery-orchestrator.cases.mjs (see shard.mjs).
import { runShard } from './shard.mjs';

await runShard(3, 3, new URL('./delivery-orchestrator.cases.mjs', import.meta.url));
