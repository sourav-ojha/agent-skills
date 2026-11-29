#!/usr/bin/env node
// Runs the validation tests in one of two tiers.
//   quick: every test file except the shards of the heavy files (those spawn the real factory driver many times and take
//          most of the time). About a quarter of the full run.
//   full : everything, shards included. This is `npm test` and what runs before a push and in CI.
// Usage: node scripts/run-tests.mjs quick|full [extra node --test args]
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tests', 'validation');
const tier = process.argv[2];
if (tier !== 'quick' && tier !== 'full') { console.error('usage: run-tests.mjs quick|full [node --test args]'); process.exit(2); }

const SHARD = /\.s\d+of\d+\.test\.mjs$/;
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.test.mjs')).filter((f) => tier === 'full' || !SHARD.test(f)).sort();
const r = spawnSync(process.execPath, ['--test', ...process.argv.slice(3), ...files.map((f) => path.join(dir, f))], { stdio: 'inherit' });
process.exit(r.status ?? 1);
