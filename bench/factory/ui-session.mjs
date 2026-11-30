// The only bench module that starts model sessions (the `--kind ui` evaluator). run.mjs reaches it only for a real UI run: the api
// benchmark and the UI --fixture run never call it (tests/validation/factory-bench.test.mjs checks that run.mjs itself names no session).
import { runSession, defaultHome } from '../../skills/delivery-orchestrator/core/scripts/lib/sessions.mjs';
import { tokensOf } from '../../skills/delivery-orchestrator/core/scripts/lib/usage.mjs';

// The standalone runner has no repository lock: the process-group and run-temp records are no-ops (a killed run can leave a browser
// process or temp dir for the next `factory run` start or a manual sweep). runSession gets the account home and environment as the
// driver's does. The token cap is checked before every evaluator session and each session's tokens (tokensOf) are counted after it.
export function uiSeams(ctx) {
  const t = ctx.tokens;
  return {
    recordGroup: () => {}, recordMarker: () => {},
    runSession: async (o) => {
      const r = await runSession({ ...o, home: defaultHome(process.env), baseEnv: process.env, now: Date.now() });
      // A failed session is named by its fixed failure kind only (no stream text, no page text).
      if (r && r.ok !== true) console.log(`    evaluator session failed: ${String(r.failure?.kind ?? 'unknown').replace(/[^a-z_]/g, '').slice(0, 32)}`);
      return r;
    },
    beforeSession: () => (t.used >= t.cap ? { kind: 'budget', scope: 'feature', dim: 'verify_tokens', used: t.used, cap: t.cap } : null),
    onSession: (e) => { t.used += tokensOf(e); },
  };
}

