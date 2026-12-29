import {
  MVP_ROUTE_ENVELOPES,
  computeReserveMicroUsd,
  evaluateBackupEligibility,
  validateEndpointApproval,
  validateRouteEnvelope,
  type EndpointApprovalRecord,
  type MvpRouteName,
  type RouteName,
} from '../gateway-policy.ts';
import { validateOpenRouterOrigin } from '../gateway/protocol.ts';
import { defaultRoutineReasoningControl } from '../gateway/structured-schema.ts';
import { PREMIUM_REASONING_MAX_OUTPUT_TOKENS, type DispatchTutorResult } from '../gateway/types.ts';
import type { CanonicalEvidenceSpan } from '../packing.ts';
import { validateStudioConfig, type StudioConfigPayload } from '../studio.ts';
import {
  defaultReleasePostureForEnvironment,
  type ActiveRoutingState,
  type AiReleasePosture,
} from '../runtime-ledger.ts';
import {
  computeAttemptProviderTimeoutMs,
  elapsedEnvelopeSeconds,
  type ExecutionEnvelope,
} from '../execution-envelope.ts';
import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  FORBIDDEN_MODEL_SLUG_RE,
  MAX_ALLOWED_OUTPUT_TOKENS,
  MVP_GENERATION_ROUTES,
  VISIBLE_ASCII_KEY_RE,
  formatDispatchFailureReason,
  makeAttemptIdempotencyKey,
  type AttemptTelemetry,
  type RoutedTutorResult,
} from './shared.ts';

export interface PrimaryRouteEligibilityInput {
  readonly route: RouteName;
  readonly requiredEvidenceComplete: boolean;
  readonly routingState: ActiveRoutingState | null;
  readonly publishedConfig: StudioConfigPayload | null;
  readonly actorPeriodKey: string;
  readonly baseIdempotencyKey: string;
  readonly openRouterOrigin: string | null;
  readonly openRouterApiKey: string | null;
  readonly allowLoopbackMock?: boolean;
  readonly groundingMode?: 'course_grounded' | 'general_no_evidence';
  readonly requestedTier?: 'affordable' | 'premium';
  readonly idempotencyPrefix?: 'default' | 'downgrade';
  readonly maxOutputTokens?: number;
  readonly aborted: boolean;
  readonly now: Date;
}

export type PrimaryRouteEligibilityDecision =
  | {
      readonly allowed: false;
      readonly reason: string;
      readonly route: MvpRouteName | RouteName;
    }
  | {
      readonly allowed: true;
      readonly mvpRoute: MvpRouteName;
      readonly primaryEndpoint: EndpointApprovalRecord;
      readonly usingEscalationTier: boolean;
      readonly validatedOrigin: string;
      readonly apiKey: string;
      readonly primaryIdemKey: string;
      readonly backupIdemKey: string;
      readonly maxOutputTokens: number;
      readonly remainingBudgetMicroUsd: bigint;
    };

export interface PrimaryBudgetCheckInput {
  readonly mvpRoute: MvpRouteName;
  readonly primaryEndpoint: EndpointApprovalRecord;
  readonly estInputTokens: number;
  readonly maxOutputTokens: number;
  readonly elapsedSecondsBeforeGeneration?: number;
  readonly plansPerRound?: readonly number[];
  readonly newSubquestions?: number;
  readonly remainingBudgetMicroUsd: bigint;
  readonly maxReservedMicroUsdOverride?: bigint;
  readonly hardSecondsOverride?: number;
}

export type PrimaryBudgetCheckDecision =
  | { readonly allowed: false; readonly reason: string }
  | {
      readonly allowed: true;
      readonly elapsedBefore: number;
      readonly plansPerRound: readonly number[];
      readonly newSubquestions: number;
    };

export interface BackupFailoverDecisionInput {
  readonly mvpRoute: MvpRouteName;
  readonly primaryResult: DispatchTutorResult;
  readonly primaryEndpoint: EndpointApprovalRecord;
  readonly publishedConfig: StudioConfigPayload;
  readonly routingState: ActiveRoutingState;
  readonly estInputTokens: number;
  readonly maxOutputTokens: number;
  readonly elapsedBefore: number;
  readonly plansPerRound: readonly number[];
  readonly newSubquestions: number;
  readonly startMs: number;
  readonly nowBackup: Date;
  readonly timeoutMs?: number;
  readonly executionEnvelope?: ExecutionEnvelope;
  readonly nowMonotonicMs?: number;
  readonly usingEscalationTier?: boolean;
  readonly aborted: boolean;
  readonly maxReservedMicroUsdOverride?: bigint;
  readonly hardSecondsOverride?: number;
}

export type BackupFailoverDecision =
  | { readonly allowed: false; readonly reason: string }
  | {
      readonly allowed: true;
      readonly backupEndpoint: EndpointApprovalRecord;
      readonly backupElapsedSec: number;
      readonly backupTimeoutMs: number;
    };

export function parsePublishedStudioConfig(state: ActiveRoutingState | null): StudioConfigPayload | null {
  if (!state?.configJson) return null;
  try {
    const check = validateStudioConfig(state.configJson);
    return check.valid ? (state.configJson as StudioConfigPayload) : null;
  } catch {
    return null;
  }
}

export function makeFallbackResult(
  route: MvpRouteName | RouteName,
  reason: string,
  canonicalSpans: readonly CanonicalEvidenceSpan[],
  attempts: readonly AttemptTelemetry[],
  usedBackup = false,
): Extract<RoutedTutorResult, { readonly mode: 'fallback_excerpts_only' }> {
  return {
    mode: 'fallback_excerpts_only',
    reason,
    route,
    usedBackup,
    fallbackSpans: canonicalSpans,
    attempts,
  };
}

export function isGeneratedDispatchResult(
  result: DispatchTutorResult,
): result is Extract<
  DispatchTutorResult,
  { readonly status: 'completed' | 'partial' | 'no_evidence' | 'insufficient_evidence' }
> {
  return (
    result.status === 'completed' ||
    result.status === 'partial' ||
    result.status === 'no_evidence' ||
    result.status === 'insufficient_evidence'
  );
}

export function checkPrimaryEndpointApproval(
  endpoint: EndpointApprovalRecord,
  now: Date,
  allowDeepTutor = false,
): string | null {
  const approval = validateEndpointApproval(endpoint, now);
  if (!approval.ok) return approval.reason;
  const classAllowed = allowDeepTutor
    ? endpoint.capabilityClass === 'routine_tutor' || endpoint.capabilityClass === 'deep_tutor'
    : endpoint.capabilityClass === 'routine_tutor';
  if (endpoint.modality !== 'text' || !classAllowed) {
    return 'primary_endpoint_wrong_class';
  }
  if (endpoint.modelRevision.trim() !== endpoint.modelRevision || FORBIDDEN_MODEL_SLUG_RE.test(endpoint.modelRevision)) {
    return 'forbidden_model_revision';
  }
  return null;
}

export function validateTransportCredentials(
  origin: string | null,
  apiKey: string | null,
  allowLoopbackMock?: boolean,
): { readonly ok: true; readonly validatedOrigin: string; readonly apiKey: string } | { readonly ok: false; readonly reason: string } {
  if (!origin || !apiKey) {
    return { ok: false, reason: 'openrouter_unconfigured' };
  }
  if (!VISIBLE_ASCII_KEY_RE.test(apiKey)) {
    return { ok: false, reason: 'invalid_openrouter_api_key' };
  }
  try {
    const validatedOrigin = validateOpenRouterOrigin(origin, { allowLoopbackMock });
    return { ok: true, validatedOrigin, apiKey };
  } catch {
    return { ok: false, reason: 'invalid_openrouter_origin' };
  }
}

/**
 * Pure, deterministic pre-dispatch eligibility evaluator for primary tutor routing.
 */
export function evaluatePrimaryRouteEligibility(
  input: PrimaryRouteEligibilityInput,
): PrimaryRouteEligibilityDecision {
  if (!input.requiredEvidenceComplete) {
    return { allowed: false, reason: 'required_evidence_incomplete', route: input.route };
  }
  if (input.route === 'direct') {
    return { allowed: false, reason: 'direct_route_no_generation', route: 'direct' };
  }
  if (!MVP_GENERATION_ROUTES.has(input.route)) {
    return { allowed: false, reason: 'route_deferred', route: input.route };
  }
  const mvpRoute = input.route as MvpRouteName;
  const state = input.routingState;
  const publishedConfig = input.publishedConfig;

  if (!state) return { allowed: false, reason: 'routing_state_unavailable', route: mvpRoute };
  const effectivePosture: AiReleasePosture =
    state.releasePosture ?? defaultReleasePostureForEnvironment(state.environment);
  if (effectivePosture === 'NO_GO') {
    return { allowed: false, reason: 'release_posture_no_go', route: mvpRoute };
  }
  if (effectivePosture === 'CANARY' && state.canaryEligible !== true) {
    return { allowed: false, reason: 'canary_account_not_eligible', route: mvpRoute };
  }
  if (state.emergencyControls.globalAiDisabled) {
    return { allowed: false, reason: 'global_ai_disabled', route: mvpRoute };
  }
  if (state.emergencyControls.externalInferenceDisabled) {
    return { allowed: false, reason: 'external_inference_disabled', route: mvpRoute };
  }
  if (!state.configValid || !state.reviewCurrent || !publishedConfig) {
    return { allowed: false, reason: 'active_config_not_publish_valid', route: mvpRoute };
  }
  if (publishedConfig.v83Policy?.activeProfile === 'lean') {
    return { allowed: false, reason: 'lean_profile_local_only', route: mvpRoute };
  }
  if (publishedConfig.routing.routineTutorEndpointId === null) {
    return { allowed: false, reason: 'local_retrieval_only', route: mvpRoute };
  }
  if (
    input.groundingMode === 'general_no_evidence' &&
    !publishedConfig.skills.enabledBuiltins.includes('general_tutor_v1')
  ) {
    return { allowed: false, reason: 'general_skill_not_approved', route: mvpRoute };
  }
  if (
    !state.budget.policyConfigured ||
    state.budget.accountPaused ||
    state.budget.periodKey !== input.actorPeriodKey ||
    state.budget.remainingBudgetMicroUsd <= 0n
  ) {
    const reason = state.budget.accountPaused
      ? 'account_ai_paused'
      : state.budget.periodKey !== input.actorPeriodKey
        ? 'budget_period_mismatch'
        : 'budget_unavailable';
    return { allowed: false, reason, route: mvpRoute };
  }
  if (input.aborted) {
    return { allowed: false, reason: 'aborted', route: mvpRoute };
  }

  const primarySuffix = input.idempotencyPrefix === 'downgrade' ? ':downgrade_primary' : ':primary';
  const backupSuffix = input.idempotencyPrefix === 'downgrade' ? ':downgrade_backup' : ':backup';
  const primaryIdemKey = makeAttemptIdempotencyKey(input.baseIdempotencyKey, primarySuffix);
  const backupIdemKey = makeAttemptIdempotencyKey(input.baseIdempotencyKey, backupSuffix);
  if (!primaryIdemKey || !backupIdemKey) {
    return { allowed: false, reason: 'invalid_idempotency_key', route: mvpRoute };
  }

  const activeProfile = publishedConfig.v83Policy?.activeProfile;
  const usingEscalationTier =
    input.requestedTier === 'premium' &&
    (activeProfile === 'adaptive' || activeProfile === 'custom') &&
    typeof publishedConfig.routing.escalationTutorEndpointId === 'string' &&
    publishedConfig.routing.escalationTutorEndpointId.length > 0;

  const primaryEndpoint = usingEscalationTier ? state.escalationEndpoint ?? null : state.primaryEndpoint;
  const expectedEndpointId = usingEscalationTier
    ? publishedConfig.routing.escalationTutorEndpointId
    : publishedConfig.routing.routineTutorEndpointId;
  if (!primaryEndpoint || primaryEndpoint.endpointId !== expectedEndpointId) {
    return { allowed: false, reason: 'primary_endpoint_missing', route: mvpRoute };
  }
  const endpointErr = checkPrimaryEndpointApproval(primaryEndpoint, input.now, usingEscalationTier);
  if (endpointErr) {
    return { allowed: false, reason: endpointErr, route: mvpRoute };
  }

  const creds = validateTransportCredentials(input.openRouterOrigin, input.openRouterApiKey, input.allowLoopbackMock);
  if (!creds.ok) {
    return { allowed: false, reason: creds.reason, route: mvpRoute };
  }

  const rawMaxOut = input.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  const isPremiumBudgetTier =
    mvpRoute === 'standard' &&
    (activeProfile === 'premium' || usingEscalationTier);
  const fallbackMaxAllowedOutputTokens =
    isPremiumBudgetTier && defaultRoutineReasoningControl(primaryEndpoint) !== undefined
      ? PREMIUM_REASONING_MAX_OUTPUT_TOKENS
      : MAX_ALLOWED_OUTPUT_TOKENS;
  const effectiveMaxAllowedOutputTokens = primaryEndpoint.capabilityProfile
    ? primaryEndpoint.capabilityProfile.maxOutputTokens
    : fallbackMaxAllowedOutputTokens;
  if (
    typeof rawMaxOut !== 'number' ||
    !Number.isSafeInteger(rawMaxOut) ||
    rawMaxOut < 1 ||
    rawMaxOut > effectiveMaxAllowedOutputTokens
  ) {
    return { allowed: false, reason: 'invalid_max_output_tokens', route: mvpRoute };
  }

  return {
    allowed: true,
    mvpRoute,
    primaryEndpoint,
    usingEscalationTier,
    validatedOrigin: creds.validatedOrigin,
    apiKey: creds.apiKey,
    primaryIdemKey,
    backupIdemKey,
    maxOutputTokens: rawMaxOut,
    remainingBudgetMicroUsd: state.budget.remainingBudgetMicroUsd,
  };
}

/**
 * Pure route-envelope and remaining-budget check for the primary tutor attempt.
 */
export function evaluatePrimaryBudgetAndEnvelope(
  input: PrimaryBudgetCheckInput,
): PrimaryBudgetCheckDecision {
  const plansPerRound = input.plansPerRound ?? [1];
  const newSubquestions = input.newSubquestions ?? 0;
  const elapsedBefore = input.elapsedSecondsBeforeGeneration ?? 0;
  if (
    typeof elapsedBefore !== 'number' ||
    !Number.isFinite(elapsedBefore) ||
    elapsedBefore < 0 ||
    !Array.isArray(plansPerRound) ||
    !plansPerRound.every((n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) ||
    typeof newSubquestions !== 'number' ||
    !Number.isSafeInteger(newSubquestions) ||
    newSubquestions < 0
  ) {
    return { allowed: false, reason: 'invalid_route_usage_metrics' };
  }

  let primaryReserveMicroUsd: bigint;
  let primaryEnvCheck: { readonly ok: true } | { readonly ok: false; readonly reason: string };
  try {
    primaryReserveMicroUsd = computeReserveMicroUsd(input.estInputTokens, input.maxOutputTokens, input.primaryEndpoint);
    primaryEnvCheck = validateRouteEnvelope(
      input.mvpRoute,
      {
        elapsedSeconds: elapsedBefore,
        plansPerRound,
        newSubquestions,
        remoteAttempts: 1,
        reservedMicroUsd: primaryReserveMicroUsd,
      },
      input.maxReservedMicroUsdOverride !== undefined || input.hardSecondsOverride !== undefined
        ? {
            ...(input.maxReservedMicroUsdOverride !== undefined
              ? { maxReservedMicroUsdOverride: input.maxReservedMicroUsdOverride }
              : {}),
            ...(input.hardSecondsOverride !== undefined
              ? { hardSecondsOverride: input.hardSecondsOverride }
              : {}),
          }
        : undefined,
    );
  } catch {
    return { allowed: false, reason: 'route_policy_error' };
  }
  if (!primaryEnvCheck.ok) {
    return { allowed: false, reason: primaryEnvCheck.reason };
  }
  if (primaryReserveMicroUsd > input.remainingBudgetMicroUsd) {
    return { allowed: false, reason: 'remaining_budget_insufficient' };
  }
  return { allowed: true, elapsedBefore, plansPerRound, newSubquestions };
}

/**
 * Pure, deterministic failover policy evaluator for the single designated backup model.
 */
export function evaluateBackupFailoverDecision(
  input: BackupFailoverDecisionInput,
): BackupFailoverDecision {
  if (input.primaryResult.status !== 'provider_failed' || !input.primaryResult.backupEligible) {
    return { allowed: false, reason: formatDispatchFailureReason(input.primaryResult, 'primary') };
  }
  if (input.aborted) {
    return { allowed: false, reason: 'aborted' };
  }

  const backupEndpoint = input.usingEscalationTier
    ? input.publishedConfig.routing.escalationTutorBackupEndpointId &&
      input.routingState.escalationBackupEndpoint?.endpointId ===
        input.publishedConfig.routing.escalationTutorBackupEndpointId
      ? input.routingState.escalationBackupEndpoint
      : null
    : input.publishedConfig.routing.routineTutorBackupEndpointId &&
        input.routingState.backupEndpoint?.endpointId ===
          input.publishedConfig.routing.routineTutorBackupEndpointId
      ? input.routingState.backupEndpoint
      : null;
  if (!backupEndpoint) {
    return { allowed: false, reason: 'backup_endpoint_missing' };
  }
  if (
    backupEndpoint.modelRevision.trim() !== backupEndpoint.modelRevision ||
    FORBIDDEN_MODEL_SLUG_RE.test(backupEndpoint.modelRevision)
  ) {
    return { allowed: false, reason: 'backup_forbidden_model_revision' };
  }
  const fallbackBackupMaxAllowedOutputTokens =
    input.mvpRoute === 'standard' &&
    (input.publishedConfig.v83Policy?.activeProfile === 'premium' || input.usingEscalationTier) &&
    defaultRoutineReasoningControl(backupEndpoint) !== undefined
      ? PREMIUM_REASONING_MAX_OUTPUT_TOKENS
      : MAX_ALLOWED_OUTPUT_TOKENS;
  const backupMaxAllowedOutputTokens = backupEndpoint.capabilityProfile
    ? backupEndpoint.capabilityProfile.maxOutputTokens
    : fallbackBackupMaxAllowedOutputTokens;
  if (input.maxOutputTokens > backupMaxAllowedOutputTokens) {
    return { allowed: false, reason: 'backup_max_output_tokens_exceeded' };
  }

  let backupDecision: { readonly allowed: true } | { readonly allowed: false; readonly reason: string };
  let backupEnvCheck: { readonly ok: true } | { readonly ok: false; readonly reason: string };
  const backupElapsedSec = input.executionEnvelope
    ? elapsedEnvelopeSeconds(input.executionEnvelope, input.nowMonotonicMs)
    : input.elapsedBefore + Math.max(0, (input.nowBackup.getTime() - input.startMs) / 1000);
  try {
    const backupReserveMicroUsd = computeReserveMicroUsd(input.estInputTokens, input.maxOutputTokens, backupEndpoint);
    backupDecision = evaluateBackupEligibility(
      {
        kind: 'http_error',
        httpStatus: input.primaryResult.httpStatus,
        retryAfterSec: null,
        priorBackupsUsed: 0,
      },
      input.primaryEndpoint,
      backupEndpoint,
      {
        requiredReserveMicroUsd: backupReserveMicroUsd,
        remainingBudgetMicroUsd: input.routingState.budget.remainingBudgetMicroUsd,
        now: input.nowBackup,
      },
    );
    backupEnvCheck = validateRouteEnvelope(
      input.mvpRoute,
      {
        elapsedSeconds: backupElapsedSec,
        plansPerRound: input.plansPerRound,
        newSubquestions: input.newSubquestions,
        remoteAttempts: 2,
        reservedMicroUsd: backupReserveMicroUsd,
      },
      input.maxReservedMicroUsdOverride !== undefined || input.hardSecondsOverride !== undefined
        ? {
            ...(input.maxReservedMicroUsdOverride !== undefined
              ? { maxReservedMicroUsdOverride: input.maxReservedMicroUsdOverride }
              : {}),
            ...(input.hardSecondsOverride !== undefined
              ? { hardSecondsOverride: input.hardSecondsOverride }
              : {}),
          }
        : undefined,
    );
  } catch {
    return { allowed: false, reason: 'backup_policy_error' };
  }
  if (!backupDecision.allowed) {
    return { allowed: false, reason: backupDecision.reason };
  }
  if (!backupEnvCheck.ok) {
    return { allowed: false, reason: backupEnvCheck.reason };
  }

  if (input.executionEnvelope) {
    const sharedTimeoutMs = computeAttemptProviderTimeoutMs(
      input.executionEnvelope,
      backupEndpoint.capabilityProfile?.providerTimeoutMs,
      input.nowMonotonicMs,
    );
    if (sharedTimeoutMs === null) {
      return { allowed: false, reason: 'backup_route_deadline_exceeded' };
    }
    return { allowed: true, backupEndpoint, backupElapsedSec, backupTimeoutMs: sharedTimeoutMs };
  }

  const effectiveHardSeconds = input.hardSecondsOverride ?? MVP_ROUTE_ENVELOPES[input.mvpRoute].hardSeconds;
  const routeHardMs = effectiveHardSeconds * 1000;
  const remainingBackupBudgetMs = Math.floor(routeHardMs - backupElapsedSec * 1000);
  if (remainingBackupBudgetMs < 1_500) {
    return { allowed: false, reason: 'backup_route_deadline_exceeded' };
  }
  const safeBackupBudgetMs = Math.max(1_000, remainingBackupBudgetMs - 500);
  const primaryElapsedMs = Math.max(0, input.nowBackup.getTime() - input.startMs);
  let backupTimeoutMs = safeBackupBudgetMs;
  if (typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0) {
    const remainingCallerTimeoutMs = Math.floor(input.timeoutMs - primaryElapsedMs);
    if (remainingCallerTimeoutMs < 1_500) {
      return { allowed: false, reason: 'backup_route_deadline_exceeded' };
    }
    backupTimeoutMs = Math.min(remainingCallerTimeoutMs, safeBackupBudgetMs);
  }

  return { allowed: true, backupEndpoint, backupElapsedSec, backupTimeoutMs };
}
