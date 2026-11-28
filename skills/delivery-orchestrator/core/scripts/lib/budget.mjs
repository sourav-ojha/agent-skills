// Runaway-guard budget check: a counter at or above its cap stops the run. Feature is checked before day.
// verify: { used, cap } for an evaluator session (U48): the per-feature verification cap (budgets.feature.verify_tokens), checked
// instead of the builder caps (the caller passes Infinity builder caps for it).
export function checkBudget({ feature, caps, day, dayCap, verify }) {
  for (const dim of ['tokens', 'turns']) {
    if (feature[dim] >= caps[dim]) return { ok: false, scope: 'feature', dim, used: feature[dim], cap: caps[dim] };
  }
  if (verify && verify.used >= verify.cap) return { ok: false, scope: 'feature', dim: 'verify_tokens', used: verify.used, cap: verify.cap };
  if (dayCap !== null && dayCap !== undefined && day.tokens >= dayCap) return { ok: false, scope: 'day', dim: 'tokens', used: day.tokens, cap: dayCap };
  return { ok: true };
}
