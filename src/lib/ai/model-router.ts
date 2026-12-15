import { createHash } from 'node:crypto';
import {
  MVP_ROUTE_ENVELOPES,
  computeReserveMicroUsd,
  evaluateBackupEligibility,
  validateEndpointApproval,
  validateRouteEnvelope,
  type EndpointApprovalRecord,
  type MvpRouteName,
  type RouteName,
} from './gateway-policy.ts';
import {
  dispatchTutorViaOpenRouter,
  validateOpenRouterOrigin,
  type DispatchTutorResult,
  type LedgerPort,
} from './openrouter-gateway.ts';
import {
  packEvidence,
  validateSpan,
  type AllowedEvidenceScope,
  type CanonicalEvidenceSpan,
} from './packing.ts';
import { validateStudioConfig, type StudioConfigPayload } from './studio.ts';
import {
  compileTutorPrompt,
  resolveTutorPreferences,
  type TutorPreferences,
  type TutorPreferencesOverride,
} from './tutor-context.ts';
import {
  verifyAcademicAnswer,
  type AcademicVerificationReport,
} from './academic-verifier.ts';
import type { ValidatedTutorProjection } from './tutor-output.ts';
import type { ActiveRoutingState } from './runtime-ledger.ts';

export interface AttemptTelemetry {
  readonly role: 'primary' | 'backup';
  readonly endpointId: string;
  readonly provider: string;
  readonly modelRevision: string;
  readonly status: DispatchTutorResult['status'];
  readonly httpStatus: number | null;
  readonly generationId: string | null;
  readonly settledInputTokens: number;
  readonly settledOutputTokens: number;
  readonly reportedMicroUsd: bigint | null;
  readonly reason: string | null;
}

export interface ExecuteRoutedTutorInput {
  readonly question: string;
  readonly route: RouteName;
  readonly routingState: ActiveRoutingState | null;
  readonly openRouterOrigin: string | null;
  readonly openRouterApiKey: string | null;
  readonly allowLoopbackMock?: boolean;
  readonly ledger: LedgerPort;
  readonly actor: {
    readonly userId: string;
    readonly runId: string;
    readonly jobId?: string | null;
    readonly periodKey: string;
    readonly baseIdempotencyKey: string;
  };
  /** Either pre-verified canonical spans or raw pack candidates + optional authorized scope. */
  readonly canonicalSpans?: readonly CanonicalEvidenceSpan[];
  readonly packInput?: {
    readonly candidates: readonly CanonicalEvidenceSpan[];
    readonly allowedScope?: AllowedEvidenceScope;
    readonly maxChars?: number;
  };
  readonly preferences?: TutorPreferences;
  readonly turnOverrides?: TutorPreferencesOverride;
  readonly accountContextJson?: string | null;
  readonly maxPromptChars?: number;
  readonly maxOutputTokens?: number;
  readonly temperature?: number;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly elapsedSecondsBeforeGeneration?: number;
  readonly plansPerRound?: readonly number[];
  readonly newSubquestions?: number;
  readonly signal?: AbortSignal;
  readonly now?: () => Date;
}

export type RoutedTutorResult =
  | {
      readonly mode: 'generated';
      readonly status: 'completed' | 'partial' | 'no_evidence' | 'insufficient_evidence';
      readonly route: MvpRouteName;
      readonly usedBackup: boolean;
      readonly endpointId: string;
      readonly provider: string;
      readonly modelRevision: string;
      readonly generationId: string;
      readonly projection: ValidatedTutorProjection;
      readonly verification: AcademicVerificationReport;
      readonly canonicalSpans: readonly CanonicalEvidenceSpan[];
      readonly attempts: readonly AttemptTelemetry[];
    }
  | {
      readonly mode: 'fallback_excerpts_only';
      readonly reason: string;
      readonly route: MvpRouteName | RouteName;
      readonly usedBackup: boolean;
      readonly fallbackSpans: readonly CanonicalEvidenceSpan[];
      readonly verification?: AcademicVerificationReport;
      readonly attempts: readonly AttemptTelemetry[];
    }
  | {
      readonly mode: 'no_evidence';
      readonly reason: string;
      readonly route: MvpRouteName | RouteName;
      readonly usedBackup: false;
      readonly fallbackSpans: readonly [];
      readonly attempts: readonly [];
    };

const DEFAULT_PREFERENCES: TutorPreferences = {
  language: 'fr',
  depth: 'standard',
  courseFirst: true,
};
const DEFAULT_MAX_PROMPT_CHARS = 18_000;
const DEFAULT_MAX_PACK_CHARS = 12_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 800;
const MAX_ALLOWED_OUTPUT_TOKENS = 1200;
const MVP_GENERATION_ROUTES = new Set<string>(['discovery', 'standard']);
const FORBIDDEN_MODEL_SLUG_RE =
  /^(?:openrouter\/(?:free|auto))(?::|$)|:(?:free|online|nitro|floor|exacto|extended)(?::|$)/i;
const VISIBLE_ASCII_KEY_RE = /^[\x21-\x7e]{1,512}$/;

function estimatePromptTokens(totalChars: number): number {
  return Math.min(200_000, Math.max(64, Math.ceil(totalChars / 3) + 64));
}

function makeAttemptIdempotencyKey(baseKey: string, suffix: ':primary' | ':backup'): string | null {
  if (typeof baseKey !== 'string') return null;
  const trimmed = baseKey.trim();
  if (trimmed.length === 0 || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  const maxBaseLen = 128 - suffix.length;
  if (trimmed.length <= maxBaseLen) {
    return `${trimmed}${suffix}`;
  }
  const digest = createHash('sha256').update(trimmed, 'utf8').digest('hex').slice(0, 64);
  return `h:${digest}${suffix}`;
}

function toTelemetry(
  role: 'primary' | 'backup',
  endpoint: EndpointApprovalRecord,
  result: DispatchTutorResult,
): AttemptTelemetry {
  switch (result.status) {
    case 'completed':
    case 'partial':
    case 'no_evidence':
    case 'insufficient_evidence':
      return {
        role,
        endpointId: endpoint.endpointId,
        provider: endpoint.provider,
        modelRevision: endpoint.modelRevision,
        status: result.status,
        httpStatus: 200,
        generationId: result.generationId,
        settledInputTokens: result.settledInputTokens,
        settledOutputTokens: result.settledOutputTokens,
        reportedMicroUsd: result.reportedMicroUsd,
        reason: null,
      };
    case 'fallback_excerpts_only':
      return {
        role,
        endpointId: endpoint.endpointId,
        provider: endpoint.provider,
        modelRevision: endpoint.modelRevision,
        status: result.status,
        httpStatus: 200,
        generationId: result.generationId,
        settledInputTokens: result.settledInputTokens,
        settledOutputTokens: result.settledOutputTokens,
        reportedMicroUsd: result.reportedMicroUsd,
        reason: result.reason,
      };
    case 'rate_limited':
      return {
        role,
        endpointId: endpoint.endpointId,
        provider: endpoint.provider,
        modelRevision: endpoint.modelRevision,
        status: result.status,
        httpStatus: result.httpStatus,
        generationId: null,
        settledInputTokens: 0,
        settledOutputTokens: 0,
        reportedMicroUsd: null,
        reason: result.retryAfterSec !== null ? `rate_limited_retry_after_${result.retryAfterSec}` : 'rate_limited',
      };
    case 'provider_failed':
      return {
        role,
        endpointId: endpoint.endpointId,
        provider: endpoint.provider,
        modelRevision: endpoint.modelRevision,
        status: result.status,
        httpStatus: result.httpStatus,
        generationId: null,
        settledInputTokens: 0,
        settledOutputTokens: 0,
        reportedMicroUsd: null,
        reason: `provider_http_${result.httpStatus}`,
      };
    case 'denied':
    case 'uncertain_quarantined':
      return {
        role,
        endpointId: endpoint.endpointId,
        provider: endpoint.provider,
        modelRevision: endpoint.modelRevision,
        status: result.status,
        httpStatus: null,
        generationId: null,
        settledInputTokens: 0,
        settledOutputTokens: 0,
        reportedMicroUsd: null,
        reason: result.reason,
      };
  }
}

function resolveCanonicalSpans(
  input: ExecuteRoutedTutorInput,
  maxEvidenceSpans: number,
): { readonly spans: readonly CanonicalEvidenceSpan[]; readonly complete: boolean } {
  if (input.packInput) {
    const packed = packEvidence(input.packInput.candidates, {
      allowedScope: input.packInput.allowedScope,
      maxSpans: maxEvidenceSpans,
      maxChars: input.packInput.maxChars ?? DEFAULT_MAX_PACK_CHARS,
    });
    const dedupedById: CanonicalEvidenceSpan[] = [];
    const seenIds = new Set<string>();
    for (const span of packed.packed) {
      if (seenIds.has(span.id)) continue;
      seenIds.add(span.id);
      dedupedById.push(span);
    }
    return { spans: dedupedById, complete: packed.complete };
  }
  const raw = input.canonicalSpans ?? [];
  const verified: CanonicalEvidenceSpan[] = [];
  const seenIds = new Set<string>();
  for (const span of raw) {
    if (verified.length >= maxEvidenceSpans) break;
    validateSpan(span);
    if (seenIds.has(span.id)) continue;
    seenIds.add(span.id);
    verified.push(span);
  }
  return { spans: verified, complete: true };
}

function finalizeAcademicVerification(args: {
  readonly dispatchResult: Extract<
    DispatchTutorResult,
    { readonly status: 'completed' | 'partial' | 'no_evidence' | 'insufficient_evidence' }
  >;
  readonly endpoint: EndpointApprovalRecord;
  readonly route: MvpRouteName;
  readonly usedBackup: boolean;
  readonly canonicalSpans: readonly CanonicalEvidenceSpan[];
  readonly attempts: readonly AttemptTelemetry[];
  readonly courseFirst: boolean;
  readonly question: string;
}): RoutedTutorResult {
  let verification: AcademicVerificationReport;
  try {
    verification = verifyAcademicAnswer(args.dispatchResult.projection, args.canonicalSpans, {
      courseFirst: args.courseFirst,
      question: args.question,
    });
  } catch {
    return {
      mode: 'fallback_excerpts_only',
      reason: 'academic_verification_error',
      route: args.route,
      usedBackup: args.usedBackup,
      fallbackSpans: args.canonicalSpans,
      attempts: args.attempts,
    };
  }

  if (!verification.passed || verification.status === 'validation_failed') {
    return {
      mode: 'fallback_excerpts_only',
      reason: `academic_verification_failed:${verification.failureCode ?? 'unknown'}`,
      route: args.route,
      usedBackup: args.usedBackup,
      fallbackSpans: args.canonicalSpans,
      verification,
      attempts: args.attempts,
    };
  }

  const verifiedProjection: ValidatedTutorProjection = {
    status: verification.status,
    blocks: verification.verifiedBlocks,
    rejectedBlockCount: verification.rejectedBlockCount,
    ...(args.dispatchResult.projection.reason ? { reason: args.dispatchResult.projection.reason } : {}),
  };

  return {
    mode: 'generated',
    status: verification.status,
    route: args.route,
    usedBackup: args.usedBackup,
    endpointId: args.endpoint.endpointId,
    provider: args.endpoint.provider,
    modelRevision: args.endpoint.modelRevision,
    generationId: args.dispatchResult.generationId,
    projection: verifiedProjection,
    verification,
    canonicalSpans: args.canonicalSpans,
    attempts: args.attempts,
  };
}

function formatDispatchFailureReason(
  result: DispatchTutorResult,
  rolePrefix: 'primary' | 'backup',
): string {
  switch (result.status) {
    case 'fallback_excerpts_only':
    case 'denied':
    case 'uncertain_quarantined':
      return rolePrefix === 'backup' ? `backup_${result.reason}` : result.reason;
    case 'rate_limited':
      return `${rolePrefix}_rate_limited`;
    case 'provider_failed':
      return `${rolePrefix}_http_${result.httpStatus}`;
    default:
      return `${rolePrefix}_dispatch_failed`;
  }
}

/**
 * End-to-end V3.1.1 model routing, grounded generation, and single-backup failover orchestrator.
 *
 * Guarantees:
 * - Zero remote calls when kill-switches are active, config is unpublished/local-only, or OpenRouter is unconfigured.
 * - Strict route-envelope enforcement (`direct` allows 0 remote attempts; deferred routes fail closed).
 * - Strict single-backup failover ONLY on unbilled primary `404`/`502`/`503` without `Retry-After` when
 *   `evaluateBackupEligibility` passes (matching region/retention/modality/capability + sufficient budget)
 *   and with a fresh ledger reservation (`:backup` idempotency key).
 * - Never retries on `429`, `Retry-After`, timeout, `uncertain_quarantined`, ledger denial, or billed HTTP 200
 *   invalid/forged-citation outputs; always degrades cleanly to verified canonical `fallback_excerpts_only`.
 */
export async function executeRoutedTutorTurn(
  input: ExecuteRoutedTutorInput,
): Promise<RoutedTutorResult> {
  const clock = input.now ?? (() => new Date());
  const startMs = clock().getTime();

  // 1. Validate Studio config early (to honor maxEvidenceSpans even on fallback).
  const state = input.routingState;
  let publishedConfig: StudioConfigPayload | null = null;
  if (state?.configJson) {
    try {
      const check = validateStudioConfig(state.configJson);
      if (check.valid) {
        publishedConfig = state.configJson as StudioConfigPayload;
      }
    } catch {
      publishedConfig = null;
    }
  }
  const maxSpans = publishedConfig?.retrieval.maxEvidenceSpans ?? 6;

  // 2. Pack / validate canonical evidence spans (fail closed on corrupted or incomplete required spans).
  let canonicalSpans: readonly CanonicalEvidenceSpan[];
  let requiredEvidenceComplete = true;
  try {
    const resolved = resolveCanonicalSpans(input, maxSpans);
    canonicalSpans = resolved.spans;
    requiredEvidenceComplete = resolved.complete;
  } catch {
    return {
      mode: 'no_evidence',
      reason: 'invalid_canonical_evidence',
      route: input.route,
      usedBackup: false,
      fallbackSpans: [],
      attempts: [],
    };
  }

  if (canonicalSpans.length === 0) {
    return {
      mode: 'no_evidence',
      reason: 'no_canonical_evidence',
      route: input.route,
      usedBackup: false,
      fallbackSpans: [],
      attempts: [],
    };
  }

  if (!requiredEvidenceComplete) {
    return {
      mode: 'fallback_excerpts_only',
      reason: 'required_evidence_incomplete',
      route: input.route,
      usedBackup: false,
      fallbackSpans: canonicalSpans,
      attempts: [],
    };
  }

  // 3. Enforce MVP route boundaries (`direct` has 0 remote attempts; deferred routes fail closed).
  if (input.route === 'direct') {
    return {
      mode: 'fallback_excerpts_only',
      reason: 'direct_route_no_generation',
      route: 'direct',
      usedBackup: false,
      fallbackSpans: canonicalSpans,
      attempts: [],
    };
  }
  if (!MVP_GENERATION_ROUTES.has(input.route)) {
    return {
      mode: 'fallback_excerpts_only',
      reason: 'route_deferred',
      route: input.route,
      usedBackup: false,
      fallbackSpans: canonicalSpans,
      attempts: [],
    };
  }
  const mvpRoute = input.route as MvpRouteName;

  // 4. Emergency kill-switches & active published Studio config gates (pre-compile / pre-dispatch).
  if (!state) {
    return {
      mode: 'fallback_excerpts_only',
      reason: 'routing_state_unavailable',
      route: mvpRoute,
      usedBackup: false,
      fallbackSpans: canonicalSpans,
      attempts: [],
    };
  }
  if (state.emergencyControls.globalAiDisabled) {
    return {
      mode: 'fallback_excerpts_only',
      reason: 'global_ai_disabled',
      route: mvpRoute,
      usedBackup: false,
      fallbackSpans: canonicalSpans,
      attempts: [],
    };
  }
  if (state.emergencyControls.externalInferenceDisabled) {
    return {
      mode: 'fallback_excerpts_only',
      reason: 'external_inference_disabled',
      route: mvpRoute,
      usedBackup: false,
      fallbackSpans: canonicalSpans,
      attempts: [],
    };
  }
  if (!state.configValid || !state.reviewCurrent || !publishedConfig) {
    return {
      mode: 'fallback_excerpts_only',
      reason: 'active_config_not_publish_valid',
      route: mvpRoute,
      usedBackup: false,
      fallbackSpans: canonicalSpans,
      attempts: [],
    };
  }
  if (publishedConfig.routing.routineTutorEndpointId === null) {
    return {
      mode: 'fallback_excerpts_only',
      reason: 'local_retrieval_only',
      route: mvpRoute,
      usedBackup: false,
      fallbackSpans: canonicalSpans,
      attempts: [],
    };
  }
  if (
    !state.budget.policyConfigured ||
    state.budget.accountPaused ||
    state.budget.periodKey !== input.actor.periodKey ||
    state.budget.remainingBudgetMicroUsd <= 0n
  ) {
    return {
      mode: 'fallback_excerpts_only',
      reason: state.budget.accountPaused
        ? 'account_ai_paused'
        : state.budget.periodKey !== input.actor.periodKey
          ? 'budget_period_mismatch'
          : 'budget_unavailable',
      route: mvpRoute,
      usedBackup: false,
      fallbackSpans: canonicalSpans,
      attempts: [],
    };
  }
  if (input.signal?.aborted) {
    return {
      mode: 'fallback_excerpts_only',
      reason: 'aborted',
      route: mvpRoute,
      usedBackup: false,
      fallbackSpans: canonicalSpans,
      attempts: [],
    };
  }
  const primaryIdemKey = makeAttemptIdempotencyKey(input.actor.baseIdempotencyKey, ':primary');
  const backupIdemKey = makeAttemptIdempotencyKey(input.actor.baseIdempotencyKey, ':backup');
  if (!primaryIdemKey || !backupIdemKey) {
    return {
      mode: 'fallback_excerpts_only',
      reason: 'invalid_idempotency_key',
      route: mvpRoute,
      usedBackup: false,
      fallbackSpans: canonicalSpans,
      attempts: [],
    };
  }

  // 5. Verify primary endpoint record & OpenRouter transport credentials.
  const primaryEndpoint = state.primaryEndpoint;
  if (
    !primaryEndpoint ||
    primaryEndpoint.endpointId !== publishedConfig.routing.routineTutorEndpointId
  ) {
    return {
      mode: 'fallback_excerpts_only',
      reason: 'primary_endpoint_missing',
      route: mvpRoute,
      usedBackup: false,
      fallbackSpans: canonicalSpans,
      attempts: [],
    };
  }
  const nowPrimary = clock();
  const primaryApproval = validateEndpointApproval(primaryEndpoint, nowPrimary);
  if (
    !primaryApproval.ok ||
    primaryEndpoint.modality !== 'text' ||
    primaryEndpoint.capabilityClass !== 'routine_tutor' ||
    primaryEndpoint.modelRevision.trim() !== primaryEndpoint.modelRevision ||
    FORBIDDEN_MODEL_SLUG_RE.test(primaryEndpoint.modelRevision)
  ) {
    return {
      mode: 'fallback_excerpts_only',
      reason: !primaryApproval.ok
        ? primaryApproval.reason
        : primaryEndpoint.modality !== 'text' || primaryEndpoint.capabilityClass !== 'routine_tutor'
          ? 'primary_endpoint_wrong_class'
          : 'forbidden_model_revision',
      route: mvpRoute,
      usedBackup: false,
      fallbackSpans: canonicalSpans,
      attempts: [],
    };
  }

  if (!input.openRouterOrigin || !input.openRouterApiKey) {
    return {
      mode: 'fallback_excerpts_only',
      reason: 'openrouter_unconfigured',
      route: mvpRoute,
      usedBackup: false,
      fallbackSpans: canonicalSpans,
      attempts: [],
    };
  }
  if (!VISIBLE_ASCII_KEY_RE.test(input.openRouterApiKey)) {
    return {
      mode: 'fallback_excerpts_only',
      reason: 'invalid_openrouter_api_key',
      route: mvpRoute,
      usedBackup: false,
      fallbackSpans: canonicalSpans,
      attempts: [],
    };
  }
  let validatedOrigin: string;
  try {
    validatedOrigin = validateOpenRouterOrigin(input.openRouterOrigin, {
      allowLoopbackMock: input.allowLoopbackMock,
    });
  } catch {
    return {
      mode: 'fallback_excerpts_only',
      reason: 'invalid_openrouter_origin',
      route: mvpRoute,
      usedBackup: false,
      fallbackSpans: canonicalSpans,
      attempts: [],
    };
  }

  // 6. Compile 5-layer prompt strictly with approved built-in skill & preferences.
  const skillId = publishedConfig.skills.enabledBuiltins[0] ?? 'course_explainer_v1';
  const rawMaxOut = input.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  if (
    typeof rawMaxOut !== 'number' ||
    !Number.isSafeInteger(rawMaxOut) ||
    rawMaxOut < 1 ||
    rawMaxOut > MAX_ALLOWED_OUTPUT_TOKENS
  ) {
    return {
      mode: 'fallback_excerpts_only',
      reason: 'invalid_max_output_tokens',
      route: mvpRoute,
      usedBackup: false,
      fallbackSpans: canonicalSpans,
      attempts: [],
    };
  }
  const maxOutputTokens = rawMaxOut;

  let compiledPrompt;
  let resolvedPrefs: TutorPreferences;
  try {
    resolvedPrefs = resolveTutorPreferences(
      input.preferences ?? DEFAULT_PREFERENCES,
      input.turnOverrides,
    );
    compiledPrompt = compileTutorPrompt({
      question: input.question,
      skillId,
      preferences: resolvedPrefs,
      evidence: canonicalSpans,
      accountContextJson: input.accountContextJson ?? null,
      maxTotalChars: input.maxPromptChars ?? DEFAULT_MAX_PROMPT_CHARS,
    });
  } catch {
    return {
      mode: 'fallback_excerpts_only',
      reason: 'prompt_compilation_failed',
      route: mvpRoute,
      usedBackup: false,
      fallbackSpans: canonicalSpans,
      attempts: [],
    };
  }

  const estInputTokens = estimatePromptTokens(compiledPrompt.totalChars);
  const plansPerRound = input.plansPerRound ?? [1];
  const newSubquestions = input.newSubquestions ?? 0;
  const rawElapsedBefore = input.elapsedSecondsBeforeGeneration ?? 0;
  if (
    typeof rawElapsedBefore !== 'number' ||
    !Number.isFinite(rawElapsedBefore) ||
    rawElapsedBefore < 0 ||
    !Array.isArray(plansPerRound) ||
    !plansPerRound.every(n => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) ||
    typeof newSubquestions !== 'number' ||
    !Number.isSafeInteger(newSubquestions) ||
    newSubquestions < 0
  ) {
    return {
      mode: 'fallback_excerpts_only',
      reason: 'invalid_route_usage_metrics',
      route: mvpRoute,
      usedBackup: false,
      fallbackSpans: canonicalSpans,
      attempts: [],
    };
  }
  const elapsedBefore = rawElapsedBefore;

  // Check primary route envelope & budget before dispatching.
  let primaryReserveMicroUsd: bigint;
  let primaryEnvCheck: { readonly ok: true } | { readonly ok: false; readonly reason: string };
  try {
    primaryReserveMicroUsd = computeReserveMicroUsd(estInputTokens, maxOutputTokens, primaryEndpoint);
    primaryEnvCheck = validateRouteEnvelope(mvpRoute, {
      elapsedSeconds: elapsedBefore,
      plansPerRound,
      newSubquestions,
      remoteAttempts: 1,
      reservedMicroUsd: primaryReserveMicroUsd,
    });
  } catch {
    return {
      mode: 'fallback_excerpts_only',
      reason: 'route_policy_error',
      route: mvpRoute,
      usedBackup: false,
      fallbackSpans: canonicalSpans,
      attempts: [],
    };
  }
  if (!primaryEnvCheck.ok) {
    return {
      mode: 'fallback_excerpts_only',
      reason: primaryEnvCheck.reason,
      route: mvpRoute,
      usedBackup: false,
      fallbackSpans: canonicalSpans,
      attempts: [],
    };
  }
  if (primaryReserveMicroUsd > state.budget.remainingBudgetMicroUsd) {
    return {
      mode: 'fallback_excerpts_only',
      reason: 'remaining_budget_insufficient',
      route: mvpRoute,
      usedBackup: false,
      fallbackSpans: canonicalSpans,
      attempts: [],
    };
  }

  // 7. Dispatch PRIMARY attempt via OpenRouter gateway (fail-closed on any gateway validation error).
  const attempts: AttemptTelemetry[] = [];
  let primaryResult: DispatchTutorResult;
  try {
    primaryResult = await dispatchTutorViaOpenRouter({
      origin: validatedOrigin,
      allowLoopbackMock: input.allowLoopbackMock,
      apiKey: input.openRouterApiKey,
      endpoint: primaryEndpoint,
      compiledPrompt,
      canonicalSpans,
      ledger: input.ledger,
      actor: {
        userId: input.actor.userId,
        runId: input.actor.runId,
        jobId: input.actor.jobId ?? null,
        periodKey: input.actor.periodKey,
        idempotencyKey: primaryIdemKey,
      },
      route: mvpRoute,
      maxOutputTokens,
      estInputTokens,
      temperature: input.temperature,
      timeoutMs: input.timeoutMs,
      elapsedSeconds: elapsedBefore,
      maxResponseBytes: input.maxResponseBytes,
      signal: input.signal,
      now: nowPrimary,
    });
  } catch {
    return {
      mode: 'fallback_excerpts_only',
      reason: 'primary_gateway_validation_failed',
      route: mvpRoute,
      usedBackup: false,
      fallbackSpans: canonicalSpans,
      attempts,
    };
  }
  attempts.push(toTelemetry('primary', primaryEndpoint, primaryResult));

  if (
    primaryResult.status === 'completed' ||
    primaryResult.status === 'partial' ||
    primaryResult.status === 'no_evidence' ||
    primaryResult.status === 'insufficient_evidence'
  ) {
    return finalizeAcademicVerification({
      dispatchResult: primaryResult,
      endpoint: primaryEndpoint,
      route: mvpRoute,
      usedBackup: false,
      canonicalSpans,
      attempts,
      courseFirst: resolvedPrefs.courseFirst,
      question: input.question,
    });
  }

  // Only unbilled primary `provider_failed` with `backupEligible: true` (404/502/503 without Retry-After)
  // may proceed to the single designated backup model.
  if (primaryResult.status !== 'provider_failed' || !primaryResult.backupEligible) {
    return {
      mode: 'fallback_excerpts_only',
      reason: formatDispatchFailureReason(primaryResult, 'primary'),
      route: mvpRoute,
      usedBackup: false,
      fallbackSpans: canonicalSpans,
      attempts,
    };
  }

  // 8. Evaluate single designated BACKUP failover strictly against V3.1.1 policy & remaining envelope.
  const backupEndpoint =
    publishedConfig.routing.routineTutorBackupEndpointId &&
    state.backupEndpoint?.endpointId === publishedConfig.routing.routineTutorBackupEndpointId
      ? state.backupEndpoint
      : null;

  const nowBackup = clock();
  if (input.signal?.aborted) {
    return {
      mode: 'fallback_excerpts_only',
      reason: 'aborted',
      route: mvpRoute,
      usedBackup: false,
      fallbackSpans: canonicalSpans,
      attempts,
    };
  }
  if (!backupEndpoint) {
    return {
      mode: 'fallback_excerpts_only',
      reason: 'backup_endpoint_missing',
      route: mvpRoute,
      usedBackup: false,
      fallbackSpans: canonicalSpans,
      attempts,
    };
  }
  if (
    backupEndpoint.modelRevision.trim() !== backupEndpoint.modelRevision ||
    FORBIDDEN_MODEL_SLUG_RE.test(backupEndpoint.modelRevision)
  ) {
    return {
      mode: 'fallback_excerpts_only',
      reason: 'backup_forbidden_model_revision',
      route: mvpRoute,
      usedBackup: false,
      fallbackSpans: canonicalSpans,
      attempts,
    };
  }

  let backupReserveMicroUsd: bigint;
  let backupDecision: { readonly allowed: true } | { readonly allowed: false; readonly reason: string };
  let backupEnvCheck: { readonly ok: true } | { readonly ok: false; readonly reason: string };
  let backupElapsedSec = elapsedBefore;
  try {
    backupReserveMicroUsd = computeReserveMicroUsd(estInputTokens, maxOutputTokens, backupEndpoint);
    backupDecision = evaluateBackupEligibility(
      {
        kind: 'http_error',
        httpStatus: primaryResult.httpStatus,
        retryAfterSec: null,
        priorBackupsUsed: 0,
      },
      primaryEndpoint,
      backupEndpoint,
      {
        requiredReserveMicroUsd: backupReserveMicroUsd,
        remainingBudgetMicroUsd: state.budget.remainingBudgetMicroUsd,
        now: nowBackup,
      },
    );
    backupElapsedSec = elapsedBefore + Math.max(0, (nowBackup.getTime() - startMs) / 1000);
    backupEnvCheck = validateRouteEnvelope(mvpRoute, {
      elapsedSeconds: backupElapsedSec,
      plansPerRound,
      newSubquestions,
      remoteAttempts: 2,
      reservedMicroUsd: backupReserveMicroUsd,
    });
  } catch {
    return {
      mode: 'fallback_excerpts_only',
      reason: 'backup_policy_error',
      route: mvpRoute,
      usedBackup: false,
      fallbackSpans: canonicalSpans,
      attempts,
    };
  }
  if (!backupDecision.allowed) {
    return {
      mode: 'fallback_excerpts_only',
      reason: backupDecision.reason,
      route: mvpRoute,
      usedBackup: false,
      fallbackSpans: canonicalSpans,
      attempts,
    };
  }
  if (!backupEnvCheck.ok) {
    return {
      mode: 'fallback_excerpts_only',
      reason: backupEnvCheck.reason,
      route: mvpRoute,
      usedBackup: false,
      fallbackSpans: canonicalSpans,
      attempts,
    };
  }

  const routeHardMs = MVP_ROUTE_ENVELOPES[mvpRoute].hardSeconds * 1000;
  const remainingBackupBudgetMs = Math.floor(routeHardMs - backupElapsedSec * 1000);
  if (remainingBackupBudgetMs < 1_500) {
    return {
      mode: 'fallback_excerpts_only',
      reason: 'backup_route_deadline_exceeded',
      route: mvpRoute,
      usedBackup: false,
      fallbackSpans: canonicalSpans,
      attempts,
    };
  }
  const safeBackupBudgetMs = Math.max(1_000, remainingBackupBudgetMs - 500);
  const backupTimeoutMs =
    typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
      ? Math.min(input.timeoutMs, safeBackupBudgetMs)
      : safeBackupBudgetMs;

  // 9. Dispatch BACKUP attempt (fresh reserve -> claim -> fetch -> settle -> validate, hard max 1 backup).
  let backupResult: DispatchTutorResult;
  try {
    backupResult = await dispatchTutorViaOpenRouter({
      origin: validatedOrigin,
      allowLoopbackMock: input.allowLoopbackMock,
      apiKey: input.openRouterApiKey,
      endpoint: backupEndpoint,
      compiledPrompt,
      canonicalSpans,
      ledger: input.ledger,
      actor: {
        userId: input.actor.userId,
        runId: input.actor.runId,
        jobId: input.actor.jobId ?? null,
        periodKey: input.actor.periodKey,
        idempotencyKey: backupIdemKey,
      },
      route: mvpRoute,
      maxOutputTokens,
      estInputTokens,
      temperature: input.temperature,
      timeoutMs: backupTimeoutMs,
      elapsedSeconds: backupElapsedSec,
      maxResponseBytes: input.maxResponseBytes,
      signal: input.signal,
      now: nowBackup,
    });
  } catch {
    return {
      mode: 'fallback_excerpts_only',
      reason: 'backup_gateway_validation_failed',
      route: mvpRoute,
      usedBackup: false,
      fallbackSpans: canonicalSpans,
      attempts,
    };
  }
  attempts.push(toTelemetry('backup', backupEndpoint, backupResult));

  if (
    backupResult.status === 'completed' ||
    backupResult.status === 'partial' ||
    backupResult.status === 'no_evidence' ||
    backupResult.status === 'insufficient_evidence'
  ) {
    return finalizeAcademicVerification({
      dispatchResult: backupResult,
      endpoint: backupEndpoint,
      route: mvpRoute,
      usedBackup: true,
      canonicalSpans,
      attempts,
      courseFirst: resolvedPrefs.courseFirst,
      question: input.question,
    });
  }

  return {
    mode: 'fallback_excerpts_only',
    reason: formatDispatchFailureReason(backupResult, 'backup'),
    route: mvpRoute,
    usedBackup: true,
    fallbackSpans: canonicalSpans,
    attempts,
  };
}
