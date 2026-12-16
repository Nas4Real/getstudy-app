import { createHash } from 'node:crypto';

/**
 * GetStudy AI V8.3 — Sprint 7 Beta Governance & Quality Analytics:
 *   - F75: Stratified student-feedback quality sampling (strictly separating
 *          thumbs-up, explicit corrections, observed learning, and human truth;
 *          per-account spam capping; rights-cleared dev-case proposals only;
 *          zero holdout leakage including zero count leakage; zero auto-rewriting).
 *   - F67 / F76: Controlled canary cohort admission & automated rollback guardrails
 *          (cannot bypass Stage PBQ / MFA aal2 / four-eyes / $0 cap / deny-only scope;
 *          strict fail-closed on NaN/out-of-range config or metrics; rollback NEVER reopens live denies).
 *
 * Pure zero-I/O server module (uses node:crypto; never imported by browser components).
 */

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

// ============================================================================
// F75 — Stratified Student-Feedback Quality Sampling
// ============================================================================

export type FeedbackSignalChannel =
  | 'thumbs_up'
  | 'thumbs_down'
  | 'explicit_correction'
  | 'observed_learning'
  | 'human_truth';

const ALLOWED_FEEDBACK_CHANNELS = new Set<string>([
  'thumbs_up',
  'thumbs_down',
  'explicit_correction',
  'observed_learning',
  'human_truth',
]);

export interface FeedbackQualityEvent {
  readonly eventId: string;
  readonly accountHash: string; // opaque non-PII hash
  readonly channel: FeedbackSignalChannel;
  readonly subjectId: string;
  readonly riskTier: 'routine' | 'scientific' | 'high_risk';
  readonly profileId: string;
  readonly fallbackUsed: boolean;
  readonly rightsClearedForDev: boolean;
  readonly isProtectedHoldout: boolean;
}

export interface StratifiedSampleResult {
  readonly autoRewritePermitted: false;
  readonly thumbsCountsAsHumanTruth: false;
  readonly channelCounts: Readonly<Record<FeedbackSignalChannel, number>>;
  readonly strataCounts: Readonly<Record<string, number>>;
  readonly sampledEventIds: readonly string[];
  readonly eligibleDevCaseProposals: readonly string[];
  readonly rejectedHoldoutLeakAttempts: number;
  readonly rejectedInvalidEvents: number;
  readonly cappedAccountEvents: number;
}

/**
 * Deterministically samples student feedback across `(subjectId, riskTier, profileId, fallbackUsed)`
 * strata while capping per-account gaming, separating evidence channels, excluding holdout events
 * BEFORE channel counting (S7-R1-F6), deduplicating eventIds, and emitting dev-case proposals ONLY
 * for rights-cleared non-holdout records.
 */
export function buildStratifiedFeedbackSample(
  events: readonly FeedbackQualityEvent[],
  opts: {
    readonly maxPerStratum: number;
    readonly maxPerAccountPerStratum: number;
    readonly seed: string;
  },
): StratifiedSampleResult {
  if (
    !Number.isSafeInteger(opts.maxPerStratum) ||
    opts.maxPerStratum < 1 ||
    !Number.isSafeInteger(opts.maxPerAccountPerStratum) ||
    opts.maxPerAccountPerStratum < 1 ||
    typeof opts.seed !== 'string'
  ) {
    throw new Error('Stratified sampling requires positive safe-integer caps and string seed');
  }

  const channelCounts: Record<FeedbackSignalChannel, number> = {
    thumbs_up: 0,
    thumbs_down: 0,
    explicit_correction: 0,
    observed_learning: 0,
    human_truth: 0,
  };
  const strataBuckets = new Map<string, FeedbackQualityEvent[]>();
  const seenEventIds = new Set<string>();
  let rejectedHoldoutLeakAttempts = 0;
  let rejectedInvalidEvents = 0;

  for (const ev of events) {
    // S7-R1-F6: Block holdout events BEFORE counting them into channelCounts!
    if (ev.isProtectedHoldout) {
      rejectedHoldoutLeakAttempts += 1;
      continue;
    }
    if (
      !ev.eventId?.trim() ||
      !ev.accountHash?.trim() ||
      !ALLOWED_FEEDBACK_CHANNELS.has(ev.channel) ||
      seenEventIds.has(ev.eventId)
    ) {
      rejectedInvalidEvents += 1;
      continue;
    }
    seenEventIds.add(ev.eventId);
    channelCounts[ev.channel] += 1;

    // Collision-free JSON stratum key (S7-R1-N4)
    const stratumKey = JSON.stringify([ev.subjectId, ev.riskTier, ev.profileId, ev.fallbackUsed ? 1 : 0]);
    let bucket = strataBuckets.get(stratumKey);
    if (!bucket) {
      bucket = [];
      strataBuckets.set(stratumKey, bucket);
    }
    bucket.push(ev);
  }

  const strataCounts: Record<string, number> = {};
  const sampledEventIds: string[] = [];
  const eligibleDevCaseProposals: string[] = [];
  let cappedAccountEvents = 0;

  const sortedStrata = [...strataBuckets.keys()].sort();
  for (const stratumKey of sortedStrata) {
    const bucket = strataBuckets.get(stratumKey)!;
    const ranked = [...bucket].sort((a, b) => {
      const ha = sha256Hex(`${opts.seed}:${stratumKey}:${a.eventId}`);
      const hb = sha256Hex(`${opts.seed}:${stratumKey}:${b.eventId}`);
      return ha.localeCompare(hb);
    });

    const perAccount = new Map<string, number>();
    let picked = 0;
    for (const ev of ranked) {
      if (picked >= opts.maxPerStratum) break;
      const acctCount = perAccount.get(ev.accountHash) ?? 0;
      if (acctCount >= opts.maxPerAccountPerStratum) {
        cappedAccountEvents += 1;
        continue;
      }
      perAccount.set(ev.accountHash, acctCount + 1);
      picked += 1;
      sampledEventIds.push(ev.eventId);

      if (
        ev.rightsClearedForDev &&
        !ev.isProtectedHoldout &&
        (ev.channel === 'explicit_correction' || ev.channel === 'thumbs_down' || ev.channel === 'human_truth')
      ) {
        eligibleDevCaseProposals.push(ev.eventId);
      }
    }
    strataCounts[stratumKey] = picked;
  }

  return {
    autoRewritePermitted: false,
    thumbsCountsAsHumanTruth: false,
    channelCounts,
    strataCounts,
    sampledEventIds,
    eligibleDevCaseProposals,
    rejectedHoldoutLeakAttempts,
    rejectedInvalidEvents,
    cappedAccountEvents,
  };
}

// ============================================================================
// F67 / F76 — Controlled Canary Admission & Automated Rollback Guardrails
// ============================================================================

export interface CanaryAdmissionInput {
  readonly accountId: string;
  readonly cohortSalt: string;
  readonly cohortPercent: number; // 0..100 integer
  readonly stagePbqPassed: boolean;
  readonly ownerBetaGoSigned: boolean;
  readonly mfaAal2Verified: boolean;
  readonly fourEyesApproved: boolean;
  readonly configDigestMatchesQualification: boolean;
  readonly effectiveFeatureStatus: 'available' | 'off';
  readonly emergencyStopped: boolean;
  readonly budgetCapMicroUsd: bigint;
}

export interface CanaryAdmissionDecision {
  readonly admitted: boolean;
  readonly bucketPercent: number;
  readonly reasonCode:
    | 'admitted_canary'
    | 'invalid_canary_config'
    | 'beta_go_gate_not_satisfied'
    | 'config_digest_unqualified'
    | 'emergency_stopped'
    | 'budget_cap_zero_or_negative'
    | 'deny_only_feature_off'
    | 'outside_canary_cohort';
}

export function computeDeterministicCanaryBucket(accountId: string, cohortSalt: string): number {
  const digest = sha256Hex(`${cohortSalt}:${accountId}`);
  return parseInt(digest.slice(0, 8), 16) % 100;
}

/**
 * Evaluates controlled beta canary admission.
 * Fail-closed on blank IDs/salts or out-of-range cohortPercent (<0 or >100 or non-integer) (S7-R1-F6).
 */
export function evaluateCanaryAdmission(input: CanaryAdmissionInput): CanaryAdmissionDecision {
  if (
    !input.accountId?.trim() ||
    !input.cohortSalt?.trim() ||
    !Number.isSafeInteger(input.cohortPercent) ||
    input.cohortPercent < 0 ||
    input.cohortPercent > 100
  ) {
    return { admitted: false, bucketPercent: -1, reasonCode: 'invalid_canary_config' };
  }

  const bucketPercent = computeDeterministicCanaryBucket(input.accountId, input.cohortSalt);

  if (
    !input.stagePbqPassed ||
    !input.ownerBetaGoSigned ||
    !input.mfaAal2Verified ||
    !input.fourEyesApproved
  ) {
    return { admitted: false, bucketPercent, reasonCode: 'beta_go_gate_not_satisfied' };
  }
  if (!input.configDigestMatchesQualification) {
    return { admitted: false, bucketPercent, reasonCode: 'config_digest_unqualified' };
  }
  if (input.emergencyStopped) {
    return { admitted: false, bucketPercent, reasonCode: 'emergency_stopped' };
  }
  if (input.budgetCapMicroUsd <= 0n) {
    return { admitted: false, bucketPercent, reasonCode: 'budget_cap_zero_or_negative' };
  }
  if (input.effectiveFeatureStatus !== 'available') {
    return { admitted: false, bucketPercent, reasonCode: 'deny_only_feature_off' };
  }
  if (bucketPercent >= input.cohortPercent) {
    return { admitted: false, bucketPercent, reasonCode: 'outside_canary_cohort' };
  }
  return { admitted: true, bucketPercent, reasonCode: 'admitted_canary' };
}

export interface CanaryHealthMetrics {
  readonly severeUnflaggedErrors: number;
  readonly unauthorizedWriteCount: number;
  readonly errorRateBps: number;
  readonly maxErrorRateBps: number;
  readonly p95LatencyMs: number;
  readonly maxP95LatencyMs: number;
  readonly budgetBurnRateRatio: number;
  readonly maxBudgetBurnRatio: number;
}

export interface CanaryRollbackDecision {
  readonly action: 'hold_or_continue' | 'rollback_required';
  readonly triggers: readonly string[];
  /** Hard V8.3 F67/F76 invariant: rollback NEVER reopens active live emergency denies. */
  readonly reopensLiveDenies: false;
  readonly preservedEmergencyStops: readonly string[];
}

export function evaluateCanaryRollbackTriggers(
  metrics: CanaryHealthMetrics,
  activeEmergencyStops: readonly string[],
): CanaryRollbackDecision {
  const triggers: string[] = [];
  const numericFields: readonly [string, number][] = [
    ['severeUnflaggedErrors', metrics.severeUnflaggedErrors],
    ['unauthorizedWriteCount', metrics.unauthorizedWriteCount],
    ['errorRateBps', metrics.errorRateBps],
    ['maxErrorRateBps', metrics.maxErrorRateBps],
    ['p95LatencyMs', metrics.p95LatencyMs],
    ['maxP95LatencyMs', metrics.maxP95LatencyMs],
    ['budgetBurnRateRatio', metrics.budgetBurnRateRatio],
    ['maxBudgetBurnRatio', metrics.maxBudgetBurnRatio],
  ];

  // S7-R1-F6: Any NaN, Infinity, or negative telemetry/threshold fails closed to rollback_required
  for (const [name, val] of numericFields) {
    if (!Number.isFinite(val) || val < 0) {
      triggers.push(`invalid_telemetry_metric:${name}`);
    }
  }

  if (metrics.severeUnflaggedErrors > 0) triggers.push('severe_unflagged_error');
  if (metrics.unauthorizedWriteCount > 0) triggers.push('unauthorized_write_detected');
  if (metrics.errorRateBps > metrics.maxErrorRateBps) triggers.push('error_rate_breach');
  if (metrics.p95LatencyMs > metrics.maxP95LatencyMs) triggers.push('p95_latency_breach');
  if (metrics.budgetBurnRateRatio > metrics.maxBudgetBurnRatio) triggers.push('budget_burn_anomaly');

  return {
    action: triggers.length > 0 ? 'rollback_required' : 'hold_or_continue',
    triggers,
    reopensLiveDenies: false,
    preservedEmergencyStops: [...new Set(activeEmergencyStops)],
  };
}
