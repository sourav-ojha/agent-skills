// Route table: [method, path pattern, handler]. The JSON API is complete; the UI benchmark features are all in src/ui/.
import * as store from './store.mjs';

const ok = (body, status = 200) => ({ status, body });
const fail = (status, error) => ({ status, body: { error } });
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export const validTitle = (t) => typeof t === 'string' && t.trim() !== '' && t.length <= 200;
const PRIORITIES = ['low', 'normal', 'high'];
const DATE = /^\d{4}-\d{2}-\d{2}$/;

// The fields a create or update body may carry; returns { fields } or { error }.
function fieldsOf(body, partial) {
  if (!isObject(body)) return { error: 'invalid_body' };
  const f = {};
  if (body.title !== undefined || !partial) { if (!validTitle(body.title)) return { error: 'invalid_title' }; f.title = body.title.trim(); }
  if (body.done !== undefined) { if (typeof body.done !== 'boolean') return { error: 'invalid_done' }; f.done = body.done; }
  if (body.priority !== undefined) { if (!PRIORITIES.includes(body.priority)) return { error: 'invalid_priority' }; f.priority = body.priority; }
  if (body.tags !== undefined) { if (!Array.isArray(body.tags) || body.tags.length > 10 || body.tags.some((t) => typeof t !== 'string' || !/^[a-z0-9-]{1,20}$/.test(t))) return { error: 'invalid_tags' }; f.tags = [...new Set(body.tags)]; }
  if (body.due !== undefined) { if (body.due !== null && !(typeof body.due === 'string' && DATE.test(body.due))) return { error: 'invalid_due' }; f.due = body.due; }
  return { fields: f };
}

export const routes = [
  ['GET', '/api/health', () => ok({ ok: true })],
  ['GET', '/api/tasks', () => ok({ items: store.list() })],
  ['POST', '/api/tasks', ({ body }) => { const r = fieldsOf(body, false); return r.error ? fail(400, r.error) : ok(store.create(r.fields), 201); }],
  ['POST', '/api/tasks/clear-completed', () => ok({ removed: store.clearCompleted() })],
  ['GET', '/api/tasks/:id', ({ params }) => { const t = store.get(params.id); return t ? ok(t) : fail(404, 'not_found'); }],
  ['PATCH', '/api/tasks/:id', ({ params, body }) => {
    const r = fieldsOf(body, true);
    if (r.error) return fail(400, r.error);
    const t = store.update(params.id, r.fields);
    return t ? ok(t) : fail(404, 'not_found');
  }],
  ['DELETE', '/api/tasks/:id', ({ params }) => (store.remove(params.id) ? { status: 204, body: undefined } : fail(404, 'not_found'))],
];
