// api process: HTTP JSON API on 127.0.0.1:$PORT. Postgres as the runtime role (DATABASE_URL = {postgres.app_url}); every query runs
// in a transaction with app.tenant set from the x-tenant header, and row-level security (migrate.mjs) does the tenant filtering:
// the queries below have no tenant WHERE clause on purpose. A Redis-backed per-tenant counter (REDIS_URL = {redis.url}).
// CORS: only WEB_ORIGIN (the web process's URL) may call it from a browser.
//   GET  /health                -> 200 ok once Postgres and Redis answer
//   GET  /api/notes             -> { tenant, notes: [{ id, body }] }   (x-tenant required)
//   POST /api/notes { body }    -> 201 { id }                          (x-tenant required)
//   POST /api/counter/:name     -> { name, value }  (INCR)             (x-tenant required)
//   GET  /api/counter/:name     -> { name, value }
import http from 'node:http';
import pg from 'pg';
import { connectRedis } from './lib/resp.mjs';

const PORT = Number(process.env.PORT);
const HOST = process.env.HOST || '127.0.0.1';
if (!Number.isInteger(PORT) || PORT < 1) { console.error('api: PORT is required'); process.exit(2); }
const WEB_ORIGIN = process.env.WEB_ORIGIN || '';
const TENANT = /^[a-z][a-z0-9-]{0,31}$/;
const NAME = /^[a-z][a-z0-9-]{0,31}$/;

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const redis = await connectRedis(process.env.REDIS_URL);

async function asTenant(tenant, fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query("SELECT set_config('app.tenant', $1, true)", [tenant]);
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { c.release(); }
}

const readBody = (req) => new Promise((resolve, reject) => {
  let n = 0; const chunks = [];
  req.on('data', (d) => { n += d.length; if (n > 64 * 1024) { reject(new Error('too large')); req.destroy(); } else chunks.push(d); });
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  req.on('error', reject);
});

function send(req, res, status, obj) {
  if (WEB_ORIGIN && req.headers.origin === WEB_ORIGIN) {
    res.setHeader('access-control-allow-origin', WEB_ORIGIN);
    res.setHeader('vary', 'Origin');
  }
  res.statusCode = status;
  res.setHeader('content-type', typeof obj === 'string' ? 'text/plain' : 'application/json');
  res.end(typeof obj === 'string' ? obj : JSON.stringify(obj));
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'OPTIONS') {
      if (WEB_ORIGIN && req.headers.origin === WEB_ORIGIN) {
        res.setHeader('access-control-allow-methods', 'GET, POST');
        res.setHeader('access-control-allow-headers', 'content-type, x-tenant');
      }
      return send(req, res, 204, '');
    }
    if (url.pathname === '/health') {
      await pool.query('SELECT 1');
      await redis.cmd('PING');
      return send(req, res, 200, 'ok');
    }
    const tenant = String(req.headers['x-tenant'] ?? '');
    if (!TENANT.test(tenant)) return send(req, res, 400, { error: 'x-tenant header required' });
    if (url.pathname === '/api/notes' && req.method === 'GET') {
      const rows = await asTenant(tenant, (c) => c.query('SELECT id, body FROM notes ORDER BY id'));
      return send(req, res, 200, { tenant, notes: rows.rows.map((r) => ({ id: Number(r.id), body: r.body })) });
    }
    if (url.pathname === '/api/notes' && req.method === 'POST') {
      let body;
      try { body = JSON.parse(await readBody(req)).body; } catch { return send(req, res, 400, { error: 'invalid json' }); }
      if (typeof body !== 'string' || !body || body.length > 500) return send(req, res, 400, { error: 'body required' });
      const r = await asTenant(tenant, (c) => c.query('INSERT INTO notes (tenant, body) VALUES ($1, $2) RETURNING id', [tenant, body]));
      return send(req, res, 201, { id: Number(r.rows[0].id) });
    }
    const m = /^\/api\/counter\/([^/]+)$/.exec(url.pathname);
    if (m && NAME.test(m[1]) && (req.method === 'POST' || req.method === 'GET')) {
      const key = `counter:${tenant}:${m[1]}`;
      const value = req.method === 'POST' ? await redis.cmd('INCR', key) : Number((await redis.cmd('GET', key)) ?? 0);
      return send(req, res, 200, { name: m[1], value });
    }
    return send(req, res, 404, { error: 'not found' });
  } catch (e) {
    console.error(`api: ${e.message}`);
    return send(req, res, 500, { error: 'internal error' });
  }
}).listen(PORT, HOST, () => console.log(`api listening on ${HOST}:${PORT}`));
