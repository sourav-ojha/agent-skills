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
// The origin must be an exact http origin (scheme, host, port; no path, credentials or trailing slash): the tap compares URL.origin to it.
const httpOrigin = (o) => { if (typeof o !== 'string') return false; try { const u = new URL(o); return u.protocol === 'http:' && u.origin === o; } catch { return false; } };
const ok = config?.v === 1 && Array.isArray(config.server) && config.server.length > 0 && config.server.every((s) => typeof s === 'string')
  && httpOrigin(config.origin) && (config.probe === true || config.probe === false)
  && typeof config.logDir === 'string' && (config.cwd === undefined || (typeof config.cwd === 'string' && config.cwd.startsWith('/'))) && c && ['clientMsg', 'serverResult', 'toModel', 'capture', 'calls'].every((k) => Number.isInteger(c[k]) && c[k] > 0);
if (!ok) fail('config invalid');
const ac = new AbortController();
process.on('SIGTERM', () => ac.abort());
// Slice 0: Claude Code ends a stdio MCP server with SIGINT; without a handler the tap would die and leave the server group running.
process.on('SIGINT', () => ac.abort());
process.exit(await runTap(config, { stdin: process.stdin, stdout: process.stdout, signal: ac.signal }));
