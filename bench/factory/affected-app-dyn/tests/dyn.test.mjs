import test from 'node:test';
import assert from 'node:assert/strict';
import { load } from '../src/dyn.mjs';

test('load finds a module chosen at runtime', async () => { assert.equal((await load('./lib/runtime.mjs')).RUNTIME, 'runtime'); });
