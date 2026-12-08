// In-memory simulator of the docker CLI for services.mjs tests (phase 1c). It speaks the seam
// `async (argv, opts) => { code, stdout, stderr }` and supports run, port, exec, restart, inspect, logs, rm and ps. Every call is
// recorded in `calls` as { argv, opts } so tests can check what the driver sent.
//
// Failure injection (each keyed by service name, 'postgres' or 'redis', taken from the image name):
//   failRun:      Set of services whose `docker run` fails (code 125); stderr echoes the whole argv, as a daemon error
//                 might, so tests can check that secrets in it are redacted.
//   exitEarly:    Set of services whose container exits right after start; readiness checks fail, inspect says exited.
//   neverReady:   Set of services whose readiness check never succeeds while the container keeps running.
//   portHost:     host address that `docker port` reports (default 127.0.0.1); '0.0.0.0' simulates a non-loopback publish.
//   readyAfter:   number of failing readiness checks before success (default 1).
//   rmFails:      Set of container ids whose `rm` fails with a daemon error.
//   missing:      Set of services whose image is not present locally: with `--pull never`, run fails with "No such image".
//   failStart:    Set of services whose container is created (labeled, status `created`) but fails to start: code 125, no id.
//   runThrows:    Set of services whose container is created, then the seam throws (a client timeout).
//   runGarbage:   Set of services whose container is created, but run exits 0 with stdout that is not a container id.
// Driver SQL and Redis commands (Task 4): `exec -i ... psql` / `exec -i ... redis-cli` read opts.input as stdin; every input is
// recorded on the container (`psql`, `redisCmds`). Simulated state: `pgRoleSettings` (rows in pg_db_role_setting, per container;
// the reset DO block empties it), `pgIsTemplate` (the working database "app" is marked IS_TEMPLATE: dropping it fails unless the
// same input first runs ALTER DATABASE "app" WITH IS_TEMPLATE false), `pgRolePasswords` (role -> last password set by CREATE/ALTER
// ROLE), `pgDbExists` / `pgDbOpen` (the working database exists / accepts connections) and `aclUsers` (Redis ACL users created at runtime, lost on `docker restart`).
//   pgFail:          RegExp; a psql input matching it fails like psql with ON_ERROR_STOP (code 3, stderr echoes the input).
//   pgFailAt:        RegExp; the statements before its first match in an input take effect, then psql fails there (partial run).
//   pgCountOutput:   string; replaces the stdout of the pg_db_role_setting count query (garbage output).
//   resetIneffective: the reset DO block runs but leaves pg_db_role_setting as it was.
//   redisReply:      string; every redis-cli stdin command gets this reply instead of OK.
//   serverVersion:   { postgres?, redis? }: what `SHOW server_version` / `INFO server` report (default 17.2 and 7.4.1).
//   restartFails:    `docker restart` fails.
// Images, volumes and the daemon (Task 6): `images` is the set of image refs (name@sha256:...) present locally; `docker image inspect
// --format '{{json .RepoDigests}}' <ref>` answers from it, `docker pull <ref>` adds the ref (a pull never happens for a present image
// in the driver; the fake records it in `calls` so tests can count).
//   images:          iterable of refs present at the start.
//   pullFails:       Set of refs whose pull fails.
//   pullDigest:      string; a pull stores the image under this digest instead of the requested one (a tampered/moved tag).
//   daemonDown:      every command fails like an unreachable daemon (docker version included).
//   volumes:         { name: { 'factory.run': runId } } volumes at the start (dangling: no container uses them); `volume ls` and `volume rm`.
const SERVICE_OF = (image) => (/^postgres[@:]/.test(image) ? 'postgres' : /^redis[@:]/.test(image) ? 'redis' : 'other');

// Flags of `docker run` that take a value (so the image is the first argument after them that is not a flag).
const RUN_VALUE_FLAGS = new Set(['--pull', '--cap-drop', '--security-opt', '--pids-limit', '--memory', '--cpus', '--tmpfs', '--label', '-p', '-e', '--user', '--name', '--network', '-v', '--volume', '--mount']);

export function createFakeDocker(inject = {}) {
  const cfg = {
    failRun: new Set(inject.failRun || []), exitEarly: new Set(inject.exitEarly || []), neverReady: new Set(inject.neverReady || []),
    portHost: inject.portHost || '127.0.0.1', readyAfter: inject.readyAfter ?? 1, rmFails: new Set(inject.rmFails || []),
    missing: new Set(inject.missing || []), failStart: new Set(inject.failStart || []), runThrows: new Set(inject.runThrows || []),
    runGarbage: new Set(inject.runGarbage || []),
    images: new Set(inject.images || []), pullFails: new Set(inject.pullFails || []), pullDigest: inject.pullDigest || null, daemonDown: !!inject.daemonDown,
    pgFail: null, pgFailAt: null, pgCountOutput: null, resetIneffective: false, redisReply: null, restartFails: false,
    serverVersion: { postgres: '17.2 (Debian 17.2-1.pgdg120+1)', redis: '7.4.1', ...(inject.serverVersion || {}) },
  };
  const containers = new Map();
  const volumes = new Map(Object.entries(inject.volumes || {}));
  const imageDigests = new Map([...cfg.images].map((r) => [r, [r]])); // ref -> RepoDigests
  const calls = [];
  let seq = 0;
  let nextPort = 49153;
  const newId = () => (++seq).toString(16).padStart(12, '0') +'f'.repeat(52);
  const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
  const fail = (stderr, code = 1) => ({ code, stdout: '', stderr });
  // a Go template subset: {{.ID}} / {{.Name}} and {{.Label "k"}} (empty when absent)
  // Go-template subset: {{.Field}}, {{.Label "k"}}, and their JSON-quoted forms {{json .Field}} / {{json (.Label "k")}}.
  const render = (fmt, fields, labels) => String(fmt)
    .replace(/\{\{json \(\.Label "([^"]+)"\)\}\}/g, (_, k) => JSON.stringify(labels[k] ?? ''))
    .replace(/\{\{json \.(\w+)\}\}/g, (_, k) => JSON.stringify(fields[k] ?? ''))
    .replace(/\{\{\.Label "([^"]+)"\}\}/g, (_, k) => labels[k] ?? '').replace(/\{\{\.(\w+)\}\}/g, (_, k) => fields[k] ?? '');
  const find = (ref) => containers.get(ref) || [...containers.values()].find((c) => c.id.startsWith(ref));

  const state = () => ({ psql: [], redisCmds: [], pgRoleSettings: 0, pgIsTemplate: false, pgDbExists: false, pgDbOpen: false, pgRolePasswords: {}, aclUsers: new Set() });

  function add({ labels = {}, image = 'busybox@sha256:' + '0'.repeat(64), status = 'running' } = {}) {
    const id = newId();
    containers.set(id, { id, labels, image, service: SERVICE_OF(image), env: {}, cmd: [], ports: {}, status, checks: 0, argv: [], ...state() });
    return id;
  }

  function run(args, opts) {
    const labels = {}; const env = {}; const ports = {};
    let i = 0;
    for (; i < args.length; i++) {
      const a = args[i];
      if (a === '-d' || a === '--read-only') continue;
      if (!a.startsWith('-')) break;
      if (!RUN_VALUE_FLAGS.has(a)) return fail(`unknown flag: ${a}`, 125);
      const v = args[++i];
      if (a === '--label') { const k = v.indexOf('='); labels[v.slice(0, k)] = v.slice(k + 1); }
      if (a === '-e') { const k = v.indexOf('='); if (k < 0) env[v] = opts?.env?.[v]; else env[v.slice(0, k)] = v.slice(k + 1); }
      if (a === '-p') { const m = /^127\.0\.0\.1::(\d+)$/.exec(v); if (!m) return fail(`bad publish ${v}`, 125); ports[m[1]] = nextPort++; }
    }
    const image = args[i];
    if (!image) return fail('"docker run" requires at least 1 argument.', 125);
    const service = SERVICE_OF(image);
    if (cfg.missing.has(service)) return fail(`docker: Error response from daemon: No such image: ${image}`, 125);
    if (cfg.failRun.has(service)) return fail(`docker: Error response from daemon: failed to start: ${args.join(' ')}`, 125);
    const id = newId();
    const created = cfg.failStart.has(service);
    containers.set(id, { id, labels, image, service, env, cmd: args.slice(i + 1), ports, status: created ? 'created' : cfg.exitEarly.has(service) ? 'exited' : 'running', checks: 0, argv: args, ...state() });
    if (created) return fail('docker: Error response from daemon: failed to create task for container: OCI runtime create failed', 125);
    if (cfg.runThrows.has(service)) throw new Error('docker client timed out');
    if (cfg.runGarbage.has(service)) return ok('WARNING: something odd happened\n');
    return ok(id + '\n');
  }

  function exec(args, opts) {
    let i = 0; const env = {};
    for (; i < args.length && args[i].startsWith('-'); i++) {
      if (args[i] === '-e') { const v = args[++i]; const k = v.indexOf('='); if (k < 0) env[v] = opts?.env?.[v]; else env[v.slice(0, k)] = v.slice(k + 1); }
    }
    const interactive = args.slice(0, i).includes('-i');
    const c = find(args[i]);
    if (!c) return fail(`Error response from daemon: No such container: ${args[i]}`);
    if (c.status !== 'running') return fail(`Error response from daemon: container ${c.id} is not running`);
    const cmd = args.slice(i + 1);
    const input = interactive ? String(opts?.input ?? '') : null;
    if (cmd[0] === 'psql') return psql(c, cmd, env, input);
    if (cmd[0] === 'redis-cli' && input !== null) return redisCli(c, env, input);
    const ready = !cfg.neverReady.has(c.service) && ++c.checks > cfg.readyAfter;
    if (cmd[0] === 'pg_isready') return ready ? ok('127.0.0.1:5432 - accepting connections\n') : fail('127.0.0.1:5432 - no response\n', 2);
    if (cmd[0] === 'redis-cli') {
      if (env.REDISCLI_AUTH !== c.cmd[c.cmd.indexOf('--requirepass') + 1]) return ok('NOAUTH Authentication required.\n');
      return ready ? ok('PONG\n') : fail('Could not connect to Redis at 127.0.0.1:6379: Connection refused\n');
    }
    return fail(`exec: unknown command ${cmd[0]}`, 127);
  }

  function psql(c, cmd, env, input) {
    if (input === null) return fail('psql: no input (exec without -i)', 2);
    if (env.PGPASSWORD !== c.env.POSTGRES_PASSWORD) return fail('psql: error: FATAL:  password authentication failed for user "postgres"\n', 2);
    if (input === 'SHOW server_version;\n') return ok(`${cfg.serverVersion.postgres}\n`); // the version check (not recorded)
    c.psql.push({ argv: cmd, input });
    if (cfg.pgFail && cfg.pgFail.test(input)) return fail(`psql:<stdin>:1: ERROR:  simulated failure\nLINE 1: ${input.split('\n')[0]}\n`, 3);
    // pgFailAt: the statements before the first match take effect (ON_ERROR_STOP), the matching one fails
    const at = cfg.pgFailAt ? input.search(cfg.pgFailAt) : -1;
    const run = at >= 0 ? input.slice(0, at) : input;
    // statements on the working database "app", in order: existence, datallowconn (pgDbOpen) and IS_TEMPLATE
    const re = /DO \$lock\$[\s\S]*?\$lock\$;|DROP DATABASE IF EXISTS "app" WITH \(FORCE\);|CREATE DATABASE "app" [^;]*;|ALTER DATABASE "app" WITH (?:IS_TEMPLATE false|ALLOW_CONNECTIONS (?:true|false));/g;
    for (const [stmt] of run.matchAll(re)) {
      if (stmt.startsWith('DO $lock$')) { if (c.pgDbExists) { c.pgIsTemplate = false; c.pgDbOpen = false; } }
      else if (stmt.startsWith('DROP')) {
        if (c.pgIsTemplate) return fail('psql:<stdin>:3: ERROR:  cannot drop a template database\n', 3);
        c.pgDbExists = false; c.pgDbOpen = false;
      } else if (stmt.startsWith('CREATE')) { c.pgDbExists = true; c.pgDbOpen = !/ALLOW_CONNECTIONS false/.test(stmt); }
      else if (/IS_TEMPLATE false/.test(stmt)) c.pgIsTemplate = false;
      else c.pgDbOpen = /true;$/.test(stmt);
    }
    for (const m of run.matchAll(/(?:CREATE|ALTER) ROLE "([a-z_]+)" WITH [^;]*PASSWORD '([0-9a-f]+)'/g)) c.pgRolePasswords[m[1]] = m[2];
    if (/pg_db_role_setting/.test(run) && /\bRESET ALL\b/.test(run) && !cfg.resetIneffective) c.pgRoleSettings = 0;
    if (at >= 0) return fail(`psql:<stdin>:9: ERROR:  simulated failure at ${JSON.stringify(input.slice(at, at + 40))}\n`, 3);
    if (/^SELECT count\(\*\) FROM pg_db_role_setting;$/m.test(input)) return ok(cfg.pgCountOutput ?? `${c.pgRoleSettings}\n`);
    return ok('');
  }

  function redisCli(c, env, input) {
    if (env.REDISCLI_AUTH !== c.cmd[c.cmd.indexOf('--requirepass') + 1]) return ok('NOAUTH Authentication required.\n');
    if (input === 'INFO server\n') return ok(`# Server\r\nredis_version:${cfg.serverVersion.redis}\r\nredis_mode:standalone\r\n`); // version check
    const out = [];
    for (const line of input.split('\n').filter(Boolean)) {
      const words = line.split(' ');
      c.redisCmds.push(words);
      if (cfg.redisReply) { out.push(cfg.redisReply); continue; }
      if (words[0] === 'ACL' && words[1] === 'SETUSER') c.aclUsers.add(words[2]);
      out.push('OK');
    }
    return ok(out.map((x) => x + '\n').join(''));
  }

  async function docker(argv, opts = {}) {
    calls.push({ argv: [...argv], opts });
    const [cmd, ...args] = argv;
    if (cfg.daemonDown) return fail('Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?');
    switch (cmd) {
      case 'version': return ok('27.0.0\n');
      case 'image': {
        if (args[0] !== 'inspect') return fail(`unknown image command: ${args[0]}`, 125);
        const ref = args[args.length - 1];
        return imageDigests.has(ref) ? ok(JSON.stringify(imageDigests.get(ref)) + '\n') : fail(`Error response from daemon: No such image: ${ref}`);
      }
      case 'pull': {
        const ref = args[args.length - 1];
        if (cfg.pullFails.has(ref)) return fail(`Error response from daemon: pull access denied for ${ref}`);
        imageDigests.set(ref, [cfg.pullDigest ? ref.replace(/@sha256:.*/, `@sha256:${cfg.pullDigest}`) : ref]);
        return ok(`Digest: ${ref}\n`);
      }
      case 'volume': {
        if (args[0] === 'rm') { const gone = args.slice(1).filter((n) => volumes.delete(n)); return gone.length ? ok(gone.join('\n') + '\n') : fail(`Error response from daemon: get ${args[1]}: no such volume`); }
        if (args[0] !== 'ls') return fail(`unknown volume command: ${args[0]}`, 125);
        const filters = []; let fmt = null;
        for (let i = 1; i < args.length; i++) { if (args[i] === '--filter') filters.push(args[++i]); else if (args[i] === '--format') fmt = args[++i]; }
        const hit = [...volumes].filter(([, labels]) => filters.every((f) => { const m = /^label=([^=]+)(?:=(.*))?$/.exec(f); return !m ? f === 'dangling=true' : m[1] in labels && (m[2] === undefined || labels[m[1]] === m[2]); }));
        return ok(hit.map(([n, labels]) => (fmt ? render(fmt, { Name: n }, labels) : n) + '\n').join(''));
      }
      case 'run': return run(args, opts);
      case 'port': {
        const c = find(args[0]);
        if (!c) return fail(`Error response from daemon: No such container: ${args[0]}`);
        const cp = String(args[1] || '').replace(/\/tcp$/, '');
        if (!(cp in c.ports)) return fail(`Error: No public port '${args[1]}' published for ${c.id}`);
        return ok(`${cfg.portHost}:${c.ports[cp]}\n`);
      }
      case 'exec': return exec(args, opts);
      case 'restart': {
        const c = find(args[args.length - 1]);
        if (!c) return fail(`Error response from daemon: No such container: ${args[args.length - 1]}`);
        if (cfg.restartFails) return fail(`Error response from daemon: Cannot restart container ${c.id}: simulated`);
        // tmpfs content and runtime ACL users are lost; the daemon may publish a different ephemeral host port
        c.aclUsers = new Set(); c.checks = 0; c.status = 'running';
        for (const k of Object.keys(c.ports)) c.ports[k] = nextPort++;
        return ok(c.id + '\n');
      }
      case 'inspect': {
        const c = find(args[args.length - 1]);
        return c ? ok(c.status + '\n') : fail(`Error: No such object: ${args[args.length - 1]}`);
      }
      case 'logs': {
        const c = find(args[args.length - 1]);
        if (!c) return fail(`Error response from daemon: No such container: ${args[args.length - 1]}`);
        const pw = c.env.POSTGRES_PASSWORD || c.cmd[c.cmd.indexOf('--requirepass') + 1] || '';
        return { code: 0, stdout: `starting ${c.service}\nconfig: password=${pw}\n`, stderr: `FATAL: ${c.service} gave up (secret ${pw})\n` };
      }
      case 'rm': {
        const ids = args.filter((a) => !a.startsWith('-'));
        const errs = []; const out = [];
        for (const ref of ids) {
          const c = find(ref);
          if (cfg.rmFails.has(c?.id)) { errs.push(`Error response from daemon: could not kill ${ref}`); continue; }
          if (!c) { errs.push(`Error response from daemon: No such container: ${ref}`); continue; }
          containers.delete(c.id); out.push(ref);
        }
        return { code: errs.length ? 1 : 0, stdout: out.join('\n') + (out.length ? '\n' : ''), stderr: errs.join('\n') };
      }
      case 'ps': {
        const all = args.includes('-a') || args.includes('-aq');
        const filters = [];
        for (let i = 0; i < args.length; i++) if (args[i] === '--filter') filters.push(args[++i]);
        const match = (c) => filters.every((f) => {
          const m = /^label=([^=]+)(?:=(.*))?$/.exec(f);
          if (!m) return false;
          return m[1] in c.labels && (m[2] === undefined || c.labels[m[1]] === m[2]);
        });
        const fi = args.indexOf('--format');
        const rows = [...containers.values()].filter((c) => (all || c.status === 'running') && match(c));
        if (fi >= 0) return ok(rows.map((c) => `${render(args[fi + 1], { ID: c.id.slice(0, 12) }, c.labels)}\n`).join(''));
        return ok(rows.map((c) => c.id.slice(0, 12) + '\n').join(''));
      }
      default: return fail(`unknown command: ${cmd}`, 125);
    }
  }

  return { docker, calls, containers, volumes, imageDigests, add, cfg };
}
