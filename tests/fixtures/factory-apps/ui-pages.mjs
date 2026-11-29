// Fixture: an app with a few kinds of entry page, on process.env.PORT. /health is the readiness url.
import http from 'node:http';
const port = Number(process.env.PORT);
const HTML = { 'content-type': 'text/html; charset=utf-8' };
http.createServer((req, res) => {
  const redirect = (to) => { res.statusCode = 302; res.setHeader('location', to); res.end(); };
  switch (req.url) {
    case '/health': res.end('ok'); break;
    case '/': res.writeHead(200, HTML); res.end('<!doctype html><title>app</title><h1>hello</h1>'); break;
    case '/json': res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); break;
    case '/nothtml-header': res.writeHead(200); res.end('<!doctype html><h1>no content type</h1>'); break;
    case '/error': res.writeHead(500, HTML); res.end('<h1>boom</h1>'); break;
    case '/r1': redirect('/'); break;
    case '/c1': redirect('/c2'); break;
    case '/c2': redirect('/c3'); break;
    case '/c3': redirect('/'); break; // /c1 is 3 redirects away
    case '/d1': redirect('/d2'); break;
    case '/d2': redirect('/d3'); break;
    case '/d3': redirect('/d4'); break;
    case '/d4': redirect('/'); break; // /d1 is 4 redirects away
    case '/other-origin': redirect(`http://localhost:${port}/`); break; // same port, another host name: another origin
    case '/hang': break; // never answers
    default: res.statusCode = 404; res.end('nope');
  }
}).listen(port, '127.0.0.1', () => console.log(`listening on ${port}`));
