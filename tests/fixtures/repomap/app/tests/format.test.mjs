import test from 'node:test';
import assert from 'node:assert/strict';
import { formatName } from '../src/lib/format.mjs';

test('formatName trims', () => { assert.equal(formatName(' a '), 'a'); });
