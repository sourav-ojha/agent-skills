// TEST FIXTURE ONLY: a stateful fake app for ui verification tests. Its rows live in a JSON file, so they survive an app stop and
// start (as a database would across the verifier's two runs). GET <any path> renders a heading, an Add button and one <li> per row;
// POST /rows stores the body as a row (what the fake browser server's --submit does for browser_type); POST /click whose body names
// "delete" clears the rows. Without --submit on the fake browser server nothing is POSTed: typed text then lives only in the page's
// memory (the fake server's typed textboxes), which is the client-side-only stub a persistence snapshot must catch.
import fs from 'node:fs';
import http from 'node:http';

const readRows = (file) => { try { const v = JSON.parse(fs.readFileSync(file, 'utf8')); return Array.isArray(v) ? v : []; } catch { return []; } };
const writeRows = (file, rows) => fs.writeFileSync(file, JSON.stringify(rows));
const esc = (s) => String(s).replace(/[<>&"]/g, '');

// startStatefulApp({ port, file, host }) -> { server, listening: Promise, rows(), close(): Promise }
export function startStatefulApp({ port, file, host = '127.0.0.1' }) {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/rows') { writeRows(file, [...readRows(file), body]); res.end('ok'); return; }
      if (req.method === 'POST' && req.url === '/click') { if (/delete/i.test(body)) writeRows(file, []); res.end('ok'); return; }
      res.setHeader('content-type', 'text/html');
      res.end(`<html><title>t</title><h1>Hello World</h1><button>Add</button>${readRows(file).map((r) => `<li>${esc(r)}</li>`).join('')}</html>`);
    });
  });
  const listening = new Promise((r) => server.listen(port, host, r));
  return {
    server, listening, rows: () => readRows(file),
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}
