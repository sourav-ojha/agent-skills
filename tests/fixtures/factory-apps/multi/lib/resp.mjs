// A minimal Redis client (RESP2 over one TCP connection): connect with the user and password of a redis:// URL, send commands, read
// replies in order. Enough for the fixture (AUTH, PING, INCR, GET); node-redis is 16 MB installed, this is the vendored stand-in.
import net from 'node:net';

class RespError extends Error {}

// Parse one reply from buf at offset i: { value, next } or null when the buffer holds only part of it.
function parse(buf, i) {
  if (i >= buf.length) return null;
  const eol = buf.indexOf('\r\n', i);
  if (eol === -1) return null;
  const type = String.fromCharCode(buf[i]);
  const line = buf.toString('utf8', i + 1, eol);
  const after = eol + 2;
  if (type === '+') return { value: line, next: after };
  if (type === '-') return { value: new RespError(line), next: after };
  if (type === ':') return { value: Number(line), next: after };
  if (type === '$') {
    const n = Number(line);
    if (n === -1) return { value: null, next: after };
    if (buf.length < after + n + 2) return null;
    return { value: buf.toString('utf8', after, after + n), next: after + n + 2 };
  }
  if (type === '*') {
    const n = Number(line);
    if (n === -1) return { value: null, next: after };
    const out = []; let at = after;
    for (let k = 0; k < n; k++) {
      const r = parse(buf, at);
      if (!r) return null;
      out.push(r.value); at = r.next;
    }
    return { value: out, next: at };
  }
  throw new RespError(`unexpected reply type ${JSON.stringify(type)}`);
}

const encode = (args) => {
  const parts = [`*${args.length}\r\n`];
  for (const a of args) { const s = String(a); parts.push(`$${Buffer.byteLength(s)}\r\n${s}\r\n`); }
  return parts.join('');
};

// connectRedis('redis://user:pass@127.0.0.1:6379') -> { cmd(...args) -> Promise<reply>, close() }. An error reply rejects.
export async function connectRedis(url) {
  const u = new URL(url);
  if (u.protocol !== 'redis:') throw new Error('REDIS_URL must be a redis:// URL');
  const sock = net.connect({ host: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port || 6379) }); // [::1] -> ::1
  await new Promise((res, rej) => { sock.once('connect', res); sock.once('error', rej); });
  let buf = Buffer.alloc(0);
  const waiting = [];
  let dead = null;
  const failAll = (e) => { dead = e; while (waiting.length) waiting.shift().reject(e); };
  sock.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      let r;
      try { r = parse(buf, 0); } catch (e) { failAll(e); sock.destroy(); return; }
      if (!r) break;
      buf = buf.subarray(r.next);
      const w = waiting.shift();
      if (!w) continue;
      if (r.value instanceof RespError) w.reject(r.value); else w.resolve(r.value);
    }
  });
  sock.on('error', (e) => failAll(e));
  sock.on('close', () => failAll(dead ?? new Error('redis connection closed')));
  const cmd = (...args) => {
    if (dead) return Promise.reject(dead);
    return new Promise((resolve, reject) => { waiting.push({ resolve, reject }); sock.write(encode(args)); });
  };
  const user = decodeURIComponent(u.username || '');
  const pass = decodeURIComponent(u.password || '');
  if (pass) await (user ? cmd('AUTH', user, pass) : cmd('AUTH', pass));
  return { cmd, close: () => sock.end() };
}
