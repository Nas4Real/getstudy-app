import type { EndpointCapabilityProfile } from './endpoint-capabilities.ts';

export type EndpointModality = 'text' | 'vision' | 'embedding' | 'rerank' | 'stt';
export type EndpointCapabilityClass = 'routine_tutor' | 'deep_tutor' | 'vision_tutor' | 'embedding' | 'rerank' | 'decision';
export type EndpointApprovalStatus = 'draft' | 'approved' | 'revoked' | 'quarantined';
export type MvpRouteName = 'direct' | 'discovery' | 'standard';
export type DeferredRouteName = 'visual' | 'deep' | 'single_action' | 'compound';
export type RouteName = MvpRouteName | DeferredRouteName;

export interface TokenPricing {
  readonly inputNanoUsdPerToken: number;
  readonly outputNanoUsdPerToken: number;
}

export interface EndpointApprovalRecord extends TokenPricing {
  readonly endpointId: string;
  readonly provider: string;
  readonly modelRevision: string;
  readonly modality: EndpointModality;
  readonly capabilityClass: EndpointCapabilityClass;
  readonly region: string;
  readonly retentionPolicy: string;
  readonly zdrEnforced: boolean;
  readonly allowDataCollection: boolean;
  readonly privateDataApproved: boolean;
  readonly maxRpm: number;
  readonly maxTpm: number;
  readonly maxConcurrency: number;
  readonly approvalStatus: EndpointApprovalStatus;
  readonly expiresAt: string;
  readonly supportsStructuredOutputs?: boolean;
  /** Exact OpenRouter routing tag (e.g. `azure`, `google-vertex/global`, `mistral/zdr`) pinned in `provider.only`/`provider.order` (A08/F11). */
  readonly exactEndpointSlug?: string | null;
  /** Whether the OpenRouter ZDR catalog flags provider safety retention on this exact endpoint. */
  readonly safetyRetention?: boolean | null;
  /** Server-verified endpoint capability profile from qualification receipt or parity baseline (F04/F13). */
  readonly capabilityProfile?: EndpointCapabilityProfile | null;
  /** Immutable qualification receipt UUID bound to this endpoint approval (F04/F14). */
  readonly qualificationReceiptId?: string | null;
  /** ISO UTC expiration timestamp of the bound qualification receipt (F14). */
  readonly qualificationExpiresAt?: string | null;
}

export interface PrimaryFailureInfo {
  readonly kind: 'http_error' | 'unusable_response' | 'timeout' | 'cancelled' | 'uncertain';
  readonly httpStatus: number | null;
  readonly retryAfterSec: number | null;
  readonly priorBackupsUsed: number;
}

export interface BackupBudgetContext {
  readonly requiredReserveMicroUsd: bigint;
  readonly remainingBudgetMicroUsd: bigint;
  readonly now: Date;
}

export interface RouteEnvelopeSpec {
  readonly hardSeconds: number;
  readonly p95TargetSeconds: number;
  readonly maxRounds: number;
  readonly maxPhysicalPlans: number;
  readonly maxPerRoundPlans: number;
  readonly maxNewSubquestions: number;
  readonly maxRemoteAttempts: number;
  readonly maxReservedMicroUsd: bigint;
}

export interface RouteUsageSnapshot {
  readonly elapsedSeconds: number;
  readonly plansPerRound: readonly number[];
  readonly newSubquestions: number;
  readonly remoteAttempts: number;
  readonly reservedMicroUsd: bigint;
}

export class GatewayPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GatewayPolicyError';
  }
}

const ALLOWED_MODALITIES = new Set<string>(['text', 'vision', 'embedding', 'rerank', 'stt']);
const ALLOWED_CAPABILITIES = new Set<string>(['routine_tutor', 'deep_tutor', 'vision_tutor', 'embedding', 'rerank', 'decision']);
const DESIGNATED_BACKUP_HTTP_STATUSES = new Set<number>([404, 502, 503]);

export const MVP_ROUTE_ENVELOPES: Readonly<Record<MvpRouteName, RouteEnvelopeSpec>> = {
  direct: {
    hardSeconds: 3,
    p95TargetSeconds: 2,
    maxRounds: 0,
    maxPhysicalPlans: 0,
    maxPerRoundPlans: 0,
    maxNewSubquestions: 0,
    maxRemoteAttempts: 0,
    maxReservedMicroUsd: 0n,
  },
  discovery: {
    hardSeconds: 5,
    p95TargetSeconds: 4,
    maxRounds: 1,
    maxPhysicalPlans: 3,
    maxPerRoundPlans: 3,
    maxNewSubquestions: 1,
    maxRemoteAttempts: 3,
    maxReservedMicroUsd: 2000n,
  },
  standard: {
    hardSeconds: 15,
    p95TargetSeconds: 10,
    maxRounds: 2,
    maxPhysicalPlans: 4,
    maxPerRoundPlans: 3,
    maxNewSubquestions: 2,
    maxRemoteAttempts: 5,
    maxReservedMicroUsd: 3000n,
  },
};

/**
 * Maximum per-turn reserve ceiling (60,000 micro-USD = $0.06) strictly for the
 * `standard` route when the published Studio config activates the V8.3 `premium`
 * profile (flagship strict-ZDR reasoning models such as Claude Sonnet 5.6 / GPT-5.4
 * with bounded `effort: 'low'` and 2800-token structured-output headroom).
 * Non-premium configs remain capped at `MVP_ROUTE_ENVELOPES.standard.maxReservedMicroUsd` ($0.003).
 */
export const PREMIUM_STANDARD_MAX_RESERVED_MICRO_USD = 60_000n;

/**
 * Maximum wall-clock route deadline (26s, inside ask/route.ts maxDuration=45s Fluid Compute)
 * strictly for the `standard` route when the V8.3 `premium` or `adaptive` profile is active (F13/A09).
 */
export const PREMIUM_STANDARD_HARD_SECONDS = 26;

const DEFERRED_ROUTES = new Set<string>(['visual', 'deep', 'single_action', 'compound']);

function isTrimmedNonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

export function computeReserveMicroUsd(
  inputTokens: number,
  outputTokens: number,
  pricing: TokenPricing,
): bigint {
  if (!pricing || typeof pricing !== 'object') {
    throw new GatewayPolicyError('pricing object required');
  }
  if (
    !isNonNegativeSafeInt(inputTokens) ||
    !isNonNegativeSafeInt(outputTokens) ||
    !isNonNegativeSafeInt(pricing.inputNanoUsdPerToken) ||
    !isNonNegativeSafeInt(pricing.outputNanoUsdPerToken)
  ) {
    throw new GatewayPolicyError('tokens and nano-USD prices must be non-negative safe integers');
  }
  const totalNano =
    BigInt(inputTokens) * BigInt(pricing.inputNanoUsdPerToken) +
    BigInt(outputTokens) * BigInt(pricing.outputNanoUsdPerToken);
  return totalNano === 0n ? 0n : (totalNano + 999n) / 1000n;
}

export function validateEndpointApproval(
  endpoint: EndpointApprovalRecord,
  now: Date,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new GatewayPolicyError('valid Date required for approval evaluation');
  }
  if (!endpoint || typeof endpoint !== 'object') {
    return { ok: false, reason: 'endpoint_missing' };
  }
  if (
    !isTrimmedNonEmpty(endpoint.endpointId) ||
    !isTrimmedNonEmpty(endpoint.provider) ||
    !isTrimmedNonEmpty(endpoint.modelRevision) ||
    !isTrimmedNonEmpty(endpoint.region) ||
    !isTrimmedNonEmpty(endpoint.retentionPolicy)
  ) {
    return { ok: false, reason: 'endpoint_metadata_incomplete' };
  }
  if (!ALLOWED_MODALITIES.has(endpoint.modality) || !ALLOWED_CAPABILITIES.has(endpoint.capabilityClass)) {
    return { ok: false, reason: 'endpoint_modality_or_class_invalid' };
  }
  if (endpoint.approvalStatus === 'quarantined') {
    return { ok: false, reason: 'endpoint_quarantined' };
  }
  if (endpoint.approvalStatus !== 'approved') {
    return { ok: false, reason: 'endpoint_not_approved' };
  }
  if (endpoint.zdrEnforced !== true) {
    return { ok: false, reason: 'zdr_not_enforced' };
  }
  const normalizedRetention = endpoint.retentionPolicy.trim().toLowerCase();
  if (
    normalizedRetention !== 'zero_retention' &&
    normalizedRetention !== 'zero_data_retention' &&
    normalizedRetention !== 'zdr' &&
    normalizedRetention !== 'zdr_0d' &&
    normalizedRetention !== 'zdr_strict'
  ) {
    return { ok: false, reason: 'zdr_retention_policy_invalid' };
  }
  if (endpoint.privateDataApproved !== true) return { ok:false, reason:'private_data_not_approved' };
  if (endpoint.allowDataCollection !== false) {
    return { ok: false, reason: 'data_collection_forbidden' };
  }
  if (
    !isNonNegativeSafeInt(endpoint.inputNanoUsdPerToken) ||
    !isNonNegativeSafeInt(endpoint.outputNanoUsdPerToken) ||
    (endpoint.inputNanoUsdPerToken === 0 && endpoint.outputNanoUsdPerToken === 0)
  ) {
    return { ok: false, reason: 'pricing_missing_or_invalid' };
  }
  if (
    !isPositiveSafeInt(endpoint.maxRpm) ||
    !isPositiveSafeInt(endpoint.maxTpm) ||
    !isPositiveSafeInt(endpoint.maxConcurrency)
  ) {
    return { ok: false, reason: 'quota_limits_invalid' };
  }
  if (typeof endpoint.expiresAt !== 'string') {
    return { ok: false, reason: 'approval_expiry_invalid' };
  }
  const expiresMs = Date.parse(endpoint.expiresAt);
  if (!Number.isFinite(expiresMs)) {
    return { ok: false, reason: 'approval_expiry_invalid' };
  }
  if (expiresMs <= now.getTime()) {
    return { ok: false, reason: 'approval_expired' };
  }
  if (typeof endpoint.qualificationExpiresAt === 'string' && endpoint.qualificationExpiresAt.trim().length > 0) {
    const qualExpiresMs = Date.parse(endpoint.qualificationExpiresAt);
    if (!Number.isFinite(qualExpiresMs) || qualExpiresMs <= now.getTime()) {
      return { ok: false, reason: 'endpoint_qualification_expired' };
    }
  }
  return { ok: true };
}

export function evaluateBackupEligibility(
  failure: PrimaryFailureInfo,
  primary: EndpointApprovalRecord,
  backup: EndpointApprovalRecord | null | undefined,
  context: BackupBudgetContext,
): { readonly allowed: true } | { readonly allowed: false; readonly reason: string } {
  if (!context || typeof context !== 'object') {
    throw new GatewayPolicyError('backup budget context required');
  }
  if (!failure || typeof failure !== 'object') {
    return { allowed: false, reason: 'failure_info_missing' };
  }
  if (!isNonNegativeSafeInt(failure.priorBackupsUsed) || failure.priorBackupsUsed >= 1) {
    return { allowed: false, reason: 'backup_limit_reached' };
  }
  if (failure.kind === 'timeout' || failure.kind === 'cancelled' || failure.kind === 'uncertain') {
    return { allowed: false, reason: 'uncertain_execution_no_backup' };
  }
  if (failure.httpStatus === 429) {
    return { allowed: false, reason: 'rate_limited_no_backup' };
  }
  if (failure.retryAfterSec !== null) {
    return { allowed: false, reason: 'retry_after_no_backup' };
  }
  if (failure.kind === 'unusable_response' && failure.httpStatus !== null &&
      (!Number.isInteger(failure.httpStatus) || failure.httpStatus < 200 || failure.httpStatus >= 300)) {
    return { allowed: false, reason: 'http_status_not_backup_eligible' };
  }
  if (failure.kind === 'http_error') {
    if (typeof failure.httpStatus !== 'number' || !DESIGNATED_BACKUP_HTTP_STATUSES.has(failure.httpStatus)) {
      return { allowed: false, reason: 'http_status_not_backup_eligible' };
    }
  } else if (failure.kind !== 'unusable_response') {
    return { allowed: false, reason: 'failure_kind_not_backup_eligible' };
  }

  if (!backup) {
    return { allowed: false, reason: 'backup_endpoint_missing' };
  }
  const primaryCheck = validateEndpointApproval(primary, context.now);
  if (!primaryCheck.ok) return { allowed: false, reason: primaryCheck.reason };
  const backupCheck = validateEndpointApproval(backup, context.now);
  if (!backupCheck.ok) {
    return { allowed: false, reason: backupCheck.reason };
  }
  if (backup.endpointId === primary.endpointId) {
    return { allowed: false, reason: 'backup_must_be_distinct_endpoint' };
  }
  if (
    backup.region !== primary.region ||
    backup.retentionPolicy !== primary.retentionPolicy ||
    backup.modality !== primary.modality ||
    backup.capabilityClass !== primary.capabilityClass
  ) {
    return { allowed: false, reason: 'backup_policy_or_class_mismatch' };
  }
  if (
    typeof context.requiredReserveMicroUsd !== 'bigint' ||
    typeof context.remainingBudgetMicroUsd !== 'bigint' ||
    context.requiredReserveMicroUsd < 0n ||
    context.remainingBudgetMicroUsd < 0n
  ) {
    throw new GatewayPolicyError('budget amounts must be non-negative bigint micro-USD');
  }
  if (context.requiredReserveMicroUsd === 0n || context.requiredReserveMicroUsd > context.remainingBudgetMicroUsd) {
    return { allowed: false, reason: 'remaining_budget_insufficient' };
  }
  return { allowed: true };
}

export function validateRouteEnvelope(
  route: string,
  usage: RouteUsageSnapshot,
  options?: {
    readonly maxReservedMicroUsdOverride?: bigint;
    readonly hardSecondsOverride?: number;
  },
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (DEFERRED_ROUTES.has(route)) {
    return { ok: false, reason: 'route_deferred' };
  }
  if (typeof route !== 'string' || !Object.hasOwn(MVP_ROUTE_ENVELOPES, route)) {
    return { ok: false, reason: 'unknown_route' };
  }
  const spec = MVP_ROUTE_ENVELOPES[route as MvpRouteName];
  let effectiveMaxReservedMicroUsd = spec.maxReservedMicroUsd;
  if (options?.maxReservedMicroUsdOverride !== undefined) {
    const override = options.maxReservedMicroUsdOverride;
    if (
      route !== 'standard' ||
      typeof override !== 'bigint' ||
      override < spec.maxReservedMicroUsd ||
      override > PREMIUM_STANDARD_MAX_RESERVED_MICRO_USD
    ) {
      throw new GatewayPolicyError('invalid maxReservedMicroUsdOverride for route');
    }
    effectiveMaxReservedMicroUsd = override;
  }
  let effectiveHardSeconds = spec.hardSeconds;
  if (options?.hardSecondsOverride !== undefined) {
    const overrideSec = options.hardSecondsOverride;
    if (
      route !== 'standard' ||
      typeof overrideSec !== 'number' ||
      !Number.isSafeInteger(overrideSec) ||
      overrideSec < spec.hardSeconds ||
      overrideSec > PREMIUM_STANDARD_HARD_SECONDS
    ) {
      throw new GatewayPolicyError('invalid hardSecondsOverride for route');
    }
    effectiveHardSeconds = overrideSec;
  }
  if (
    !usage ||
    typeof usage.elapsedSeconds !== 'number' ||
    !Number.isFinite(usage.elapsedSeconds) ||
    usage.elapsedSeconds < 0 ||
    !Array.isArray(usage.plansPerRound) ||
    !isNonNegativeSafeInt(usage.newSubquestions) ||
    !isNonNegativeSafeInt(usage.remoteAttempts) ||
    typeof usage.reservedMicroUsd !== 'bigint' ||
    usage.reservedMicroUsd < 0n
  ) {
    throw new GatewayPolicyError('invalid route usage snapshot');
  }
  if (usage.elapsedSeconds > effectiveHardSeconds) {
    return { ok: false, reason: 'hard_deadline_exceeded' };
  }
  if (usage.plansPerRound.length > spec.maxRounds) {
    return { ok: false, reason: 'rounds_exceeded' };
  }
  let totalPlans = 0;
  for (const roundPlans of usage.plansPerRound) {
    if (!isNonNegativeSafeInt(roundPlans)) {
      throw new GatewayPolicyError('plansPerRound entries must be non-negative safe integers');
    }
    if (roundPlans > spec.maxPerRoundPlans) {
      return { ok: false, reason: 'per_round_plans_exceeded' };
    }
    totalPlans += roundPlans;
  }
  if (totalPlans > spec.maxPhysicalPlans) {
    return { ok: false, reason: 'physical_plans_exceeded' };
  }
  if (usage.newSubquestions > spec.maxNewSubquestions) {
    return { ok: false, reason: 'subquestions_exceeded' };
  }
  if (usage.remoteAttempts > spec.maxRemoteAttempts) {
    return { ok: false, reason: 'remote_attempts_exceeded' };
  }
  if (usage.reservedMicroUsd > effectiveMaxReservedMicroUsd) {
    return { ok: false, reason: 'route_cost_cap_exceeded' };
  }
  return { ok: true };
}
