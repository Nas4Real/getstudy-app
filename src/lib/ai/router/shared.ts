import { createHash } from 'node:crypto';
import type {
  EndpointApprovalRecord,
  MvpRouteName,
  RouteName,
} from '../gateway-policy.ts';
import type {
  DispatchStageTimings,
  DispatchTutorResult,
  LedgerPort,
} from '../gateway/types.ts';
import {
  packEvidence,
  validateSpan,
  type AllowedEvidenceScope,
  type CanonicalEvidenceSpan,
} from '../packing.ts';
import { V83_PREPROMPT_REGISTRY, type V83OperationId } from '../prompt-registry.ts';
import type { TutorHistoryTurn, TutorPreferences, TutorPreferencesOverride } from '../tutor-context.ts';
import type { TutorSchemaVersion } from '../gateway/structured-schema-v2.ts';
import {
  verifyAcademicAnswer,
  type AcademicVerificationReport,
} from '../academic-verifier.ts';
import type { ValidatedTutorProjection } from '../tutor-output.ts';
import type { ActiveRoutingState } from '../runtime-ledger.ts';
import type { ExecutionEnvelope } from '../execution-envelope.ts';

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
  readonly settledMicroUsd?: bigint | null;
  readonly reason: string | null;
  readonly ledgerState?: string;
  readonly timings?: DispatchStageTimings;
  readonly finishReason?: string | null;
  readonly rawModelOutput?: string | null;
  readonly cachedInputTokens?: number | null;
  readonly reasoningOutputTokens?: number | null;
  readonly servedModelRevision?: string | null;
  readonly servedProvider?: string | null;
}

export interface ExecuteRoutedTutorInput {
  readonly question: string;
  readonly route: RouteName;
  readonly groundingMode?: 'course_grounded' | 'general_no_evidence';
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
  readonly skillId?: string;
  readonly accountContextJson?: string | null;
  readonly recentTurns?: readonly TutorHistoryTurn[];
  readonly scopedMemoryNotes?: readonly string[];
  readonly turnIntentCue?:
    | 'reexplain_different_strategy'
    | 'formula_only'
    | 'hint_only'
    | 'full_solution'
    | 'comparison_table'
    | 'practice_exercises'
    | 'document_overview_page1';
  readonly schemaVersion?: TutorSchemaVersion;
  readonly maxPromptChars?: number;
  readonly maxOutputTokens?: number;
  readonly operationId?: V83OperationId;
  readonly modelContextWindowTokens?: number;
  readonly toolSchemaTokens?: number;
  readonly structuredSchemaTokens?: number;
  readonly temperature?: number;
  readonly timeoutMs?: number;
  /** Canonical monotonic HTTP-entry execution envelope shared across primary & backup (F08 / F13). */
  readonly executionEnvelope?: ExecutionEnvelope;
  /** Target routing tier selected by adaptive difficulty_risk decider (PR 3). */
  readonly requestedTier?: 'affordable' | 'premium';
  /** Permits a single atomic pre-dispatch downgrade from premium to affordable before any claim (F03). */
  readonly allowPreDispatchDowngrade?: boolean;
  /** Zero-PII escalation reason code for attribution telemetry (A11). */
  readonly escalationReason?: string | null;
  readonly maxResponseBytes?: number;
  readonly elapsedSecondsBeforeGeneration?: number;
  readonly plansPerRound?: readonly number[];
  readonly newSubquestions?: number;
  /**
   * Live Fence 1 pre-disclosure authorization callback invoked immediately BEFORE
   * BOTH primary AND backup provider dispatches (PR A3 — Audit #1 Finding #5).
   */
  readonly authorizePreDisclosure?: (
    attemptRole: 'primary' | 'backup',
  ) => Promise<{ readonly authorized: boolean; readonly reason?: string }>;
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
      readonly verifyMs?: number;
      readonly routeTier?: 'local' | 'affordable' | 'premium';
      readonly escalated?: boolean;
      readonly escalationReason?: string | null;
      readonly downgradedFromPremium?: boolean;
    }
  | {
      readonly mode: 'fallback_excerpts_only';
      readonly reason: string;
      readonly route: MvpRouteName | RouteName;
      readonly usedBackup: boolean;
      readonly fallbackSpans: readonly CanonicalEvidenceSpan[];
      readonly verification?: AcademicVerificationReport;
      readonly attempts: readonly AttemptTelemetry[];
      readonly verifyMs?: number;
      readonly endpointId?: string | null;
      readonly routeTier?: 'local' | 'affordable' | 'premium';
      readonly escalated?: boolean;
      readonly escalationReason?: string | null;
      readonly downgradedFromPremium?: boolean;
      readonly authorizationRevoked?: boolean;
      readonly authorizationRevokedReason?: string;
    }
  | {
      readonly mode: 'no_evidence';
      readonly reason: string;
      readonly route: MvpRouteName | RouteName;
      readonly usedBackup: false;
      readonly fallbackSpans: readonly [];
      readonly attempts: readonly [];
    };

export const DEFAULT_PREFERENCES: TutorPreferences = {
  language: 'fr',
  depth: 'standard',
  courseFirst: true,
};
export const DEFAULT_MAX_PROMPT_CHARS = 24_000;
export const DEFAULT_MAX_PACK_CHARS = 12_000;
export const DEFAULT_MAX_OUTPUT_TOKENS = 800;
export const MAX_ALLOWED_OUTPUT_TOKENS = 1200;
export const MVP_GENERATION_ROUTES = new Set<string>(['discovery', 'standard']);
export const FORBIDDEN_MODEL_SLUG_RE =
  /\s|^(?:openrouter\/(?:free|auto))(?::|$)|:(?:free|online|nitro|floor|exacto|extended|batch|tee)(?::|$)/i;
export const VISIBLE_ASCII_KEY_RE = /^[\x21-\x7e]{1,512}$/;

export function estimatePromptTokens(totalChars: number): number {
  return Math.min(200_000, Math.max(64, Math.ceil(totalChars / 3) + 64));
}

export interface TokenBudgetReconciliationInput {
  readonly promptText: string;
  readonly operationId?: V83OperationId;
  readonly maxOutputTokens: number;
  readonly modelContextWindowTokens?: number;
  readonly toolSchemaTokens?: number;
  readonly structuredSchemaTokens?: number;
  readonly providerFramingTokens?: number;
}

export interface TokenBudgetReconciliationResult {
  readonly allowed: boolean;
  readonly reason: 'ok' | 'operation_input_token_budget_exceeded' | 'model_context_window_exceeded';
  readonly estPromptTokens: number;
  readonly overheadTokens: number;
  readonly totalInputTokens: number;
  readonly effectiveMaxInputTokens: number;
  readonly modelContextWindowTokens: number;
  readonly charsPerTokenUsed: number;
}

const UTF8_ENCODER = new TextEncoder();

/**
 * Estimates prompt tokens conservatively based on UTF-8 byte length, all non-ASCII
 * scripts (CJK, emoji, Arabic, Cyrillic, Greek, Unicode math), and ASCII punctuation/symbols.
 * Plain Latin prose stays near ~3.0 chars/token while dense non-Latin/symbol/LaTeX/JSON
 * payloads are strictly bounded at >= ceil(utf8Bytes / 2) to prevent BPE underestimation (#29).
 */
export function estimateMultilingualPromptTokens(promptText: string): {
  readonly tokens: number;
  readonly charsPerToken: number;
} {
  const len = promptText.length;
  if (len === 0) return { tokens: 0, charsPerToken: 3.0 };

  let asciiAlphaNumSpace = 0;
  let asciiSymbols = 0;
  let nonAsciiChars = 0;
  for (let i = 0; i < len; i += 1) {
    const code = promptText.charCodeAt(i);
    if (code > 0x7f) {
      nonAsciiChars += 1;
    } else if (
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a) ||
      code === 0x20 ||
      code === 0x0a ||
      code === 0x0d ||
      code === 0x09
    ) {
      asciiAlphaNumSpace += 1;
    } else {
      asciiSymbols += 1;
    }
  }

  const utf8Bytes = UTF8_ENCODER.encode(promptText).length;
  const nonAsciiUtf8Bytes = Math.max(0, utf8Bytes - (asciiAlphaNumSpace + asciiSymbols));
  const weightedTokens = Math.ceil(
    asciiAlphaNumSpace / 3.0 + asciiSymbols / 1.5 + nonAsciiUtf8Bytes / 2.0,
  );
  const denseRatio = (nonAsciiChars + asciiSymbols) / len;
  const byteFloorTokens = denseRatio >= 0.15 ? Math.ceil(utf8Bytes / 2) : 0;
  const tokens = Math.min(200_000, Math.max(weightedTokens, byteFloorTokens));
  const charsPerToken = Math.max(0.5, Number((len / Math.max(1, tokens)).toFixed(2)));
  return {
    tokens,
    charsPerToken,
  };
}

/**
 * P1-03: Reconciles compiled prompt characters against operation maxInputTokens,
 * tool/schema/provider framing overhead, and model context window minus reserved output tokens.
 */
export function reconcilePromptTokenBudget(
  input: TokenBudgetReconciliationInput,
): TokenBudgetReconciliationResult {
  const opSpec = input.operationId ? V83_PREPROMPT_REGISTRY[input.operationId] : null;
  const opMaxInput = opSpec ? opSpec.limits.maxInputTokens : 8000;
  const modelWindow = Math.max(1024, Math.trunc(input.modelContextWindowTokens ?? 32_768));
  const reservedOutput = Math.max(1, Math.trunc(input.maxOutputTokens));
  const toolTokens = Math.max(0, Math.trunc(input.toolSchemaTokens ?? (opSpec ? opSpec.allowedTools.length * 140 : 0)));
  const schemaTokens = Math.max(0, Math.trunc(input.structuredSchemaTokens ?? 0));
  const framingTokens = Math.max(0, Math.trunc(input.providerFramingTokens ?? 96));
  const overheadTokens = toolTokens + schemaTokens + framingTokens;

  const { tokens: estPromptTokens, charsPerToken } = estimateMultilingualPromptTokens(input.promptText);
  const totalInputTokens = estPromptTokens + overheadTokens;
  const maxByWindow = Math.max(0, modelWindow - reservedOutput);
  const effectiveMaxInputTokens = Math.min(opMaxInput, maxByWindow);

  if (totalInputTokens > maxByWindow) {
    return {
      allowed: false,
      reason: 'model_context_window_exceeded',
      estPromptTokens,
      overheadTokens,
      totalInputTokens,
      effectiveMaxInputTokens,
      modelContextWindowTokens: modelWindow,
      charsPerTokenUsed: charsPerToken,
    };
  }
  if (totalInputTokens > opMaxInput) {
    return {
      allowed: false,
      reason: 'operation_input_token_budget_exceeded',
      estPromptTokens,
      overheadTokens,
      totalInputTokens,
      effectiveMaxInputTokens,
      modelContextWindowTokens: modelWindow,
      charsPerTokenUsed: charsPerToken,
    };
  }
  return {
    allowed: true,
    reason: 'ok',
    estPromptTokens,
    overheadTokens,
    totalInputTokens,
    effectiveMaxInputTokens,
    modelContextWindowTokens: modelWindow,
    charsPerTokenUsed: charsPerToken,
  };
}

export function makeAttemptIdempotencyKey(
  baseKey: string,
  suffix: ':primary' | ':backup' | ':downgrade_primary' | ':downgrade_backup',
): string | null {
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

export function toTelemetry(
  role: 'primary' | 'backup',
  endpoint: EndpointApprovalRecord,
  result: DispatchTutorResult,
): AttemptTelemetry {
  const timingsOpt = result.timings ? { timings: result.timings } : {};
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
        ...(result.settledMicroUsd !== undefined ? { settledMicroUsd: result.settledMicroUsd } : {}),
        ...(result.finishReason !== undefined ? { finishReason: result.finishReason } : {}),
        ...(result.rawModelOutput !== undefined ? { rawModelOutput: result.rawModelOutput } : {}),
        ...(result.cachedInputTokens !== undefined ? { cachedInputTokens: result.cachedInputTokens } : {}),
        ...(result.reasoningOutputTokens !== undefined ? { reasoningOutputTokens: result.reasoningOutputTokens } : {}),
        ...(result.servedModelRevision !== undefined ? { servedModelRevision: result.servedModelRevision } : {}),
        ...(result.servedProvider !== undefined ? { servedProvider: result.servedProvider } : {}),
        reason: null,
        ...timingsOpt,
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
        ...(result.settledMicroUsd !== undefined ? { settledMicroUsd: result.settledMicroUsd } : {}),
        ...(result.finishReason !== undefined ? { finishReason: result.finishReason } : {}),
        ...(result.rawModelOutput !== undefined ? { rawModelOutput: result.rawModelOutput } : {}),
        ...(result.cachedInputTokens !== undefined ? { cachedInputTokens: result.cachedInputTokens } : {}),
        ...(result.reasoningOutputTokens !== undefined ? { reasoningOutputTokens: result.reasoningOutputTokens } : {}),
        ...(result.servedModelRevision !== undefined ? { servedModelRevision: result.servedModelRevision } : {}),
        ...(result.servedProvider !== undefined ? { servedProvider: result.servedProvider } : {}),
        reason: result.reason,
        ...timingsOpt,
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
        ...timingsOpt,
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
        ...timingsOpt,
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
        ...(result.status === 'denied' && result.ledgerState ? { ledgerState: result.ledgerState } : {}),
        ...timingsOpt,
      };
  }
}

export function resolveCanonicalSpans(
  input: ExecuteRoutedTutorInput,
  maxEvidenceSpans: number,
  maxSerializedCharsOverride?: number,
): { readonly spans: readonly CanonicalEvidenceSpan[]; readonly complete: boolean } {
  if (input.packInput) {
    const packed = packEvidence(input.packInput.candidates, {
      allowedScope: input.packInput.allowedScope,
      maxSpans: maxEvidenceSpans,
      maxChars: input.packInput.maxChars ?? DEFAULT_MAX_PACK_CHARS,
      ...(typeof maxSerializedCharsOverride === 'number' && Number.isSafeInteger(maxSerializedCharsOverride) && maxSerializedCharsOverride >= 1
        ? { maxSerializedChars: maxSerializedCharsOverride }
        : {}),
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

export function finalizeAcademicVerification(args: {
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
  readonly groundingMode?: 'course_grounded' | 'general_no_evidence';
}): Exclude<RoutedTutorResult, { readonly mode: 'no_evidence' }> {
  const verifyStart = performance.now();
  let verification: AcademicVerificationReport;
  try {
    verification = verifyAcademicAnswer(args.dispatchResult.projection, args.canonicalSpans, {
      courseFirst: args.courseFirst,
      question: args.question,
      groundingMode: args.groundingMode,
    });
  } catch {
    const verifyMs = Math.max(0, Math.round((performance.now() - verifyStart) * 100) / 100);
    return {
      mode: 'fallback_excerpts_only',
      reason: 'academic_verification_error',
      route: args.route,
      usedBackup: args.usedBackup,
      fallbackSpans: args.canonicalSpans,
      attempts: args.attempts,
      verifyMs,
    };
  }
  const verifyMs = Math.max(0, Math.round((performance.now() - verifyStart) * 100) / 100);

  if (!verification.passed || verification.status === 'validation_failed') {
    return {
      mode: 'fallback_excerpts_only',
      reason: `academic_verification_failed:${verification.failureCode ?? 'unknown'}`,
      route: args.route,
      usedBackup: args.usedBackup,
      fallbackSpans: args.canonicalSpans,
      verification,
      attempts: args.attempts,
      verifyMs,
    };
  }

  const verifiedProjection: ValidatedTutorProjection = {
    status: verification.status,
    blocks: verification.verifiedBlocks,
    rejectedBlockCount: verification.rejectedBlockCount,
    ...(args.dispatchResult.projection.reason ? { reason: args.dispatchResult.projection.reason } : {}),
    ...(args.dispatchResult.projection.truncated ? { truncated: true } : {}),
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
    verifyMs,
  };
}

export function formatDispatchFailureReason(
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
