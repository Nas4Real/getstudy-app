import type { CanonicalEvidenceSpan } from '../packing.ts';
import type { ImmutableMicroSpanIndex } from '../micro-spans.ts';
import { normalizeAndValidateV2Draft } from '../semantic-normalizer.ts';
import { validateTutorDraft } from '../tutor-output.ts';
import {
  parseStrictSingleJsonEnvelope,
  salvageTruncatedV2Sections,
  type TruncationSalvagePolicyInput,
} from './local-json-repair.ts';
import { adaptStrictProviderTutorDraft } from './structured-schema.ts';
import type { TutorSchemaVersion } from './structured-schema-v2.ts';
import {
  UNBILLED_HTTP_STATUSES,
  isTrimmedNonEmpty,
  isValidPgNonNegativeInt,
  type BilledOpenRouterReceipt,
  type DispatchTutorResult,
  type InterpretedOpenRouterResponse,
  type OpenRouterTransport,
  type OpenRouterTransportOutcome,
  type OpenRouterTransportRequest,
} from './types.ts';
import {
  parseDecimalUsdToMicroUsd,
  parseRetryAfterHeader,
  readBoundedResponseText,
} from './protocol.ts';

export function stripMarkdownJsonFence(raw: string): string {
  // Strictly O(N) linear-time fence stripping with zero regex backtracking (#24).
  const trimmed = raw.trim();
  if (!trimmed.startsWith('```') || !trimmed.endsWith('```') || trimmed.length < 7) {
    return trimmed;
  }
  const firstNewline = trimmed.indexOf('\n');
  if (firstNewline === -1) return trimmed;
  const header = trimmed.slice(3, firstNewline).replace(/\r$/, '').trim().toLowerCase();
  if (header !== '' && header !== 'json') return trimmed;
  const lastNewline = trimmed.lastIndexOf('\n');
  if (lastNewline <= firstNewline) return trimmed;
  const footer = trimmed.slice(lastNewline + 1).trim();
  if (footer !== '```') return trimmed;
  return trimmed.slice(firstNewline + 1, lastNewline).replace(/\r$/, '').trim();
}

export const fetchOpenRouterTransport: OpenRouterTransport = {
  async sendChatCompletion(req: OpenRouterTransportRequest): Promise<OpenRouterTransportOutcome> {
    let response: Response;
    try {
      response = await fetch(`${req.origin}/api/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${req.apiKey}`,
        },
        body: req.serializedBody,
        redirect: 'error',
        cache: 'no-store',
        signal: req.signal,
      });
    } catch {
      return { kind: 'transport_error' };
    }

    const retryAfterSec = parseRetryAfterHeader(response.headers.get('retry-after'), req.nowMs);
    // Inspect non-200 status BEFORE reading body so oversized error pages never quarantine healthy 429/503 responses.
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      return { kind: 'http_non_200', httpStatus: response.status, retryAfterSec };
    }

    try {
      const bodyText = await readBoundedResponseText(response, req.maxResponseBytes);
      return { kind: 'http_200', bodyText, retryAfterSec };
    } catch {
      return { kind: 'body_read_error', retryAfterSec };
    }
  },
};

function interpretHttp200ErrorEnvelope(
  parsed: Record<string, unknown>,
  retryAfterSec: number | null,
): InterpretedOpenRouterResponse {
  const errCode =
    typeof parsed.error === 'object' && !Array.isArray(parsed.error)
      ? (parsed.error as { code?: unknown }).code
      : undefined;
  const hasPotentialBilling =
    (parsed.usage !== undefined && parsed.usage !== null) ||
    (parsed.id !== undefined && parsed.id !== null);
  const isExactUnbilledCode =
    typeof errCode === 'number' &&
    Number.isInteger(errCode) &&
    UNBILLED_HTTP_STATUSES.has(errCode);

  if (hasPotentialBilling || !isExactUnbilledCode) {
    const recordedStatus =
      typeof errCode === 'number' && Number.isInteger(errCode) && errCode >= 100 && errCode <= 599
        ? errCode
        : 200;
    return {
      kind: 'uncertain',
      reason: hasPotentialBilling
        ? 'error_envelope_with_potential_billing'
        : 'ambiguous_200_error_envelope',
      httpStatus: recordedStatus,
      retryAfterSec,
    };
  }
  return {
    kind: 'failed_unbilled',
    httpStatus: errCode,
    retryAfterSec,
  };
}

function extractBilledReceipt(
  parsed: Record<string, unknown>,
  expectedModelRevision: string,
  expectedProvider?: string,
): BilledOpenRouterReceipt | null {
  const generationId = parsed.id;
  const usage = parsed.usage as Record<string, unknown> | undefined;
  const promptTokens = usage?.prompt_tokens;
  const completionTokens = usage?.completion_tokens;
  if (
    !isTrimmedNonEmpty(generationId, 160) ||
    !isValidPgNonNegativeInt(promptTokens) ||
    !isValidPgNonNegativeInt(completionTokens)
  ) {
    return null;
  }

  let reportedMicroUsd: bigint | null = null;
  if (usage?.cost !== undefined && usage?.cost !== null) {
    try {
      reportedMicroUsd = parseDecimalUsdToMicroUsd(usage.cost);
    } catch {
      reportedMicroUsd = null;
    }
  }

  const servedModelRevision =
    typeof parsed.model === 'string' && parsed.model.trim().length > 0 && parsed.model.trim().length <= 160
      ? parsed.model.trim()
      : null;
  const rawProvider = typeof parsed.provider === 'string' ? parsed.provider.trim() : '';
  const servedProvider = rawProvider.length > 0 ? rawProvider.slice(0, 120) : null;
  const normalizedExpectedProvider =
    typeof expectedProvider === 'string' && expectedProvider.trim().length > 0
      ? expectedProvider.trim().toLowerCase()
      : null;
  const providerDrift = Boolean(
    rawProvider.length > 0 && normalizedExpectedProvider && rawProvider.toLowerCase() !== normalizedExpectedProvider,
  );
  const promptDetails =
    usage?.prompt_tokens_details && typeof usage.prompt_tokens_details === 'object'
      ? (usage.prompt_tokens_details as Record<string, unknown>)
      : null;
  const completionDetails =
    usage?.completion_tokens_details && typeof usage.completion_tokens_details === 'object'
      ? (usage.completion_tokens_details as Record<string, unknown>)
      : null;
  const cachedInputTokens = isValidPgNonNegativeInt(promptDetails?.cached_tokens)
    ? promptDetails.cached_tokens
    : null;
  const reasoningOutputTokens = isValidPgNonNegativeInt(completionDetails?.reasoning_tokens)
    ? completionDetails.reasoning_tokens
    : null;

  return {
    generationId,
    inputTokens: promptTokens,
    outputTokens: completionTokens,
    reportedMicroUsd,
    servedModelRevision,
    servedProvider,
    cachedInputTokens,
    reasoningOutputTokens,
    modelRevisionDrift: Boolean(servedModelRevision && servedModelRevision !== expectedModelRevision),
    providerDrift,
    suspiciousZeroCost: reportedMicroUsd === 0n && promptTokens + completionTokens > 0,
  };
}

/**
 * Pure, deterministic interpreter from raw transport outcome to ledger-settlement category
 * (`uncertain`, `failed_unbilled`, or `billed` with extracted receipt telemetry).
 */
export function interpretOpenRouterTransportOutcome(
  outcome: OpenRouterTransportOutcome,
  expectedModelRevision: string,
  expectedProvider?: string,
): InterpretedOpenRouterResponse {
  if (outcome.kind === 'transport_error') {
    return {
      kind: 'uncertain',
      reason: 'transport_timeout_or_uncertain_outcome',
      httpStatus: null,
      retryAfterSec: null,
    };
  }
  if (outcome.kind === 'http_non_200') {
    if (!UNBILLED_HTTP_STATUSES.has(outcome.httpStatus)) {
      return {
        kind: 'uncertain',
        reason: `ambiguous_http_${outcome.httpStatus}`,
        httpStatus: outcome.httpStatus,
        retryAfterSec: outcome.retryAfterSec,
      };
    }
    return {
      kind: 'failed_unbilled',
      httpStatus: outcome.httpStatus,
      retryAfterSec: outcome.retryAfterSec,
    };
  }
  if (outcome.kind === 'body_read_error') {
    return {
      kind: 'uncertain',
      reason: 'oversized_or_unreadable_200_body',
      httpStatus: 200,
      retryAfterSec: outcome.retryAfterSec,
    };
  }

  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(outcome.bodyText);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('not_object');
    }
    parsed = raw as Record<string, unknown>;
  } catch {
    return {
      kind: 'uncertain',
      reason: 'malformed_200_envelope',
      httpStatus: 200,
      retryAfterSec: outcome.retryAfterSec,
    };
  }

  if (parsed.error !== undefined && parsed.error !== null) {
    return interpretHttp200ErrorEnvelope(parsed, outcome.retryAfterSec);
  }

  const receipt = extractBilledReceipt(parsed, expectedModelRevision, expectedProvider);
  if (!receipt) {
    return {
      kind: 'uncertain',
      reason: 'missing_generation_id_or_usage',
      httpStatus: 200,
      retryAfterSec: outcome.retryAfterSec,
    };
  }
  return { kind: 'billed', parsed, receipt };
}

/**
 * Pure validation of a billed HTTP 200 completion choice against canonical packed spans.
 */
export function validateBilledTutorChoice(
  parsed: Record<string, unknown>,
  receipt: BilledOpenRouterReceipt,
  canonicalSpans: readonly CanonicalEvidenceSpan[],
  options: {
    readonly useStrictSchema?: boolean;
    readonly schemaVersion?: TutorSchemaVersion;
    readonly microSpanIndex?: ImmutableMicroSpanIndex | null;
    readonly salvagePolicy?: Omit<TruncationSalvagePolicyInput, 'finishReason'>;
    readonly groundingMode?: 'course_grounded' | 'general_no_evidence';
  } = {},
): DispatchTutorResult {
  const baseFallback = {
    status: 'fallback_excerpts_only' as const,
    generationId: receipt.generationId,
    fallbackSpans: canonicalSpans,
    settledInputTokens: receipt.inputTokens,
    settledOutputTokens: receipt.outputTokens,
    reportedMicroUsd: receipt.reportedMicroUsd,
  };

  const choices = parsed.choices;
  const firstChoice = Array.isArray(choices) && choices[0] && typeof choices[0] === 'object'
    ? (choices[0] as Record<string, unknown>)
    : null;
  const finishReason = firstChoice?.finish_reason;
  const message = firstChoice?.message && typeof firstChoice.message === 'object'
    ? (firstChoice.message as Record<string, unknown>)
    : null;
  const content = message?.content;
  const isV2 = options.schemaVersion === 'v2';
  const groundingMode = options.groundingMode ?? 'course_grounded';
  const diagMeta = {
    finishReason: typeof finishReason === 'string' ? finishReason.slice(0, 64) : null,
    rawModelOutput: typeof content === 'string' ? content.slice(0, 24_000) : null,
    cachedInputTokens: receipt.cachedInputTokens,
    reasoningOutputTokens: receipt.reasoningOutputTokens,
    servedModelRevision: receipt.servedModelRevision,
    servedProvider: receipt.servedProvider,
  };
  const enrichedFallback = { ...baseFallback, ...diagMeta };

  if (finishReason !== 'stop') {
    const isEmptyContent = typeof content !== 'string' || content.trim().length === 0;
    const reasoningStarved = finishReason === 'length' && isEmptyContent;

    // Q5 / F07: Bounded educationally-safe prefix salvage ONLY on v2 `finish_reason === 'length'`
    // when explicitly permitted by policy (never salvages incomplete math proofs/code/refusals).
    if (isV2 && finishReason === 'length' && !isEmptyContent) {
      const salvaged = salvageTruncatedV2Sections(content, {
        finishReason,
        ...options.salvagePolicy,
      });
      if (salvaged.ok) {
        const projection = normalizeAndValidateV2Draft(
          { status: salvaged.status, reason: null, sections: salvaged.sections },
          {
            microSpanIndex: options.microSpanIndex ?? null,
            groundingMode,
            truncated: true,
          },
        );
        if (projection.status !== 'validation_failed') {
          return {
            status: projection.status,
            generationId: receipt.generationId,
            projection,
            settledInputTokens: receipt.inputTokens,
            settledOutputTokens: receipt.outputTokens,
            reportedMicroUsd: receipt.reportedMicroUsd,
            ...diagMeta,
          };
        }
      }
    }

    return {
      ...enrichedFallback,
      reason:
        finishReason === 'length'
          ? 'truncated_output'
          : `incomplete_finish_reason:${typeof finishReason === 'string' && finishReason.length > 0 ? finishReason : 'missing'}`,
      ...(reasoningStarved ? { reasoningStarved: true } : {}),
    };
  }

  if (typeof content !== 'string' || content.trim().length === 0) {
    return { ...enrichedFallback, reason: 'empty_model_content' };
  }

  if (isV2) {
    // F06: Unambiguous single-envelope strict parser (rejects duplicate keys, multi-object ambiguity, leading prose).
    const parsedV2 = parseStrictSingleJsonEnvelope(content);
    if (!parsedV2.ok) {
      return { ...enrichedFallback, reason: 'invalid_model_json' };
    }
    const projection = normalizeAndValidateV2Draft(parsedV2.value, {
      microSpanIndex: options.microSpanIndex ?? null,
      groundingMode,
    });
    if (projection.status === 'validation_failed') {
      return { ...enrichedFallback, reason: projection.reason ?? 'draft_validation_failed' };
    }
    return {
      status: projection.status,
      generationId: receipt.generationId,
      projection,
      settledInputTokens: receipt.inputTokens,
      settledOutputTokens: receipt.outputTokens,
      reportedMicroUsd: receipt.reportedMicroUsd,
      ...diagMeta,
    };
  }

  const jsonText = stripMarkdownJsonFence(content);

  let draftJson: unknown;
  try {
    draftJson = JSON.parse(jsonText);
  } catch {
    return { ...enrichedFallback, reason: 'invalid_model_json' };
  }
  if (!draftJson || typeof draftJson !== 'object' || Array.isArray(draftJson)) {
    return { ...enrichedFallback, reason: 'invalid_model_json' };
  }

  const adaptedDraft = options.useStrictSchema
    ? adaptStrictProviderTutorDraft(draftJson)
    : draftJson;
  const projection = validateTutorDraft(adaptedDraft, {
    canonicalSpans,
    groundingMode,
  });
  if (projection.status === 'validation_failed') {
    return { ...enrichedFallback, reason: projection.reason ?? 'draft_validation_failed' };
  }

  return {
    status: projection.status,
    generationId: receipt.generationId,
    projection,
    settledInputTokens: receipt.inputTokens,
    settledOutputTokens: receipt.outputTokens,
    reportedMicroUsd: receipt.reportedMicroUsd,
    ...diagMeta,
  };
}
