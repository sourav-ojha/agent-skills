import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('the accent token is the brand blue', () => {
  const css = fs.readFileSync(new URL('../styles/tokens.css', import.meta.url), 'utf8');
  assert.match(css, /--accent: #0a66c2;/);
});
