// Placeholders in app.processes / app.migrate / app.seed env, argv and ready URLs. Zero dependencies, no imports.
// Forms: {port} (only inside a process), {process.NAME.url}, {postgres.owner_url}, {postgres.app_url}, {redis.url}.
// "{{" and "}}" are literal braces. Anything else between braces is an error. Values always carry 127.0.0.1, never localhost.

const KNOWN = /^(?:port|process\.[a-z][a-z0-9_-]*\.url|postgres\.(?:owner_url|app_url)|redis\.url)$/;

// Split a template into literal text and {ref} tokens. A stray "{" or "}" is reported as a ref of its own so it fails validity.
function tokens(template) {
  const out = [];
  const s = String(template);
  let lit = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '{' && s[i + 1] === '{') { lit += '{'; i++; }
    else if (c === '}' && s[i + 1] === '}') { lit += '}'; i++; }
    else if (c === '{') {
      const end = s.indexOf('}', i + 1);
      if (end === -1 || s.slice(i + 1, end).includes('{')) { if (lit) out.push({ lit }); lit = ''; out.push({ ref: '{' }); }
      else { if (lit) out.push({ lit }); lit = ''; out.push({ ref: s.slice(i + 1, end) }); i = end; }
    } else if (c === '}') { if (lit) out.push({ lit }); lit = ''; out.push({ ref: '}' }); }
    else lit += c;
  }
  if (lit) out.push({ lit });
  return out;
}

// Every reference in the template, in order (escaped braces excluded). Invalid ones are included so callers can reject them.
export const placeholderRefs = (template) => tokens(template).filter((t) => t.ref !== undefined).map((t) => t.ref);

export const isKnownRef = (ref) => KNOWN.test(ref);

// Replace every reference from ctx; throws on an unknown form or on a reference whose context is missing.
export function resolvePlaceholders(template, ctx = {}) {
  return tokens(template).map((t) => {
    if (t.ref === undefined) return t.lit;
    const ref = t.ref;
    if (!KNOWN.test(ref)) throw new Error(`unknown placeholder {${ref}}`);
    if (ref === 'port') {
      if (!Number.isInteger(ctx.port)) throw new Error('{port} is only valid inside a process');
      return String(ctx.port);
    }
    const [head, a] = ref.split('.');
    if (head === 'process') {
      const p = ctx.process?.[a];
      if (!p || typeof p.url !== 'string') throw new Error(`{${ref}}: no process named "${a}" is available here`);
      return p.url;
    }
    const v = ctx[head]?.[a];
    if (typeof v !== 'string') throw new Error(`{${ref}}: ${head} is not available here`);
    return v;
  }).join('');
}
