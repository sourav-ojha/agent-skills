// Unit tests of the base API handlers (run with `npm test` inside the app).
import test from 'node:test';
import assert from 'node:assert/strict';
import * as store from '../src/store.mjs';
import { routes } from '../src/routes.mjs';

const call = (method, pattern, req = {}) => routes.find(([m, p]) => m === method && p === pattern)[2]({ params: {}, query: new URLSearchParams(), ...req });

test('creating a task returns 201 with defaults', () => {
  store.reset();
  const r = call('POST', '/api/tasks', { body: { title: 'Write report' } });
  assert.equal(r.status, 201);
  assert.deepEqual(r.body, { id: '1', title: 'Write report', done: false, priority: 'normal', tags: [], due: null });
});

test('a blank title, a bad priority and a bad due date are rejected with 400', () => {
  store.reset();
  for (const body of [{ title: ' ' }, { title: 'x', priority: 'urgent' }, { title: 'x', due: '2026-1-1' }, { title: 'x', tags: ['A B'] }]) assert.equal(call('POST', '/api/tasks', { body }).status, 400);
});

test('update, clear completed and delete', () => {
  store.reset();
  call('POST', '/api/tasks', { body: { title: 'a' } }); call('POST', '/api/tasks', { body: { title: 'b' } });
  assert.equal(call('PATCH', '/api/tasks/:id', { params: { id: '1' }, body: { done: true } }).body.done, true);
  assert.equal(call('POST', '/api/tasks/clear-completed').body.removed, 1);
  assert.equal(call('DELETE', '/api/tasks/:id', { params: { id: '2' } }).status, 204);
  assert.equal(call('DELETE', '/api/tasks/:id', { params: { id: '2' } }).status, 404);
});
