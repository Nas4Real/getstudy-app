import {
  EXECUTION_ENVELOPE_DEFAULTS,
  computeAttemptProviderTimeoutMs,
  createExecutionEnvelope,
  elapsedEnvelopeSeconds,
  remainingProviderBudgetMs,
  resolveBoundedOutputTokens,
} from './execution-envelope.ts';
import {
  PREMIUM_STANDARD_HARD_SECONDS,
  PREMIUM_STANDARD_MAX_RESERVED_MICRO_USD,
} from './gateway-policy.ts';
import {
  dispatchTutorViaOpenRouter,
  type DispatchTutorResult,
} from './openrouter-gateway.ts';
import {
  estimateStrictSchemaOverheadTokens,
  isStructuredOutputQualified,
} from './gateway/structured-schema.ts';
import {
  estimateV2StrictSchemaOverheadTokens,
  type TutorSchemaVersion,
} from './gateway/structured-schema-v2.ts';
import { buildMicroSpanIndex, type ImmutableMicroSpanIndex } from './micro-spans.ts';
import type { CanonicalEvidenceSpan } from './packing.ts';
import {
  BUILTIN_SKILLS,
  compileTutorPrompt,
  estimateTutorPromptFixedChars,
  isGraphIntentQuestion,
  resolveTutorPreferences,
  type TutorPreferences,
} from './tutor-context.ts';
import {
  DEFAULT_MAX_PROMPT_CHARS,
  DEFAULT_PREFERENCES,
  estimatePromptTokens,
  finalizeAcademicVerification,
  formatDispatchFailureReason,
  reconcilePromptTokenBudget,
  resolveCanonicalSpans,
  toTelemetry,
  type AttemptTelemetry,
  type ExecuteRoutedTutorInput,
  type RoutedTutorResult,
} from './router/shared.ts';
import {
  evaluateBackupFailoverDecision,
  evaluatePrimaryBudgetAndEnvelope,
  evaluatePrimaryRouteEligibility,
  isGeneratedDispatchResult,
  makeFallbackResult,
  parsePublishedStudioConfig,
  type BackupFailoverDecision,
  type BackupFailoverDecisionInput,
  type PrimaryBudgetCheckDecision,
  type PrimaryBudgetCheckInput,
  type PrimaryRouteEligibilityDecision,
  type PrimaryRouteEligibilityInput,
} from './router/policy.ts';
export {
  evaluateBackupFailoverDecision,
  evaluatePrimaryBudgetAndEnvelope,
  evaluatePrimaryRouteEligibility,
  type AttemptTelemetry,
  type BackupFailoverDecision,
  type BackupFailoverDecisionInput,
  type ExecuteRoutedTutorInput,
  type PrimaryBudgetCheckDecision,
  type PrimaryBudgetCheckInput,
  type PrimaryRouteEligibilityDecision,
  type PrimaryRouteEligibilityInput,
  type RoutedTutorResult,
};
export {
  executeCheckedWorkflow,
  type CheckedWorkflowSolverAdapter,
  type CheckedWorkflowSolverResponse,
  type ExecuteCheckedWorkflowInput,
  type ExecuteCheckedWorkflowResult,
} from './router/checked-workflow.ts';
export {
  resolveOperationExecutionPlan,
  type ResolveOperationExecutionPlanInput,
  type ResolvedOperationExecutionPlan,
} from './router/execution-plan.ts';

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
const PRE_DISPATCH_DOWNGRADE_EXACT_REASONS = new Set<string>([
  'remaining_budget_insufficient',
  'route_cost_cap_exceeded',
  'endpoint_qualification_expired',
  'approval_expired',
  'endpoint_quarantined',
  'primary_endpoint_missing',
]);

const PRE_DISPATCH_DOWNGRADE_LEDGER_TOKENS = [
  'account_budget_exhausted',
  'pool_budget_exhausted',
  'global_budget_exhausted',
  'endpoint_qualification_expired',
  'endpoint_expired',
  'endpoint_quarantined',
  'ledger_reserve_denied',
] as const;

function isEligibleForPreDispatchDowngrade(reason: string, ledgerState?: string): boolean {
  if (
    ledgerState === 'sending' ||
    ledgerState === 'uncertain_quarantined' ||
    ledgerState === 'settled'
  ) {
    return false;
  }
  if (
    reason.includes('already_dispatched') ||
    reason.includes('downgrade_after_dispatch_forbidden') ||
    reason.includes('idempotency_conflict') ||
    reason.includes('idempotency_payload_mismatch')
  ) {
    return false;
  }
  if (PRE_DISPATCH_DOWNGRADE_EXACT_REASONS.has(reason)) return true;
  return PRE_DISPATCH_DOWNGRADE_LEDGER_TOKENS.some((tok) => reason.includes(tok));
}

export async function executeRoutedTutorTurn(
  input: ExecuteRoutedTutorInput,
): Promise<RoutedTutorResult> {
  return executeRoutedTutorTurnInternal(input, 'default');
}

async function executeRoutedTutorTurnInternal(
  input: ExecuteRoutedTutorInput,
  idempotencyPrefix: 'default' | 'downgrade',
  priorDeniedAttempts: readonly AttemptTelemetry[] = [],
): Promise<RoutedTutorResult> {
  const clock = input.now ?? (() => new Date());
  const startMs = clock().getTime();
  const isDowngradePass = idempotencyPrefix === 'downgrade';

  // 1. Validate Studio config early (to honor maxEvidenceSpans even on fallback).
  const groundingMode = input.groundingMode ?? 'course_grounded';
  const state = input.routingState;
  const publishedConfig = parsePublishedStudioConfig(state);
  const activeProfile = publishedConfig?.v83Policy?.activeProfile ?? 'affordable';
  const canPreDispatchDowngrade =
    !isDowngradePass &&
    input.allowPreDispatchDowngrade === true &&
    input.requestedTier === 'premium' &&
    activeProfile === 'adaptive' &&
    Boolean(publishedConfig?.routing.routineTutorEndpointId && state?.primaryEndpoint);

  const runAtomicPreDispatchDowngrade = async (
    priorAttempts: readonly AttemptTelemetry[],
  ): Promise<RoutedTutorResult> => {
    const downgradedEnvelope = input.executionEnvelope
      ? createExecutionEnvelope({
          requestStartedAtMs: input.executionEnvelope.requestStartedAtMs,
          hardCeilingMs: Math.min(
            input.executionEnvelope.hardCeilingMs,
            EXECUTION_ENVELOPE_DEFAULTS.standardHardCeilingMs,
          ),
          settleAndFence2ReserveMs: input.executionEnvelope.settleAndFence2ReserveMs,
          minViableAttemptMs: input.executionEnvelope.minViableAttemptMs,
        })
      : undefined;
    const routineCap = state?.primaryEndpoint?.capabilityProfile?.maxOutputTokens ?? 1150;
    const res = await executeRoutedTutorTurnInternal(
      {
        ...input,
        requestedTier: 'affordable',
        allowPreDispatchDowngrade: false,
        escalationReason: 'downgraded_pre_dispatch',
        maxOutputTokens: Math.min(input.maxOutputTokens ?? routineCap, routineCap),
        ...(downgradedEnvelope ? { executionEnvelope: downgradedEnvelope } : {}),
      },
      'downgrade',
      priorAttempts,
    );
    if (res.mode === 'generated') {
      return {
        ...res,
        routeTier: 'affordable',
        escalated: false,
        escalationReason: 'downgraded_pre_dispatch',
        downgradedFromPremium: true,
      };
    }
    if (res.mode === 'fallback_excerpts_only') {
      return {
        ...res,
        routeTier: 'affordable',
        escalated: false,
        escalationReason: 'downgraded_pre_dispatch',
        downgradedFromPremium: true,
      };
    }
    return res;
  };
  const maxSpans = publishedConfig?.retrieval.maxEvidenceSpans ?? 6;
  const maxPromptChars = input.maxPromptChars ?? DEFAULT_MAX_PROMPT_CHARS;
  const requestedSkillId =
    groundingMode === 'general_no_evidence'
      ? 'general_tutor_v1'
      : typeof input.skillId === 'string' &&
          input.skillId !== 'general_tutor_v1' &&
          Object.hasOwn(BUILTIN_SKILLS, input.skillId)
        ? input.skillId
        : null;
  const firstCourseBuiltin = publishedConfig?.skills.enabledBuiltins.find(
    (s) => s !== 'general_tutor_v1' && Object.hasOwn(BUILTIN_SKILLS, s),
  );
  const skillId = requestedSkillId ?? firstCourseBuiltin ?? 'course_explainer_v1';

  // P1-02: Compute exact remaining serialized JSON budget before packing so dense LaTeX/JSON escaping
  // can never overflow compileTutorPrompt() and canonical quotes are never truncated.
  let maxSerializedEvidenceChars: number | undefined;
  if (input.packInput) {
    try {
      const prelimPrefs = resolveTutorPreferences(input.preferences ?? DEFAULT_PREFERENCES, input.turnOverrides);
      const fixedChars = estimateTutorPromptFixedChars({
        question: input.question,
        skillId,
        preferences: prelimPrefs,
        accountContextJson: input.accountContextJson ?? null,
        recentTurns: input.recentTurns,
        scopedMemoryNotes: input.scopedMemoryNotes,
      });
      maxSerializedEvidenceChars = Math.max(1, maxPromptChars - fixedChars);
    } catch {
      maxSerializedEvidenceChars = undefined;
    }
  }

  // 2. Pack / validate canonical evidence spans (fail closed on corrupted or incomplete required spans).
  let canonicalSpans: readonly CanonicalEvidenceSpan[];
  let requiredEvidenceComplete = true;
  if (groundingMode === 'general_no_evidence') {
    if ((input.canonicalSpans && input.canonicalSpans.length > 0) || input.packInput) {
      return {
        mode: 'no_evidence',
        reason: 'general_mode_forbids_canonical_evidence',
        route: input.route,
        usedBackup: false,
        fallbackSpans: [],
        attempts: [],
      };
    }
    canonicalSpans = [];
  } else {
    try {
      const resolved = resolveCanonicalSpans(input, maxSpans, maxSerializedEvidenceChars);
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
  }

  // 3. Evaluate pure pre-compile routing eligibility (kill-switches, lean lock, route bounds, endpoint, credentials, cancellation).
  const nowPrimary = clock();
  const eligibility = evaluatePrimaryRouteEligibility({
    route: input.route,
    requiredEvidenceComplete,
    routingState: state,
    publishedConfig,
    actorPeriodKey: input.actor.periodKey,
    baseIdempotencyKey: input.actor.baseIdempotencyKey,
    openRouterOrigin: input.openRouterOrigin,
    openRouterApiKey: input.openRouterApiKey,
    allowLoopbackMock: input.allowLoopbackMock,
    groundingMode,
    requestedTier: input.requestedTier,
    idempotencyPrefix,
    maxOutputTokens: input.maxOutputTokens,
    aborted: Boolean(input.signal?.aborted),
    now: nowPrimary,
  });
  if (!eligibility.allowed) {
    if (canPreDispatchDowngrade && isEligibleForPreDispatchDowngrade(eligibility.reason)) {
      return runAtomicPreDispatchDowngrade(priorDeniedAttempts);
    }
    return {
      ...makeFallbackResult(eligibility.route, eligibility.reason, canonicalSpans, [...priorDeniedAttempts]),
      routeTier: activeProfile === 'lean' ? 'local' : input.requestedTier === 'premium' || activeProfile === 'premium' ? 'premium' : 'affordable',
      endpointId: null,
      escalated: false,
      escalationReason: null,
    };
  }
  const {
    mvpRoute,
    primaryEndpoint,
    usingEscalationTier,
    validatedOrigin,
    apiKey,
    primaryIdemKey,
    backupIdemKey,
    maxOutputTokens,
  } = eligibility;
  const effectiveRouteTier: 'affordable' | 'premium' =
    usingEscalationTier || activeProfile === 'premium' ? 'premium' : 'affordable';
  const effectiveEscalated = usingEscalationTier && !isDowngradePass;
  const effectiveEscalationReason = isDowngradePass
    ? 'downgraded_pre_dispatch'
    : effectiveEscalated
      ? (input.escalationReason ?? 'adaptive_escalation')
      : null;
  const tierMeta = {
    routeTier: effectiveRouteTier,
    escalated: effectiveEscalated,
    escalationReason: effectiveEscalationReason,
    ...(isDowngradePass ? { downgradedFromPremium: true } : {}),
  } as const;

  // 4. Compile 5-layer prompt strictly with approved built-in skill & preferences.
  const graphIntent = isGraphIntentQuestion(input.question);
  const effectiveSchemaVersion: TutorSchemaVersion =
    input.schemaVersion === 'v2' && !graphIntent ? 'v2' : 'v1';
  let microSpanIndex: ImmutableMicroSpanIndex | null = null;
  if (effectiveSchemaVersion === 'v2' && groundingMode === 'course_grounded') {
    try {
      microSpanIndex = buildMicroSpanIndex(canonicalSpans);
      if (microSpanIndex.size === 0) {
        return {
          ...makeFallbackResult(mvpRoute, 'no_canonical_evidence', canonicalSpans, [...priorDeniedAttempts]),
          endpointId: primaryEndpoint.endpointId,
          ...tierMeta,
        };
      }
      if (microSpanIndex.evidenceCoverageIncomplete) {
        return {
          ...makeFallbackResult(mvpRoute, 'required_evidence_incomplete', canonicalSpans, [...priorDeniedAttempts]),
          endpointId: primaryEndpoint.endpointId,
          ...tierMeta,
        };
      }
    } catch {
      return {
        ...makeFallbackResult(mvpRoute, 'prompt_compilation_failed', canonicalSpans, [...priorDeniedAttempts]),
        endpointId: primaryEndpoint.endpointId,
        ...tierMeta,
      };
    }
  }
  const salvagePolicy = {
    skillId,
    ...(input.turnIntentCue ? { turnIntentCue: input.turnIntentCue } : {}),
    question: input.question,
  };

  let compiledPrompt;
  let resolvedPrefs: TutorPreferences;
  try {
    const baseResolved = resolveTutorPreferences(input.preferences ?? DEFAULT_PREFERENCES, input.turnOverrides);
    resolvedPrefs =
      groundingMode === 'general_no_evidence'
        ? { ...baseResolved, courseFirst: false }
        : baseResolved;
    compiledPrompt = compileTutorPrompt({
      question: input.question,
      skillId,
      groundingMode,
      preferences: resolvedPrefs,
      evidence: canonicalSpans,
      accountContextJson: input.accountContextJson ?? null,
      recentTurns: input.recentTurns,
      scopedMemoryNotes: input.scopedMemoryNotes,
      ...(input.turnIntentCue ? { turnIntentCue: input.turnIntentCue } : {}),
      schemaVersion: effectiveSchemaVersion,
      microSpanIndex,
      maxTotalChars: maxPromptChars,
    });
  } catch {
    return {
      ...makeFallbackResult(mvpRoute, 'prompt_compilation_failed', canonicalSpans, [...priorDeniedAttempts]),
      endpointId: primaryEndpoint.endpointId,
      ...tierMeta,
    };
  }

  // 5. Reconcile complete serialized prompt payload with operation/model token budgets and evaluate route envelope before egress.
  // Keep `json_object` when graph/variation visual blocks are advertised so strict decoding does not block `variation_table_block`/`plot_block`.
  const primaryElapsedBefore = input.executionEnvelope
    ? elapsedEnvelopeSeconds(input.executionEnvelope)
    : input.elapsedSecondsBeforeGeneration;
  const preferredPrimaryTimeoutMs =
    primaryEndpoint.capabilityProfile?.providerTimeoutMs ?? input.timeoutMs;
  const rawPrimaryTimeoutFromEnvelope = input.executionEnvelope
    ? computeAttemptProviderTimeoutMs(input.executionEnvelope, preferredPrimaryTimeoutMs)
    : undefined;
  if (input.executionEnvelope && rawPrimaryTimeoutFromEnvelope === null) {
    return {
      ...makeFallbackResult(mvpRoute, 'time_budget_exhausted', canonicalSpans, [...priorDeniedAttempts]),
      endpointId: primaryEndpoint.endpointId,
      ...tierMeta,
    };
  }
  const primaryTimeoutFromEnvelope =
    rawPrimaryTimeoutFromEnvelope !== undefined && rawPrimaryTimeoutFromEnvelope !== null
      ? typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
        ? Math.min(rawPrimaryTimeoutFromEnvelope, Math.floor(input.timeoutMs))
        : rawPrimaryTimeoutFromEnvelope
      : undefined;
  const effectivePrimaryMaxOutputTokens =
    input.executionEnvelope && primaryEndpoint.capabilityProfile
      ? Math.min(
          maxOutputTokens,
          resolveBoundedOutputTokens({
            requestedMaxOutputTokens: maxOutputTokens,
            endpointMaxOutputTokens: primaryEndpoint.capabilityProfile.maxOutputTokens,
            measuredTokensPerSec: primaryEndpoint.capabilityProfile.measuredTokensPerSec,
            remainingProviderMs: remainingProviderBudgetMs(input.executionEnvelope),
          }),
        )
      : maxOutputTokens;

  const useStrictSchemaPrimary = !graphIntent && isStructuredOutputQualified(primaryEndpoint);
  const effectiveStructuredSchemaTokens =
    input.structuredSchemaTokens ??
    (useStrictSchemaPrimary
      ? effectiveSchemaVersion === 'v2'
        ? estimateV2StrictSchemaOverheadTokens(primaryEndpoint)
        : estimateStrictSchemaOverheadTokens(primaryEndpoint)
      : 0);
  const serializedPromptPayload = JSON.stringify(compiledPrompt.sections);
  const tokenCheck = reconcilePromptTokenBudget({
    promptText: serializedPromptPayload,
    operationId: input.operationId,
    maxOutputTokens: effectivePrimaryMaxOutputTokens,
    modelContextWindowTokens:
      input.modelContextWindowTokens ?? primaryEndpoint.capabilityProfile?.maxInputContextTokens,
    toolSchemaTokens: input.toolSchemaTokens,
    structuredSchemaTokens: effectiveStructuredSchemaTokens,
  });
  if (!tokenCheck.allowed) {
    return {
      ...makeFallbackResult(mvpRoute, tokenCheck.reason, canonicalSpans, [...priorDeniedAttempts]),
      endpointId: primaryEndpoint.endpointId,
      ...tierMeta,
    };
  }
  const estInputTokens = Math.max(
    estimatePromptTokens(compiledPrompt.totalChars) + effectiveStructuredSchemaTokens,
    tokenCheck.totalInputTokens,
  );
  const isPremiumStandard =
    mvpRoute === 'standard' &&
    (publishedConfig?.v83Policy?.activeProfile === 'premium' || usingEscalationTier);
  const isAdaptiveOrPremiumStandard =
    isPremiumStandard ||
    (mvpRoute === 'standard' && publishedConfig?.v83Policy?.activeProfile === 'adaptive');
  const standardMaxReserveOverride = isPremiumStandard
    ? PREMIUM_STANDARD_MAX_RESERVED_MICRO_USD
    : undefined;
  const standardHardSecondsOverride = isAdaptiveOrPremiumStandard
    ? PREMIUM_STANDARD_HARD_SECONDS
    : undefined;
  const primaryBudget = evaluatePrimaryBudgetAndEnvelope({
    mvpRoute,
    primaryEndpoint,
    estInputTokens,
    maxOutputTokens: effectivePrimaryMaxOutputTokens,
    elapsedSecondsBeforeGeneration: primaryElapsedBefore,
    plansPerRound: input.plansPerRound,
    newSubquestions: input.newSubquestions,
    remainingBudgetMicroUsd: eligibility.remainingBudgetMicroUsd,
    maxReservedMicroUsdOverride: standardMaxReserveOverride,
    hardSecondsOverride: standardHardSecondsOverride,
  });
  if (!primaryBudget.allowed) {
    if (canPreDispatchDowngrade && isEligibleForPreDispatchDowngrade(primaryBudget.reason)) {
      return runAtomicPreDispatchDowngrade(priorDeniedAttempts);
    }
    return {
      ...makeFallbackResult(mvpRoute, primaryBudget.reason, canonicalSpans, [...priorDeniedAttempts]),
      endpointId: primaryEndpoint.endpointId,
      ...tierMeta,
    };
  }

  // 6. Enforce live Fence 1 immediately before PRIMARY dispatch, then dispatch via OpenRouter gateway.
  const attempts: AttemptTelemetry[] = [...priorDeniedAttempts];
  if (input.authorizePreDisclosure) {
    let primaryFence: { readonly authorized: boolean; readonly reason?: string };
    try {
      primaryFence = await input.authorizePreDisclosure('primary');
    } catch {
      primaryFence = { authorized: false, reason: 'fence_unavailable' };
    }
    if (!primaryFence.authorized) {
      return {
        mode: 'fallback_excerpts_only',
        reason: 'authorization_revoked',
        route: mvpRoute,
        usedBackup: false,
        fallbackSpans: [],
        attempts,
        authorizationRevoked: true,
        authorizationRevokedReason: primaryFence.reason ?? 'evidence_revoked',
      };
    }
  }
  let primaryResult: DispatchTutorResult;
  try {
    primaryResult = await dispatchTutorViaOpenRouter({
      origin: validatedOrigin,
      allowLoopbackMock: input.allowLoopbackMock,
      apiKey,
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
      maxOutputTokens: effectivePrimaryMaxOutputTokens,
      estInputTokens,
      maxReservedMicroUsdOverride: standardMaxReserveOverride,
      hardSecondsOverride: standardHardSecondsOverride,
      temperature: input.temperature,
      useStrictSchema: useStrictSchemaPrimary,
      schemaVersion: effectiveSchemaVersion,
      microSpanIndex,
      salvagePolicy,
      groundingMode,
      timeoutMs: primaryTimeoutFromEnvelope ?? input.timeoutMs,
      elapsedSeconds: primaryBudget.elapsedBefore,
      maxResponseBytes: input.maxResponseBytes,
      signal: input.signal,
      now: nowPrimary,
    });
  } catch {
    return {
      ...makeFallbackResult(mvpRoute, 'primary_gateway_validation_failed', canonicalSpans, attempts),
      endpointId: primaryEndpoint.endpointId,
      ...tierMeta,
    };
  }
  attempts.push(toTelemetry('primary', primaryEndpoint, primaryResult));

  if (isGeneratedDispatchResult(primaryResult)) {
    const verified = finalizeAcademicVerification({
      dispatchResult: primaryResult,
      endpoint: primaryEndpoint,
      route: mvpRoute,
      usedBackup: false,
      canonicalSpans,
      attempts,
      courseFirst: groundingMode === 'course_grounded' && resolvedPrefs.courseFirst,
      question: input.question,
      groundingMode,
    });
    return verified.mode === 'generated'
      ? { ...verified, ...tierMeta }
      : { ...verified, endpointId: primaryEndpoint.endpointId, ...tierMeta };
  }

  // F03: Atomic pre-dispatch downgrade from premium to affordable ONLY when Postgres reserve_attempt
  // definitively denied before any claim/dispatch (zero downgrade after sending/uncertain/settled/provider_failed).
  if (
    canPreDispatchDowngrade &&
    primaryResult.status === 'denied' &&
    isEligibleForPreDispatchDowngrade(primaryResult.reason, primaryResult.ledgerState)
  ) {
    return runAtomicPreDispatchDowngrade(attempts);
  }

  // 7. Evaluate pure backup failover policy against V3.1.1 rules & remaining deadline.
  // Reconcile backup strict-schema token overhead if backup is strict-schema-qualified while primary was not.
  const candidateBackupEndpoint = usingEscalationTier
    ? publishedConfig!.routing.escalationTutorBackupEndpointId &&
      state!.escalationBackupEndpoint?.endpointId === publishedConfig!.routing.escalationTutorBackupEndpointId
      ? state!.escalationBackupEndpoint
      : null
    : publishedConfig!.routing.routineTutorBackupEndpointId &&
        state!.backupEndpoint?.endpointId === publishedConfig!.routing.routineTutorBackupEndpointId
      ? state!.backupEndpoint
      : null;
  const useStrictSchemaBackup =
    !graphIntent &&
    Boolean(candidateBackupEndpoint && isStructuredOutputQualified(candidateBackupEndpoint));
  const backupStructuredSchemaTokens =
    input.structuredSchemaTokens ??
    (useStrictSchemaBackup && candidateBackupEndpoint
      ? effectiveSchemaVersion === 'v2'
        ? estimateV2StrictSchemaOverheadTokens(candidateBackupEndpoint)
        : estimateStrictSchemaOverheadTokens(candidateBackupEndpoint)
      : 0);
  const effectiveBackupMaxOutputTokens = candidateBackupEndpoint?.capabilityProfile
    ? input.executionEnvelope
      ? Math.min(
          maxOutputTokens,
          resolveBoundedOutputTokens({
            requestedMaxOutputTokens: maxOutputTokens,
            endpointMaxOutputTokens: candidateBackupEndpoint.capabilityProfile.maxOutputTokens,
            measuredTokensPerSec: candidateBackupEndpoint.capabilityProfile.measuredTokensPerSec,
            remainingProviderMs: remainingProviderBudgetMs(input.executionEnvelope),
          }),
        )
      : Math.min(maxOutputTokens, candidateBackupEndpoint.capabilityProfile.maxOutputTokens)
    : maxOutputTokens;

  let backupEstInputTokens = estInputTokens;
  if (
    primaryResult.status === 'provider_failed' &&
    primaryResult.backupEligible &&
    candidateBackupEndpoint !== null &&
    (backupStructuredSchemaTokens !== effectiveStructuredSchemaTokens ||
      effectiveBackupMaxOutputTokens !== effectivePrimaryMaxOutputTokens)
  ) {
    const backupTokenCheck = reconcilePromptTokenBudget({
      promptText: serializedPromptPayload,
      operationId: input.operationId,
      maxOutputTokens: effectiveBackupMaxOutputTokens,
      modelContextWindowTokens:
        input.modelContextWindowTokens ?? candidateBackupEndpoint.capabilityProfile?.maxInputContextTokens,
      toolSchemaTokens: input.toolSchemaTokens,
      structuredSchemaTokens: backupStructuredSchemaTokens,
    });
    if (!backupTokenCheck.allowed) {
      return {
        ...makeFallbackResult(mvpRoute, backupTokenCheck.reason, canonicalSpans, attempts),
        endpointId: candidateBackupEndpoint.endpointId,
        ...tierMeta,
      };
    }
    backupEstInputTokens = Math.max(
      estimatePromptTokens(compiledPrompt.totalChars) + backupStructuredSchemaTokens,
      backupTokenCheck.totalInputTokens,
    );
  }

  const nowBackup = clock();
  const backupDecision = evaluateBackupFailoverDecision({
    mvpRoute,
    primaryResult,
    primaryEndpoint,
    publishedConfig: publishedConfig!,
    routingState: state!,
    estInputTokens: backupEstInputTokens,
    maxOutputTokens: effectiveBackupMaxOutputTokens,
    elapsedBefore: primaryBudget.elapsedBefore,
    plansPerRound: primaryBudget.plansPerRound,
    newSubquestions: primaryBudget.newSubquestions,
    startMs,
    nowBackup,
    timeoutMs: input.timeoutMs,
    executionEnvelope: input.executionEnvelope,
    usingEscalationTier,
    aborted: Boolean(input.signal?.aborted),
    maxReservedMicroUsdOverride: standardMaxReserveOverride,
    hardSecondsOverride: standardHardSecondsOverride,
  });
  if (!backupDecision.allowed) {
    return {
      ...makeFallbackResult(mvpRoute, backupDecision.reason, canonicalSpans, attempts),
      endpointId: primaryEndpoint.endpointId,
      ...tierMeta,
    };
  }

  // 8. Refresh live Fence 1 immediately before BACKUP dispatch (hard max 1 backup; Audit #1 Finding #5).
  if (input.authorizePreDisclosure) {
    let backupFence: { readonly authorized: boolean; readonly reason?: string };
    try {
      backupFence = await input.authorizePreDisclosure('backup');
    } catch {
      backupFence = { authorized: false, reason: 'fence_unavailable' };
    }
    if (!backupFence.authorized) {
      return {
        mode: 'fallback_excerpts_only',
        reason: 'authorization_revoked',
        route: mvpRoute,
        usedBackup: false,
        fallbackSpans: [],
        attempts,
        authorizationRevoked: true,
        authorizationRevokedReason: backupFence.reason ?? 'evidence_revoked',
      };
    }
  }
  let backupResult: DispatchTutorResult;
  try {
    backupResult = await dispatchTutorViaOpenRouter({
      origin: validatedOrigin,
      allowLoopbackMock: input.allowLoopbackMock,
      apiKey,
      endpoint: backupDecision.backupEndpoint,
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
      maxOutputTokens: effectiveBackupMaxOutputTokens,
      estInputTokens: backupEstInputTokens,
      maxReservedMicroUsdOverride: standardMaxReserveOverride,
      hardSecondsOverride: standardHardSecondsOverride,
      temperature: input.temperature,
      useStrictSchema: useStrictSchemaBackup,
      schemaVersion: effectiveSchemaVersion,
      microSpanIndex,
      salvagePolicy,
      groundingMode,
      timeoutMs: backupDecision.backupTimeoutMs,
      elapsedSeconds: backupDecision.backupElapsedSec,
      maxResponseBytes: input.maxResponseBytes,
      signal: input.signal,
      now: nowBackup,
    });
  } catch {
    return {
      ...makeFallbackResult(mvpRoute, 'backup_gateway_validation_failed', canonicalSpans, attempts),
      endpointId: backupDecision.backupEndpoint.endpointId,
      ...tierMeta,
    };
  }
  attempts.push(toTelemetry('backup', backupDecision.backupEndpoint, backupResult));

  if (isGeneratedDispatchResult(backupResult)) {
    const verified = finalizeAcademicVerification({
      dispatchResult: backupResult,
      endpoint: backupDecision.backupEndpoint,
      route: mvpRoute,
      usedBackup: true,
      canonicalSpans,
      attempts,
      courseFirst: groundingMode === 'course_grounded' && resolvedPrefs.courseFirst,
      question: input.question,
      groundingMode,
    });
    return verified.mode === 'generated'
      ? { ...verified, ...tierMeta }
      : { ...verified, endpointId: backupDecision.backupEndpoint.endpointId, ...tierMeta };
  }

  return {
    ...makeFallbackResult(mvpRoute, formatDispatchFailureReason(backupResult, 'backup'), canonicalSpans, attempts, true),
    endpointId: backupDecision.backupEndpoint.endpointId,
    ...tierMeta,
  };
}
