// web process (the entry process): serves one HTML page on 127.0.0.1:$PORT that calls the api from the browser (API_URL =
// {process.api.url}; the api allows this page's origin through CORS) and renders the acme tenant's notes and a page-view counter.
// It also proxies /api/* to the api process: the entry process is the one origin hidden api scenarios are sent to (spec: the
// entry process is the scenarios' base URL), as a Next.js rewrite would. It never talks to Postgres or Redis.
import http from 'node:http';

const PORT = Number(process.env.PORT);
const HOST = process.env.HOST || '127.0.0.1';
if (!Number.isInteger(PORT) || PORT < 1) { console.error('web: PORT is required'); process.exit(2); }
const API_URL = process.env.API_URL || '';
const attr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

const page = () => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Team notes</title></head>
<body data-api="${attr(API_URL)}" data-tenant="acme">
<h1>Team notes</h1>
<ul id="notes"><li>Loading...</li></ul>
<p id="views"></p>
<script>
const api = document.body.dataset.api;
const headers = { 'x-tenant': document.body.dataset.tenant };
fetch(api + '/api/notes', { headers }).then((r) => r.json()).then((d) => {
  const ul = document.getElementById('notes');
  ul.replaceChildren(...d.notes.map((n) => { const li = document.createElement('li'); li.textContent = n.body; return li; }));
}).catch(() => { document.getElementById('notes').textContent = 'Could not load notes'; });
fetch(api + '/api/counter/page-views', { method: 'POST', headers }).then((r) => r.json()).then((d) => {
  document.getElementById('views').textContent = 'Page views: ' + d.value;
});
</script>
</body></html>
`;

// Deliberately minimal: a fixed allowlist of request headers, the status and content-type passed back, no streaming semantics,
// cookies, redirects or rewrites config. Enough for the fixture's scenarios; it is not a faithful Next.js rewrite.
const PASS = ['content-type', 'x-tenant', 'accept'];
function proxy(req, res) {
  const target = new URL(req.url, API_URL);
  const headers = Object.fromEntries(PASS.filter((h) => req.headers[h] !== undefined).map((h) => [h, req.headers[h]]));
  const up = http.request(target, { method: req.method, headers }, (r) => {
    res.writeHead(r.statusCode, { 'content-type': r.headers['content-type'] ?? 'application/octet-stream' });
    r.pipe(res);
  });
  up.on('error', () => { if (!res.headersSent) { res.statusCode = 502; res.end('bad gateway'); } else res.destroy(); });
  req.pipe(up);
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/api/') && API_URL) return proxy(req, res);
  if (req.method === 'GET' && url.pathname === '/') {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    return res.end(page());
  }
  res.statusCode = 404;
  res.end('not found');
}).listen(PORT, HOST, () => console.log(`web listening on ${HOST}:${PORT}`));
