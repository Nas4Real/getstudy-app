/**
 * Canonical monotonic HTTP-entry ExecutionEnvelope (GetStudy Master Plan v4.2 — F08 / F13 / A09).
 *
 * Single source of truth for end-to-end route deadlines, shared primary + backup provider
 * timing budgets, protected settlement/Fence-2 reserves, and empirically bounded output tokens.
 *
 * Hard invariants:
 * - Always measured with monotonic `performance.now()` (never wall-clock `Date.now()`).
 * - Starts at HTTP request entry (before BotID verification and `readBody`).
 * - Primary and backup attempts share ONE remaining deadline — zero clock reset on failover.
 * - Deducts a protected `settleAndFence2ReserveMs` window before every provider call so
 *   ledger settlement and Fence 2 verification never race the outer serverless ceiling.
 * - `maxDuration = 45` on `/api/assistant/ask` keeps a genuine 19s SIGKILL cushion above
 *   the 26s adaptive/premium hard ceiling for `after()` settlement.
 */

export const EXECUTION_ENVELOPE_DEFAULTS = Object.freeze({
  /** Vercel Fluid Compute `maxDuration` for POST /api/assistant/ask. */
  askRouteMaxDurationSec: 45,
  /** Vercel Fluid Compute `maxDuration` for POST /api/admin/ai/endpoints/qualify. */
  qualifyRouteMaxDurationSec: 60,
  /** Standard (non-premium) route hard ceiling from HTTP entry (ms), aligned with MVP_ROUTE_ENVELOPES.standard.hardSeconds (15s). */
  standardHardCeilingMs: 15_000,
  /** Premium / adaptive route hard ceiling from HTTP entry (ms) — 19s inside maxDuration=45s. */
  adaptivePremiumHardCeilingMs: 26_000,
  /** Search-only route hard ceiling (ms). */
  searchHardCeilingMs: 8_000,
  /** Protected reserve deducted before provider dispatch for ledger settle + Fence 2 verify (ms). */
  settleAndFence2ReserveMs: 2_500,
  /** Minimum viable provider attempt window; below this, skip dispatch/backup cleanly (ms). */
  minViableAttemptMs: 2_500,
  /** Default per-attempt provider timeout when an endpoint capability profile omits one (ms). */
  defaultProviderTimeoutMs: 18_000,
  /** Coordinated client fetch timeout accommodating longest adaptive route + SSE close (ms). */
  clientAdaptiveTimeoutMs: 34_000,
});

export interface ExecutionEnvelope {
  /** Monotonic `performance.now()` timestamp captured at HTTP request entry. */
  readonly requestStartedAtMs: number;
  /** Maximum total route wall-clock budget from `requestStartedAtMs` (ms). */
  readonly hardCeilingMs: number;
  /** Monotonic deadline `requestStartedAtMs + hardCeilingMs`. */
  readonly hardDeadlineAtMs: number;
  /** Protected reserve deducted before provider calls for settle + Fence 2 (ms). */
  readonly settleAndFence2ReserveMs: number;
  /** Minimum remaining provider budget required to launch a remote attempt (ms). */
  readonly minViableAttemptMs: number;
}

export interface CreateExecutionEnvelopeInput {
  readonly requestStartedAtMs?: number;
  readonly hardCeilingMs: number;
  readonly settleAndFence2ReserveMs?: number;
  readonly minViableAttemptMs?: number;
}

export function createExecutionEnvelope(input: CreateExecutionEnvelopeInput): ExecutionEnvelope {
  const requestStartedAtMs =
    typeof input.requestStartedAtMs === 'number' && Number.isFinite(input.requestStartedAtMs)
      ? input.requestStartedAtMs
      : performance.now();
  const hardCeilingMs = Math.max(1_000, Math.floor(input.hardCeilingMs));
  const settleAndFence2ReserveMs = Math.max(
    0,
    Math.floor(input.settleAndFence2ReserveMs ?? EXECUTION_ENVELOPE_DEFAULTS.settleAndFence2ReserveMs),
  );
  const minViableAttemptMs = Math.max(
    500,
    Math.floor(input.minViableAttemptMs ?? EXECUTION_ENVELOPE_DEFAULTS.minViableAttemptMs),
  );
  return Object.freeze({
    requestStartedAtMs,
    hardCeilingMs,
    hardDeadlineAtMs: requestStartedAtMs + hardCeilingMs,
    settleAndFence2ReserveMs,
    minViableAttemptMs,
  });
}

/**
 * Remaining total route time (ms) until the envelope's outer hard ceiling.
 */
export function remainingEnvelopeRouteMs(
  envelope: ExecutionEnvelope,
  nowMonotonicMs: number = performance.now(),
): number {
  return Math.max(0, Math.floor(envelope.hardDeadlineAtMs - nowMonotonicMs));
}

/**
 * Elapsed seconds since HTTP request entry (monotonic).
 */
export function elapsedEnvelopeSeconds(
  envelope: ExecutionEnvelope,
  nowMonotonicMs: number = performance.now(),
): number {
  return Math.max(0, (nowMonotonicMs - envelope.requestStartedAtMs) / 1000);
}

/**
 * Remaining provider dispatch budget (ms) after deducting the protected settle + Fence 2 window.
 */
export function remainingProviderBudgetMs(
  envelope: ExecutionEnvelope,
  nowMonotonicMs: number = performance.now(),
): number {
  return Math.max(0, remainingEnvelopeRouteMs(envelope, nowMonotonicMs) - envelope.settleAndFence2ReserveMs);
}

/**
 * Computes the exact timeout (ms) for a primary OR backup provider attempt sharing the same
 * `ExecutionEnvelope`. Never resets the clock on failover. Returns `null` when remaining
 * provider budget is below `envelope.minViableAttemptMs` so callers fail closed cleanly.
 */
export function computeAttemptProviderTimeoutMs(
  envelope: ExecutionEnvelope,
  endpointProviderTimeoutMs?: number | null,
  nowMonotonicMs: number = performance.now(),
): number | null {
  const remaining = remainingProviderBudgetMs(envelope, nowMonotonicMs);
  if (remaining < envelope.minViableAttemptMs) {
    return null;
  }
  const epTimeout =
    typeof endpointProviderTimeoutMs === 'number' &&
    Number.isFinite(endpointProviderTimeoutMs) &&
    endpointProviderTimeoutMs >= envelope.minViableAttemptMs
      ? Math.floor(endpointProviderTimeoutMs)
      : EXECUTION_ENVELOPE_DEFAULTS.defaultProviderTimeoutMs;
  return Math.min(remaining, epTimeout);
}

/**
 * Empirically bounds `requestedMaxOutputTokens` against an endpoint's qualified ceiling and
 * measured generation throughput (`measuredTokensPerSec`) so slow reasoning models cannot
 * request more output tokens than can finish inside the remaining provider window (F13).
 */
export function resolveBoundedOutputTokens(input: {
  readonly requestedMaxOutputTokens: number;
  readonly endpointMaxOutputTokens: number;
  readonly measuredTokensPerSec?: number | null;
  readonly remainingProviderMs: number;
  readonly minFloorTokens?: number;
}): number {
  const endpointCap = Math.max(1, Math.floor(input.endpointMaxOutputTokens));
  const hardCap = Math.max(1, Math.min(Math.floor(input.requestedMaxOutputTokens), endpointCap));
  const effectiveFloor = Math.min(hardCap, Math.max(128, Math.floor(input.minFloorTokens ?? 256)));
  let cap = hardCap;
  if (
    typeof input.measuredTokensPerSec === 'number' &&
    Number.isFinite(input.measuredTokensPerSec) &&
    input.measuredTokensPerSec > 0 &&
    input.remainingProviderMs > 0
  ) {
    // Reserve 2.5s nominal TTFT + network overhead before multiplying by 85% conservative throughput.
    // Strictly monotonic as remainingProviderMs decreases; never jumps back above effectiveFloor.
    const usableGenerationSec = Math.max(0, (input.remainingProviderMs - 2_500) / 1000);
    const throughputCap = Math.floor(usableGenerationSec * input.measuredTokensPerSec * 0.85);
    cap = Math.min(hardCap, Math.max(effectiveFloor, throughputCap));
  }
  return Math.max(1, Math.min(hardCap, cap));
}
