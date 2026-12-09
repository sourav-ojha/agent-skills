import test from 'node:test';
import assert from 'node:assert/strict';
import renderList from '../src/pages/list.mjs';

test('renderList joins', () => { assert.equal(renderList(['a', 'b']), '<ul>a, b</ul>'); });
