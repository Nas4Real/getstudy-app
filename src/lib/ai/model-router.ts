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
  type MultimodalImageAttachment,
} from './openrouter-gateway.ts';
import {
  evaluateJointContextPreflight,
  revalidatePostDraftCriticBudget,
  type JointContextPreflightInput,
} from './context-budget.ts';
import {
  runIndependentCriticVerification,
  validateCriticIndependence,
  type CoverageCriticAdapter,
  type EndpointIndependenceProfile,
  type RunCriticVerificationResult,
} from './critic-verifier.ts';
import {
  createAnswerRevision,
  evaluatePublicationGate,
  type AnswerRevision,
  type CheckReceipt,
  type DeliveryFenceState,
  type ProblemSnapshot,
  type PublicationGateResult,
  type VisibleAnswerBlock,
} from './publication-gate.ts';
import type { WorkflowEnvelopePort } from './runtime-ledger.ts';
import {
  packEvidence,
  validateSpan,
  type AllowedEvidenceScope,
  type CanonicalEvidenceSpan,
} from './packing.ts';
import { validateStudioConfig, type StudioConfigPayload } from './studio.ts';
import {
  PROFILE_DEFINITIONS,
  compileEffectivePolicy,
  validateDeciderPolicies,
  type AiProfileId,
  type DeciderId,
  type DeciderPolicy,
  type PolicyFeatureGraph,
} from './policy-compiler.ts';
import {
  V83_PREPROMPT_REGISTRY,
  computeStudioConfigDigest,
  type OperationLimits,
  type StudioOperationRuntimeBinding,
  type StudioV83ConfigDraft,
  type V83OperationId,
} from './prompt-registry.ts';
import {
  evaluateModelVerificationGate,
  validateCriticEndpointPairing,
  type V83CandidateModelTemplate,
} from './studio-models.ts';
import { assertEmbeddingSpaceCompatible } from './hybrid-retrieval.ts';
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

// ============================================================================
// Sprint 3 (T3.4 / F03, F04, F32, F57): Whole-Workflow Atomic Envelope,
// Joint Context Preflight, Independent V2 Critic & Bounded Repair+Recheck.
// ============================================================================

export interface CheckedWorkflowSolverResponse {
  readonly status: 'completed' | 'failed_unbilled' | 'uncertain';
  readonly receiptId: string | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly blocks?: readonly VisibleAnswerBlock[];
  readonly httpStatus?: number | null;
  readonly retryAfterSec?: number | null;
  readonly reportedMicroUsd?: bigint | null;
  readonly servedModelRevision?: string | null;
  readonly cachedInputTokens?: number | null;
  readonly reasoningOutputTokens?: number | null;
  readonly error?: string;
}

export interface CheckedWorkflowSolverAdapter {
  solve(args: {
    readonly attemptId: string;
    readonly mode: 'initial' | 'repair';
    readonly question: string;
    readonly priorErrors?: readonly string[];
    readonly images?: readonly MultimodalImageAttachment[];
  }): Promise<CheckedWorkflowSolverResponse>;
}

export interface ExecuteCheckedWorkflowInput {
  readonly actor: {
    readonly userId: string;
    readonly runId: string | null;
    readonly periodKey: string;
    readonly idempotencyKey: string;
    readonly quotaGroup?: 'student_pool' | 'shared_pool';
  };
  readonly question: string;
  readonly authorizedEvidenceTexts: readonly string[];
  readonly criticSystemInstructions: string;
  readonly snapshot: ProblemSnapshot;
  readonly deliveryFence: DeliveryFenceState;
  readonly solverProfile: EndpointIndependenceProfile;
  readonly criticProfile: EndpointIndependenceProfile;
  readonly originalCrops?: readonly MultimodalImageAttachment[];
  readonly sharedOcrOnly?: boolean;
  readonly solverCapability?: string;
  readonly criticCapability?: string;
  readonly estSolverInputTokens: number;
  readonly estSolverOutputTokens: number;
  readonly estCriticInputTokens: number;
  readonly estCriticOutputTokens: number;
  readonly jointContextPreflight: JointContextPreflightInput;
  readonly maxRepairs?: 0 | 1;
  readonly envelopePort: WorkflowEnvelopePort;
  readonly solverAdapter: CheckedWorkflowSolverAdapter;
  readonly criticAdapter: CoverageCriticAdapter;
}

export interface ExecuteCheckedWorkflowResult {
  readonly status: 'published_checked' | 'draft_scoped_only' | 'blocked' | 'degraded_unverified';
  readonly reason: string;
  readonly solverDispatched: boolean;
  readonly criticDispatched: boolean;
  readonly repairAttempted: boolean;
  readonly repairRechecked: boolean;
  readonly quarantinedUncertain: boolean;
  readonly envelopeId: string | null;
  readonly repairEnvelopeId: string | null;
  readonly answerRevision: AnswerRevision | null;
  readonly criticResult: RunCriticVerificationResult | null;
  readonly gate: PublicationGateResult | null;
}

function wfSha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Orchestrates a complete V8.3 checked scientific turn:
 *   1. Independence preflight (endpoint + modelFamily + ZDR host + upright crop).
 *   2. Joint solver + critic context fit preflight BEFORE any reserve or solver egress.
 *   3. Atomic whole-workflow envelope reservation (solver + mandatory V2 critic).
 *   4. Solver leaf conversion -> claim -> dispatch -> settle (uncertain quarantines w/ 0 retry).
 *   5. Exact post-draft serialized critic context revalidation (no silent truncation).
 *   6. Independent V2 critic leaf conversion -> claim -> verify -> settle.
 *   7. Optional bounded repair (`maxRepairs <= 1`, default 0): reserves atomic repair+recheck
 *      envelope FIRST, invalidates prior AnswerRevision completely, rechecks whole repaired draft.
 *   8. Authoritative Publication Gate evaluation + release of any remaining unclaimed parent hold.
 */
export async function executeCheckedWorkflow(
  input: ExecuteCheckedWorkflowInput,
): Promise<ExecuteCheckedWorkflowResult> {
  const maxRepairs = input.maxRepairs === 1 ? 1 : 0;
  const quotaGroup = input.actor.quotaGroup ?? 'student_pool';
  const solverCap = input.solverCapability ?? 'vision_tutor';
  const criticCap = input.criticCapability ?? 'decision';

  const makeDegraded = (
    reason: string,
    extra: Partial<ExecuteCheckedWorkflowResult> = {},
  ): ExecuteCheckedWorkflowResult => ({
    status: 'degraded_unverified',
    reason,
    solverDispatched: false,
    criticDispatched: false,
    repairAttempted: false,
    repairRechecked: false,
    quarantinedUncertain: false,
    envelopeId: null,
    repairEnvelopeId: null,
    answerRevision: null,
    criticResult: null,
    gate: null,
    ...extra,
  });

  // 1. Failure-domain & crop independence preflight BEFORE any ledger reservation or network call.
  const independence = validateCriticIndependence({
    solver: input.solverProfile,
    critic: input.criticProfile,
    snapshot: input.snapshot,
    originalCrops: input.originalCrops,
    sharedOcrOnly: input.sharedOcrOnly,
    role: 'V2',
  });
  if (!independence.ok) {
    return makeDegraded(independence.reasonCode);
  }

  // 2. Joint solver + critic context feasibility preflight BEFORE reserving or dispatching solver.
  const preflight = evaluateJointContextPreflight(input.jointContextPreflight);
  if (!preflight.ok) {
    return makeDegraded(preflight.code);
  }

  // 3. Atomic whole-workflow envelope reservation covering BOTH solver AND mandatory V2 critic.
  const payloadHash = wfSha256(
    JSON.stringify({
      q: input.question,
      snap: input.snapshot.questionDigest,
      solver: input.solverProfile.endpointId,
      critic: input.criticProfile.endpointId,
    }),
  );
  const envReserve = await input.envelopePort.reserveEnvelope({
    userId: input.actor.userId,
    runId: input.actor.runId,
    workflowKind: input.originalCrops?.length ? 'solve_vision_with_v2' : 'solve_with_v2',
    quotaGroup,
    periodKey: input.actor.periodKey,
    payloadSha256: payloadHash,
    idempotencyKey: `${input.actor.idempotencyKey}:wf`,
    stages: [
      {
        stageName: 'solver',
        endpointId: input.solverProfile.endpointId,
        capability: solverCap,
        estInputTokens: input.estSolverInputTokens,
        estOutputTokens: input.estSolverOutputTokens,
      },
      {
        stageName: 'critic_v2',
        endpointId: input.criticProfile.endpointId,
        capability: criticCap,
        estInputTokens: input.estCriticInputTokens,
        estOutputTokens: input.estCriticOutputTokens,
      },
    ],
  });
  if ('error' in envReserve) {
    return makeDegraded(`workflow_envelope_denied:${envReserve.error}`);
  }
  const envelopeId = envReserve.envelopeId;

  // 4. Stage 0: Convert parent hold -> Solver leaf -> Claim -> Solve -> Settle.
  const solverLeaf = await input.envelopePort.convertToLeaf({
    envelopeId,
    userId: input.actor.userId,
    stageIndex: 0,
    stageName: 'solver',
    endpointId: input.solverProfile.endpointId,
    capability: solverCap,
    payloadSha256: wfSha256(`${payloadHash}:solver`),
    idempotencyKey: `${input.actor.idempotencyKey}:stage0`,
    estInputTokens: input.estSolverInputTokens,
    estOutputTokens: input.estSolverOutputTokens,
  });
  if ('error' in solverLeaf) {
    await input.envelopePort.releaseUnused(envelopeId, input.actor.userId);
    return makeDegraded(`solver_leaf_denied:${solverLeaf.error}`, { envelopeId });
  }

  const solverClaim = await input.envelopePort.claimLeafDispatch(
    envelopeId,
    solverLeaf.attemptId,
    input.actor.userId,
  );
  if ('error' in solverClaim) {
    await input.envelopePort.releaseUnused(envelopeId, input.actor.userId);
    return makeDegraded(`solver_claim_denied:${solverClaim.error}`, { envelopeId });
  }

  let solverResp: CheckedWorkflowSolverResponse;
  try {
    solverResp = await input.solverAdapter.solve({
      attemptId: solverLeaf.attemptId,
      mode: 'initial',
      question: input.question,
      images: input.originalCrops,
    });
  } catch {
    await input.envelopePort.settleLeaf({
      envelopeId,
      attemptId: solverLeaf.attemptId,
      receiptId: null,
      inputTokens: 0,
      outputTokens: 0,
      outcome: 'uncertain',
      httpStatus: 500,
      retryAfterSec: null,
    });
    await input.envelopePort.releaseUnused(envelopeId, input.actor.userId);
    return makeDegraded('solver_adapter_exception', {
      solverDispatched: true,
      quarantinedUncertain: true,
      envelopeId,
    });
  }

  const solverSettle = await input.envelopePort.settleLeaf({
    envelopeId,
    attemptId: solverLeaf.attemptId,
    receiptId: solverResp.receiptId,
    inputTokens: solverResp.inputTokens,
    outputTokens: solverResp.outputTokens,
    outcome: solverResp.status === 'completed' ? 'settled' : solverResp.status,
    httpStatus:
      solverResp.httpStatus ??
      (solverResp.status === 'completed' ? 200 : solverResp.status === 'failed_unbilled' ? 502 : 504),
    retryAfterSec: solverResp.retryAfterSec ?? null,
    reportedMicroUsd: solverResp.reportedMicroUsd ?? null,
    servedModelRevision: solverResp.servedModelRevision ?? null,
    cachedInputTokens: solverResp.cachedInputTokens ?? null,
    reasoningOutputTokens: solverResp.reasoningOutputTokens ?? null,
  });

  if (solverResp.status === 'uncertain') {
    // Transport uncertainty: release ONLY unclaimed critic hold (uncertain solver hold retained!), 0 retry!
    await input.envelopePort.releaseUnused(envelopeId, input.actor.userId);
    return makeDegraded('solver_transport_uncertain_quarantined', {
      solverDispatched: true,
      quarantinedUncertain: true,
      envelopeId,
    });
  }

  if ('error' in solverSettle || solverSettle.envelopeHaltedOverReserve) {
    await input.envelopePort.releaseUnused(envelopeId, input.actor.userId);
    return makeDegraded(
      'error' in solverSettle ? `solver_settle_failed:${solverSettle.error}` : 'envelope_halted_over_reserve',
      { solverDispatched: true, envelopeId },
    );
  }

  if (solverResp.status !== 'completed' || !solverResp.blocks || solverResp.blocks.length === 0) {
    await input.envelopePort.releaseUnused(envelopeId, input.actor.userId);
    return makeDegraded(solverResp.error ?? 'solver_failed_unbilled', {
      solverDispatched: true,
      envelopeId,
    });
  }

  const initialRevision = createAnswerRevision({
    revisionId: `${input.actor.idempotencyKey}:rev1`,
    solverEndpointId: input.solverProfile.endpointId,
    solverModelFamily: input.solverProfile.modelFamily,
    blocks: solverResp.blocks,
  });

  // 5. Exact post-draft serialized critic context revalidation (NO silent truncation!).
  const serializedVisibleDraft = initialRevision.blocks.map((b) => b.content).join('\n\n');
  const postDraftFit = revalidatePostDraftCriticBudget({
    criticSystemInstructions: input.criticSystemInstructions,
    originalQuestion: input.question,
    mandatoryEvidenceTexts: input.authorizedEvidenceTexts,
    visibleDraftText: serializedVisibleDraft,
    visualMediaUnits: input.jointContextPreflight.visualMediaUnits,
    criticOutputHeadroomUnits: input.jointContextPreflight.criticOutputHeadroomUnits,
    criticCapUnits: input.jointContextPreflight.criticCapUnits,
    maxVisualMediaUnits: input.jointContextPreflight.maxVisualMediaUnits,
  });
  if (!postDraftFit.ok) {
    await input.envelopePort.releaseUnused(envelopeId, input.actor.userId);
    return makeDegraded(postDraftFit.code, {
      solverDispatched: true,
      envelopeId,
      answerRevision: initialRevision,
    });
  }

  // Ledger-bound single-leaf critic runner: 1 claimed leaf = at most 1 remote call.
  // Any 1-shot reasoning-starvation retry MUST first settle leaf 1 honestly, then reserve/convert/claim a brand-new retry leaf.
  const runLedgerBoundCritic = async (args: {
    readonly targetEnvelopeId: string;
    readonly stageIndex: number;
    readonly stageName: string;
    readonly stageIdemKey: string;
    readonly revision: AnswerRevision;
  }): Promise<
    | { readonly ok: true; readonly result: RunCriticVerificationResult }
    | {
        readonly ok: false;
        readonly dispatched: boolean;
        readonly quarantinedUncertain: boolean;
        readonly reason: string;
      }
  > => {
    const leaf = await input.envelopePort.convertToLeaf({
      envelopeId: args.targetEnvelopeId,
      userId: input.actor.userId,
      stageIndex: args.stageIndex,
      stageName: args.stageName,
      endpointId: input.criticProfile.endpointId,
      capability: criticCap,
      payloadSha256: wfSha256(`${payloadHash}:${args.stageName}:${args.revision.answerDigest}`),
      idempotencyKey: args.stageIdemKey,
      estInputTokens: input.estCriticInputTokens,
      estOutputTokens: input.estCriticOutputTokens,
    });
    if ('error' in leaf) {
      await input.envelopePort.releaseUnused(args.targetEnvelopeId, input.actor.userId);
      return { ok: false, dispatched: false, quarantinedUncertain: false, reason: `critic_leaf_denied:${leaf.error}` };
    }

    const claim = await input.envelopePort.claimLeafDispatch(
      args.targetEnvelopeId,
      leaf.attemptId,
      input.actor.userId,
    );
    if ('error' in claim) {
      await input.envelopePort.releaseUnused(args.targetEnvelopeId, input.actor.userId);
      return { ok: false, dispatched: false, quarantinedUncertain: false, reason: `critic_claim_denied:${claim.error}` };
    }

    let cResult: RunCriticVerificationResult;
    try {
      cResult = await runIndependentCriticVerification({
        snapshot: input.snapshot,
        answerRevision: args.revision,
        solverProfile: input.solverProfile,
        criticProfile: input.criticProfile,
        question: input.question,
        authorizedEvidenceText: input.authorizedEvidenceTexts.join('\n\n'),
        originalCrops: input.originalCrops,
        sharedOcrOnly: input.sharedOcrOnly,
        role: 'V2',
        adapter: input.criticAdapter,
        allowStarvationRetry: false,
        reasoningMode: 'bounded_max_tokens',
      });
    } catch {
      await input.envelopePort.settleLeaf({
        envelopeId: args.targetEnvelopeId,
        attemptId: leaf.attemptId,
        receiptId: null,
        inputTokens: 0,
        outputTokens: 0,
        outcome: 'uncertain',
        httpStatus: 500,
        retryAfterSec: null,
      });
      await input.envelopePort.releaseUnused(args.targetEnvelopeId, input.actor.userId);
      return { ok: false, dispatched: true, quarantinedUncertain: true, reason: 'critic_adapter_exception' };
    }

    const tel = cResult.telemetry;
    const settleRes = await input.envelopePort.settleLeaf({
      envelopeId: args.targetEnvelopeId,
      attemptId: leaf.attemptId,
      receiptId: tel?.receiptId ?? null,
      inputTokens: tel?.inputTokens ?? 0,
      outputTokens: tel?.outputTokens ?? 0,
      outcome: tel?.ledgerOutcome ?? 'uncertain',
      httpStatus: tel?.httpStatus ?? 504,
      retryAfterSec: tel?.retryAfterSec ?? null,
      reportedMicroUsd: tel?.reportedMicroUsd ?? null,
      servedModelRevision: tel?.servedModelRevision ?? null,
      cachedInputTokens: tel?.cachedInputTokens ?? null,
      reasoningOutputTokens: tel?.reasoningOutputTokens ?? null,
    });
    await input.envelopePort.releaseUnused(args.targetEnvelopeId, input.actor.userId);

    if (!tel || tel.ledgerOutcome === 'uncertain') {
      return {
        ok: false,
        dispatched: true,
        quarantinedUncertain: true,
        reason: 'critic_transport_uncertain_quarantined',
      };
    }
    if ('error' in settleRes) {
      return {
        ok: false,
        dispatched: true,
        quarantinedUncertain: false,
        reason: `critic_settle_failed:${settleRes.error}`,
      };
    }
    if (settleRes.envelopeHaltedOverReserve) {
      return {
        ok: false,
        dispatched: true,
        quarantinedUncertain: false,
        reason: 'envelope_halted_over_reserve',
      };
    }

    // Explicit ledger-reserved 1-shot starvation recovery (NEVER issues a 2nd unreserved call on leaf 1!).
    if (cResult.reasoningStarved) {
      const retryEnv = await input.envelopePort.reserveEnvelope({
        userId: input.actor.userId,
        runId: input.actor.runId,
        workflowKind: 'critic_starvation_retry',
        quotaGroup,
        periodKey: input.actor.periodKey,
        payloadSha256: wfSha256(`${payloadHash}:${args.stageName}:starve_retry:${args.revision.answerDigest}`),
        idempotencyKey: `${args.stageIdemKey}:starve_wf`,
        stages: [
          {
            stageName: `${args.stageName}_starvation_retry`,
            endpointId: input.criticProfile.endpointId,
            capability: criticCap,
            estInputTokens: input.estCriticInputTokens,
            estOutputTokens: Math.min(input.estCriticOutputTokens, 3500),
          },
        ],
      });
      if ('error' in retryEnv) {
        return { ok: true, result: cResult };
      }

      const retryLeaf = await input.envelopePort.convertToLeaf({
        envelopeId: retryEnv.envelopeId,
        userId: input.actor.userId,
        stageIndex: 0,
        stageName: `${args.stageName}_starvation_retry`,
        endpointId: input.criticProfile.endpointId,
        capability: criticCap,
        payloadSha256: wfSha256(`${payloadHash}:${args.stageName}:starve_leaf:${args.revision.answerDigest}`),
        idempotencyKey: `${args.stageIdemKey}:starve_leaf`,
        estInputTokens: input.estCriticInputTokens,
        estOutputTokens: Math.min(input.estCriticOutputTokens, 3500),
      });
      if ('error' in retryLeaf) {
        await input.envelopePort.releaseUnused(retryEnv.envelopeId, input.actor.userId);
        return { ok: true, result: cResult };
      }

      const retryClaim = await input.envelopePort.claimLeafDispatch(
        retryEnv.envelopeId,
        retryLeaf.attemptId,
        input.actor.userId,
      );
      if ('error' in retryClaim) {
        await input.envelopePort.releaseUnused(retryEnv.envelopeId, input.actor.userId);
        return { ok: true, result: cResult };
      }

      let retryRes: RunCriticVerificationResult;
      try {
        retryRes = await runIndependentCriticVerification({
          snapshot: input.snapshot,
          answerRevision: args.revision,
          solverProfile: input.solverProfile,
          criticProfile: input.criticProfile,
          question: input.question,
          authorizedEvidenceText: input.authorizedEvidenceTexts.join('\n\n'),
          originalCrops: input.originalCrops,
          sharedOcrOnly: input.sharedOcrOnly,
          role: 'V2',
          adapter: input.criticAdapter,
          allowStarvationRetry: false,
          reasoningMode: 'low_effort_retry',
        });
      } catch {
        await input.envelopePort.settleLeaf({
          envelopeId: retryEnv.envelopeId,
          attemptId: retryLeaf.attemptId,
          receiptId: null,
          inputTokens: 0,
          outputTokens: 0,
          outcome: 'uncertain',
          httpStatus: 500,
          retryAfterSec: null,
        });
        await input.envelopePort.releaseUnused(retryEnv.envelopeId, input.actor.userId);
        return { ok: false, dispatched: true, quarantinedUncertain: true, reason: 'critic_retry_adapter_exception' };
      }

      const rTel = retryRes.telemetry;
      const retrySettle = await input.envelopePort.settleLeaf({
        envelopeId: retryEnv.envelopeId,
        attemptId: retryLeaf.attemptId,
        receiptId: rTel?.receiptId ?? null,
        inputTokens: rTel?.inputTokens ?? 0,
        outputTokens: rTel?.outputTokens ?? 0,
        outcome: rTel?.ledgerOutcome ?? 'uncertain',
        httpStatus: rTel?.httpStatus ?? 504,
        retryAfterSec: rTel?.retryAfterSec ?? null,
        reportedMicroUsd: rTel?.reportedMicroUsd ?? null,
        servedModelRevision: rTel?.servedModelRevision ?? null,
        cachedInputTokens: rTel?.cachedInputTokens ?? null,
        reasoningOutputTokens: rTel?.reasoningOutputTokens ?? null,
      });
      await input.envelopePort.releaseUnused(retryEnv.envelopeId, input.actor.userId);

      if (!rTel || rTel.ledgerOutcome === 'uncertain') {
        return {
          ok: false,
          dispatched: true,
          quarantinedUncertain: true,
          reason: 'critic_retry_transport_uncertain_quarantined',
        };
      }
      if ('error' in retrySettle) {
        return {
          ok: false,
          dispatched: true,
          quarantinedUncertain: false,
          reason: `critic_retry_settle_failed:${retrySettle.error}`,
        };
      }
      if (retrySettle.envelopeHaltedOverReserve) {
        return {
          ok: false,
          dispatched: true,
          quarantinedUncertain: false,
          reason: 'envelope_halted_over_reserve',
        };
      }
      return { ok: true, result: { ...retryRes, retriedAfterStarvation: true } };
    }

    return { ok: true, result: cResult };
  };

  // 6. Stage 1: Independent V2 Critic leaf conversion -> claim -> verify -> settle.
  const stage1Critic = await runLedgerBoundCritic({
    targetEnvelopeId: envelopeId,
    stageIndex: 1,
    stageName: 'critic_v2',
    stageIdemKey: `${input.actor.idempotencyKey}:stage1`,
    revision: initialRevision,
  });
  if (!stage1Critic.ok) {
    return makeDegraded(stage1Critic.reason, {
      solverDispatched: true,
      criticDispatched: stage1Critic.dispatched,
      quarantinedUncertain: stage1Critic.quarantinedUncertain,
      envelopeId,
      answerRevision: initialRevision,
    });
  }
  const criticResult = stage1Critic.result;

  let finalRevision: AnswerRevision = initialRevision;
  let finalCriticResult: RunCriticVerificationResult = criticResult;
  let finalReceipts: readonly CheckReceipt[] = criticResult.receipts;
  let repairAttempted = false;
  let repairRechecked = false;
  let repairEnvelopeId: string | null = null;

  // 7. Optional bounded repair (maxRepairs <= 1): MUST atomically reserve repair + full V2 recheck
  //    BEFORE running repair, completely invalidate rev1 digest, and recheck entire repaired draft!
  if (maxRepairs === 1 && criticResult.needsRepair) {
    const repairEnv = await input.envelopePort.reserveEnvelope({
      userId: input.actor.userId,
      runId: input.actor.runId,
      workflowKind: 'repair_with_v2',
      quotaGroup,
      periodKey: input.actor.periodKey,
      payloadSha256: wfSha256(`${payloadHash}:repair:${initialRevision.answerDigest}`),
      idempotencyKey: `${input.actor.idempotencyKey}:repair_wf`,
      stages: [
        {
          stageName: 'repair',
          endpointId: input.solverProfile.endpointId,
          capability: solverCap,
          estInputTokens: input.estSolverInputTokens,
          estOutputTokens: input.estSolverOutputTokens,
        },
        {
          stageName: 'critic_recheck',
          endpointId: input.criticProfile.endpointId,
          capability: criticCap,
          estInputTokens: input.estCriticInputTokens,
          estOutputTokens: input.estCriticOutputTokens,
        },
      ],
    });

    if (!('error' in repairEnv)) {
      repairEnvelopeId = repairEnv.envelopeId;
      const repLeaf = await input.envelopePort.convertToLeaf({
        envelopeId: repairEnvelopeId,
        userId: input.actor.userId,
        stageIndex: 0,
        stageName: 'repair',
        endpointId: input.solverProfile.endpointId,
        capability: solverCap,
        payloadSha256: wfSha256(`${payloadHash}:repair:stage0`),
        idempotencyKey: `${input.actor.idempotencyKey}:repair:stage0`,
        estInputTokens: input.estSolverInputTokens,
        estOutputTokens: input.estSolverOutputTokens,
      });

      if (!('error' in repLeaf)) {
        const repClaim = await input.envelopePort.claimLeafDispatch(
          repairEnvelopeId,
          repLeaf.attemptId,
          input.actor.userId,
        );
        if (!('error' in repClaim)) {
          repairAttempted = true;
          const priorErrors =
            criticResult.parsedReport?.findings
              .filter((f) => f.status !== 'supported' || f.severity !== 'none')
              .map((f) => f.reason) ?? [];
          let repResp: CheckedWorkflowSolverResponse;
          try {
            repResp = await input.solverAdapter.solve({
              attemptId: repLeaf.attemptId,
              mode: 'repair',
              question: input.question,
              priorErrors,
              images: input.originalCrops,
            });
          } catch {
            await input.envelopePort.settleLeaf({
              envelopeId: repairEnvelopeId,
              attemptId: repLeaf.attemptId,
              receiptId: null,
              inputTokens: 0,
              outputTokens: 0,
              outcome: 'uncertain',
              httpStatus: 500,
              retryAfterSec: null,
            });
            await input.envelopePort.releaseUnused(repairEnvelopeId, input.actor.userId);
            return makeDegraded('repair_adapter_exception', {
              solverDispatched: true,
              criticDispatched: true,
              repairAttempted: true,
              quarantinedUncertain: true,
              envelopeId,
              repairEnvelopeId,
              answerRevision: initialRevision,
              criticResult,
            });
          }

          const repSettle = await input.envelopePort.settleLeaf({
            envelopeId: repairEnvelopeId,
            attemptId: repLeaf.attemptId,
            receiptId: repResp.receiptId,
            inputTokens: repResp.inputTokens,
            outputTokens: repResp.outputTokens,
            outcome: repResp.status === 'completed' ? 'settled' : repResp.status,
            httpStatus:
              repResp.httpStatus ??
              (repResp.status === 'completed' ? 200 : repResp.status === 'failed_unbilled' ? 502 : 504),
            retryAfterSec: repResp.retryAfterSec ?? null,
            reportedMicroUsd: repResp.reportedMicroUsd ?? null,
            servedModelRevision: repResp.servedModelRevision ?? null,
            cachedInputTokens: repResp.cachedInputTokens ?? null,
            reasoningOutputTokens: repResp.reasoningOutputTokens ?? null,
          });

          if (repResp.status === 'uncertain') {
            await input.envelopePort.releaseUnused(repairEnvelopeId, input.actor.userId);
            return makeDegraded('repair_transport_uncertain_quarantined', {
              solverDispatched: true,
              criticDispatched: true,
              repairAttempted: true,
              quarantinedUncertain: true,
              envelopeId,
              repairEnvelopeId,
              answerRevision: initialRevision,
              criticResult,
            });
          }

          if ('error' in repSettle || repSettle.envelopeHaltedOverReserve) {
            await input.envelopePort.releaseUnused(repairEnvelopeId, input.actor.userId);
            return makeDegraded(
              'error' in repSettle ? `repair_settle_failed:${repSettle.error}` : 'envelope_halted_over_reserve',
              {
                solverDispatched: true,
                criticDispatched: true,
                repairAttempted: true,
                envelopeId,
                repairEnvelopeId,
                answerRevision: initialRevision,
                criticResult,
              },
            );
          }

          if (repResp.status === 'completed' && repResp.blocks && repResp.blocks.length > 0) {
            // Invalidate rev1 completely: brand-new AnswerRevision with new revisionId & answerDigest.
            const repairedRevision = createAnswerRevision({
              revisionId: `${input.actor.idempotencyKey}:rev2_repaired`,
              solverEndpointId: input.solverProfile.endpointId,
              solverModelFamily: input.solverProfile.modelFamily,
              blocks: repResp.blocks,
            });
            const repDraftFit = revalidatePostDraftCriticBudget({
              criticSystemInstructions: input.criticSystemInstructions,
              originalQuestion: input.question,
              mandatoryEvidenceTexts: input.authorizedEvidenceTexts,
              visibleDraftText: repairedRevision.blocks.map((b) => b.content).join('\n\n'),
              visualMediaUnits: input.jointContextPreflight.visualMediaUnits,
              criticOutputHeadroomUnits: input.jointContextPreflight.criticOutputHeadroomUnits,
              criticCapUnits: input.jointContextPreflight.criticCapUnits,
              maxVisualMediaUnits: input.jointContextPreflight.maxVisualMediaUnits,
            });

            if (repDraftFit.ok) {
              const recheckRun = await runLedgerBoundCritic({
                targetEnvelopeId: repairEnvelopeId,
                stageIndex: 1,
                stageName: 'critic_recheck',
                stageIdemKey: `${input.actor.idempotencyKey}:repair:stage1`,
                revision: repairedRevision,
              });
              if (!recheckRun.ok) {
                return makeDegraded(recheckRun.reason, {
                  solverDispatched: true,
                  criticDispatched: true,
                  repairAttempted: true,
                  repairRechecked: recheckRun.dispatched,
                  quarantinedUncertain: recheckRun.quarantinedUncertain,
                  envelopeId,
                  repairEnvelopeId,
                  answerRevision: repairedRevision,
                  criticResult,
                });
              }
              repairRechecked = true;
              // Replace BOTH revision AND receipts (old rev1 receipts can NEVER pass rev2!).
              finalRevision = repairedRevision;
              finalCriticResult = recheckRun.result;
              finalReceipts = recheckRun.result.receipts;
            }
          }
        }
      }
      await input.envelopePort.releaseUnused(repairEnvelopeId, input.actor.userId);
    }
  }

  // 8. Authoritative Publication Gate evaluation on final revision & bound receipts.
  const gate = evaluatePublicationGate({
    snapshot: input.snapshot,
    deliveryFence: input.deliveryFence,
    answerRevision: finalRevision,
    receipts: finalReceipts,
  });

  return {
    status: gate.outcome,
    reason: gate.outcome === 'published_checked' ? 'verified_checked' : gate.reasons.join(',') || 'unverified',
    solverDispatched: true,
    criticDispatched: true,
    repairAttempted,
    repairRechecked,
    quarantinedUncertain: false,
    envelopeId,
    repairEnvelopeId,
    answerRevision: finalRevision,
    criticResult: finalCriticResult,
    gate,
  };
}

// ============================================================================
// Sprint 4 (T4.7 / F02, F05, F65–F67): Live Runtime AI Studio Configuration Binding
// ============================================================================

export interface ResolveOperationExecutionPlanInput {
  readonly operationId: V83OperationId;
  readonly requestedProfile?: AiProfileId;
  readonly publishedConfig: StudioV83ConfigDraft;
  readonly approvedEvaluationDigest: string;
  readonly featureGraph: PolicyFeatureGraph;
  readonly policyCurrent: boolean;
  readonly emergencyStopped?: boolean;
  readonly budgetBlocked?: boolean;
  readonly indexEmbeddingSpaceId: string;
  readonly registeredEndpoints: ReadonlyMap<string, V83CandidateModelTemplate>;
  readonly nowIsoUtc: string;
  readonly taskDifficultyScore?: number; // 0..1 evaluated against deciders.difficulty_risk.threshold
  readonly requiresVision?: boolean;
  readonly allowPilotOnly?: boolean;
}

export type ResolvedOperationExecutionPlan =
  | {
      readonly admitted: true;
      readonly operationId: V83OperationId;
      readonly effectiveProfile: AiProfileId;
      readonly escalatedToPremium: boolean;
      readonly configDigest: string;
      readonly endpointId: string | null;
      readonly backupEndpointId: string | null;
      readonly criticEndpointId: string | null;
      readonly skillId: string;
      readonly promptVersion: string;
      readonly promptDigest: string;
      readonly schemaVersion: string;
      readonly allowedContext: readonly string[];
      readonly allowedTools: readonly string[];
      readonly reasoningEffort: 'none' | 'low' | 'medium' | 'high';
      readonly limits: OperationLimits;
      readonly fallbackMode: 'excerpts_only' | 'backup_then_excerpts' | 'deny';
      readonly embeddingSpaceId: string;
      readonly deciders: Readonly<Record<DeciderId, DeciderPolicy>>;
      readonly budgetEnvelopeMicroUsd: number;
    }
  | {
      readonly admitted: false;
      readonly operationId: V83OperationId;
      readonly reasonCode: string;
      readonly details: readonly string[];
    };

/**
 * Resolves the live execution plan for the very next eligible request directly from
 * Studio's published, approved configuration:
 *   1. Verifies exact SHA-256 config-digest approval binding (unapproved drafts rejected).
 *   2. Validates all 13 deciders and embedding space compatibility against the index space.
 *   3. Compiles deny-only effective policy for the active/requested profile (enforcing V2 lock).
 *   4. Applies adaptive difficulty_risk decider escalation when profile === 'adaptive'.
 *   5. Verifies selected operation endpoint + backup + independent V2 critic via verification gate.
 *   6. Returns the exact runtime binding (model, skill, pre-prompt digest, context, tools,
 *      reasoning effort, limits, fallback, embedding space, deciders, budget envelope).
 */
export function resolveOperationExecutionPlan(
  input: ResolveOperationExecutionPlanInput,
): ResolvedOperationExecutionPlan {
  const deny = (reasonCode: string, details: readonly string[] = []): ResolvedOperationExecutionPlan => ({
    admitted: false,
    operationId: input.operationId,
    reasonCode,
    details,
  });

  // 1. Fail-closed config digest approval binding (S01–S19 parity)
  const configDigest = computeStudioConfigDigest(input.publishedConfig);
  if (input.approvedEvaluationDigest !== configDigest) {
    return deny('unapproved_config_digest', ['publishedConfig digest does not match approvedEvaluationDigest']);
  }

  // 2. Validate all 13 deciders
  const deciderCheck = validateDeciderPolicies(input.publishedConfig.deciders);
  if (!deciderCheck.valid) {
    return deny('invalid_decider_policies', deciderCheck.errors);
  }

  // 3. Enforce embedding model & index-space compatibility BEFORE query or execution
  const embedCheck = assertEmbeddingSpaceCompatible(
    input.publishedConfig.embeddingSpaceId,
    input.indexEmbeddingSpaceId,
  );
  if (!embedCheck.ok) {
    return deny('embedding_space_incompatible', [
      `config=${input.publishedConfig.embeddingSpaceId}`,
      `index=${input.indexEmbeddingSpaceId}`,
      embedCheck.reason,
    ]);
  }

  // 4. Determine effective profile (with adaptive difficulty_risk decider threshold!)
  const baseProfile: AiProfileId = input.requestedProfile ?? input.publishedConfig.activeProfile;
  if (!Object.prototype.hasOwnProperty.call(PROFILE_DEFINITIONS, baseProfile)) {
    return deny('unknown_profile', [String(baseProfile)]);
  }
  const diffDecider = input.publishedConfig.deciders.difficulty_risk;
  const diffScore = input.taskDifficultyScore ?? 0;
  let effectiveProfile: AiProfileId = baseProfile;
  let escalatedToPremium = false;
  if (baseProfile === 'adaptive' && diffDecider.enabled && diffDecider.mode !== 'disabled') {
    if (diffScore >= diffDecider.threshold) {
      effectiveProfile = 'premium';
      escalatedToPremium = true;
    } else {
      effectiveProfile = 'affordable';
    }
  }

  // 5. Compile deny-only effective policy for effectiveProfile
  const compiled = compileEffectivePolicy({
    graph: input.featureGraph,
    profileId: effectiveProfile,
    policyCurrent: input.policyCurrent,
    emergencyStopped: input.emergencyStopped,
    budgetBlocked: input.budgetBlocked,
    allowPilotOnly: input.allowPilotOnly,
  });
  if (!compiled.valid) {
    return deny('invalid_policy_graph', compiled.graphErrors);
  }
  const feature = compiled.features[input.operationId];
  if (!feature || feature.effectiveStatus !== 'available') {
    return deny(feature?.reasonCode ?? 'operation_not_in_policy', feature?.blockingDependencies ?? []);
  }

  // 6. Merge operation base binding with profile-specific override
  const baseOpBinding = input.publishedConfig.operations[input.operationId];
  if (!baseOpBinding) {
    return deny('operation_binding_missing', [input.operationId]);
  }
  const profileOpOverride: Partial<StudioOperationRuntimeBinding> =
    input.publishedConfig.profileOverrides?.[effectiveProfile]?.[input.operationId] ??
    input.publishedConfig.profileOverrides?.[baseProfile]?.[input.operationId] ??
    {};

  const effectiveOp: StudioOperationRuntimeBinding = {
    ...baseOpBinding,
    ...profileOpOverride,
    limits: {
      ...baseOpBinding.limits,
      ...(profileOpOverride.limits ?? {}),
    },
  };

  const profileDef = PROFILE_DEFINITIONS[effectiveProfile];
  if (!profileDef.allowExternalInference && (effectiveOp.endpointId !== null || effectiveOp.backupEndpointId !== null)) {
    return deny('external_inference_forbidden_in_profile', [effectiveProfile]);
  }
  if (effectiveOp.endpointId === null && effectiveOp.backupEndpointId !== null) {
    return deny('orphan_backup_endpoint_forbidden', [effectiveOp.backupEndpointId]);
  }

  // 7. Verify endpoint availability, revision, modality, ZDR, vision, parity & expiry gate when external endpoint is set
  let criticEndpointId: string | null = null;
  if (effectiveOp.endpointId !== null) {
    const primaryTpl = input.registeredEndpoints.get(effectiveOp.endpointId);
    if (!primaryTpl) {
      return deny('endpoint_not_registered', [effectiveOp.endpointId]);
    }
    const primaryGate = evaluateModelVerificationGate(primaryTpl, input.nowIsoUtc, {
      allowPilotOnly: input.allowPilotOnly,
    });
    if (!primaryGate.selectable) {
      return deny('endpoint_verification_failed', primaryGate.reasons);
    }
    if (input.requiresVision === true && !primaryTpl.visionQualified) {
      return deny('primary_vision_qualification_required', [effectiveOp.endpointId]);
    }

    if (effectiveOp.backupEndpointId !== null) {
      if (effectiveOp.backupEndpointId === effectiveOp.endpointId) {
        return deny('duplicate_backup_endpoint_forbidden', [effectiveOp.backupEndpointId]);
      }
      const backupTpl = input.registeredEndpoints.get(effectiveOp.backupEndpointId);
      if (!backupTpl) {
        return deny('backup_endpoint_not_registered', [effectiveOp.backupEndpointId]);
      }
      const backupGate = evaluateModelVerificationGate(backupTpl, input.nowIsoUtc, {
        allowPilotOnly: input.allowPilotOnly,
      });
      if (!backupGate.selectable) {
        return deny('backup_endpoint_verification_failed', backupGate.reasons);
      }
      if (input.requiresVision === true && !backupTpl.visionQualified) {
        return deny('backup_vision_qualification_required', [effectiveOp.backupEndpointId]);
      }
      if (
        backupTpl.region !== primaryTpl.region ||
        backupTpl.retentionPolicy !== primaryTpl.retentionPolicy ||
        backupTpl.capabilityClass !== primaryTpl.capabilityClass
      ) {
        return deny('backup_parity_mismatch', [
          `region:${backupTpl.region}/${primaryTpl.region}`,
          `retention:${backupTpl.retentionPolicy}/${primaryTpl.retentionPolicy}`,
          `capability:${backupTpl.capabilityClass}/${primaryTpl.capabilityClass}`,
        ]);
      }
    }

    // Checked operations MUST bind an independent verified V2 critic endpoint!
    const opSpec = V83_PREPROMPT_REGISTRY[input.operationId];
    if (opSpec.requiresIndependentV2) {
      const criticOpBase = input.publishedConfig.operations['verify.v2'];
      const criticOverride =
        input.publishedConfig.profileOverrides?.[effectiveProfile]?.['verify.v2'] ??
        input.publishedConfig.profileOverrides?.[baseProfile]?.['verify.v2'] ??
        {};
      const v2EndpointId =
        'endpointId' in criticOverride
          ? (criticOverride.endpointId ?? null)
          : (criticOpBase?.endpointId ?? null);
      if (!v2EndpointId) {
        return deny('independent_critic_endpoint_missing', ['verify.v2']);
      }
      const criticTpl = input.registeredEndpoints.get(v2EndpointId);
      if (!criticTpl) {
        return deny('independent_critic_not_registered', [v2EndpointId]);
      }
      const criticGate = evaluateModelVerificationGate(criticTpl, input.nowIsoUtc, {
        allowPilotOnly: input.allowPilotOnly,
      });
      if (!criticGate.selectable) {
        return deny('independent_critic_verification_failed', criticGate.reasons);
      }
      const pairCheck = validateCriticEndpointPairing(
        primaryTpl,
        criticTpl,
        input.requiresVision === true,
      );
      if (!pairCheck.ok) {
        return deny('critic_independence_failed', pairCheck.reasons);
      }
      criticEndpointId = v2EndpointId;
    }
  }

  return {
    admitted: true,
    operationId: input.operationId,
    effectiveProfile,
    escalatedToPremium,
    configDigest,
    endpointId: effectiveOp.endpointId,
    backupEndpointId: effectiveOp.backupEndpointId,
    criticEndpointId,
    skillId: effectiveOp.skillId,
    promptVersion: effectiveOp.promptVersion,
    promptDigest: effectiveOp.promptDigest,
    schemaVersion: effectiveOp.schemaVersion,
    allowedContext: effectiveOp.allowedContext,
    allowedTools: effectiveOp.allowedTools,
    reasoningEffort: effectiveOp.reasoningEffort,
    limits: effectiveOp.limits,
    fallbackMode: effectiveOp.fallbackMode,
    embeddingSpaceId: input.publishedConfig.embeddingSpaceId,
    deciders: input.publishedConfig.deciders,
    budgetEnvelopeMicroUsd: input.publishedConfig.budgetEnvelopeMicroUsd,
  };
}
