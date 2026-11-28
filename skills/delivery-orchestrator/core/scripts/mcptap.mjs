#!/usr/bin/env node
// Entry for the evaluator's MCP config: `node mcptap.mjs <tap config file>`. Speaks MCP over its own stdio.
import fs from 'node:fs';
import { runTap } from './lib/tap.mjs';

const fail = (msg) => { process.stderr.write(`mcptap: ${msg}\n`); process.exit(2); };
const file = process.argv[2];
if (!file) fail('usage: mcptap.mjs <config.json>');
let config;
try {
  if (fs.lstatSync(file).isSymbolicLink()) fail('config is a symlink');
  config = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch { fail('config unreadable'); }
const c = config?.caps;
const ok = config?.v === 1 && Array.isArray(config.server) && config.server.length > 0 && config.server.every((s) => typeof s === 'string')
  && typeof config.origin === 'string' && typeof config.logDir === 'string' && c && ['clientMsg', 'serverResult', 'toModel', 'capture', 'calls'].every((k) => Number.isInteger(c[k]) && c[k] > 0);
if (!ok) fail('config invalid');
const ac = new AbortController();
process.on('SIGTERM', () => ac.abort());
process.exit(await runTap(config, { stdin: process.stdin, stdout: process.stdout, signal: ac.signal }));
