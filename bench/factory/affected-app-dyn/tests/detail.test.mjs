import test from 'node:test';
import assert from 'node:assert/strict';
import renderDetail from '../src/pages/detail.mjs';

test('renderDetail shows the trimmed name', () => { assert.equal(renderDetail({ name: ' a ' }), '<h1>a</h1>'); });
