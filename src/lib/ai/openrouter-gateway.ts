import { computeReserveMicroUsd, validateRouteEnvelope } from './gateway-policy.ts';
import { validateSpan, type CanonicalEvidenceSpan } from './packing.ts';
import { logServerEvent } from '../observability.ts';
import {
  API_KEY_VISIBLE_ASCII_RE,
  DEFAULT_MAX_RESPONSE_BYTES,
  DEFAULT_TIMEOUT_MS,
  DESIGNATED_BACKUP_STATUSES,
  MAX_ALLOWED_RESPONSE_BYTES,
  MAX_ALLOWED_TIMEOUT_MS,
  MIN_ALLOWED_RESPONSE_BYTES,
  MIN_ALLOWED_TIMEOUT_MS,
  OpenRouterGatewayError,
  isTrimmedNonEmpty,
  isValidPgNonNegativeInt,
  type BilledOpenRouterReceipt,
  type BuiltOpenRouterRequest,
  type DispatchTutorInput,
  type DispatchTutorResult,
  type InterpretedOpenRouterResponse,
  type LedgerPort,
  type LedgerReserveInput,
  type LedgerSettleInput,
  type MultimodalImageAttachment,
  type OpenRouterGenerationReceipt,
  type OpenRouterOriginOptions,
  type OpenRouterReasoningControl,
  type OpenRouterRequestInput,
  type OpenRouterTransport,
  type OpenRouterTransportOutcome,
  type OpenRouterTransportRequest,
  type OpenRouterUserMessageContent,
} from './gateway/types.ts';
import type { ImmutableMicroSpanIndex } from './micro-spans.ts';
import type { TruncationSalvagePolicyInput } from './gateway/local-json-repair.ts';
import type { TutorSchemaVersion } from './gateway/structured-schema-v2.ts';
import {
  buildOpenRouterTutorRequest,
  parseDecimalUsdToMicroUsd,
  parseOpenRouterGenerationReceipt,
  settleLedgerOrFail,
  validateOpenRouterOrigin,
} from './gateway/protocol.ts';
import {
  fetchOpenRouterTransport,
  interpretOpenRouterTransportOutcome,
  validateBilledTutorChoice,
} from './gateway/transport.ts';

export {
  OpenRouterGatewayError,
  buildOpenRouterTutorRequest,
  fetchOpenRouterTransport,
  interpretOpenRouterTransportOutcome,
  parseDecimalUsdToMicroUsd,
  parseOpenRouterGenerationReceipt,
  validateBilledTutorChoice,
  validateOpenRouterOrigin,
  type BilledOpenRouterReceipt,
  type BuiltOpenRouterRequest,
  type DispatchTutorInput,
  type DispatchTutorResult,
  type InterpretedOpenRouterResponse,
  type LedgerPort,
  type LedgerReserveInput,
  type LedgerSettleInput,
  type MultimodalImageAttachment,
  type OpenRouterGenerationReceipt,
  type OpenRouterOriginOptions,
  type OpenRouterReasoningControl,
  type OpenRouterRequestInput,
  type OpenRouterTransport,
  type OpenRouterTransportOutcome,
  type OpenRouterTransportRequest,
  type OpenRouterUserMessageContent,
};

function validateDispatchPreconditions(input: DispatchTutorInput): {
  readonly origin: string;
  readonly built: BuiltOpenRouterRequest;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
} {
  if (typeof input.apiKey !== 'string' || !API_KEY_VISIBLE_ASCII_RE.test(input.apiKey)) {
    throw new OpenRouterGatewayError('apiKey must be 1..512 visible ASCII characters without whitespace or control chars');
  }
  if (
    !input.actor ||
    !isTrimmedNonEmpty(input.actor.userId, 160) ||
    !isTrimmedNonEmpty(input.actor.periodKey, 32) ||
    !isTrimmedNonEmpty(input.actor.idempotencyKey, 160)
  ) {
    throw new OpenRouterGatewayError('actor userId, periodKey, and idempotencyKey are required');
  }
  if (!isValidPgNonNegativeInt(input.estInputTokens)) {
    throw new OpenRouterGatewayError('estInputTokens must be a non-negative 32-bit integer');
  }
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < MIN_ALLOWED_TIMEOUT_MS || timeoutMs > MAX_ALLOWED_TIMEOUT_MS) {
    throw new OpenRouterGatewayError(
      `timeoutMs must be an integer between ${MIN_ALLOWED_TIMEOUT_MS} and ${MAX_ALLOWED_TIMEOUT_MS}`,
    );
  }
  const maxResponseBytes = input.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  if (
    !Number.isSafeInteger(maxResponseBytes) ||
    maxResponseBytes < MIN_ALLOWED_RESPONSE_BYTES ||
    maxResponseBytes > MAX_ALLOWED_RESPONSE_BYTES
  ) {
    throw new OpenRouterGatewayError(
      `maxResponseBytes must be an integer between ${MIN_ALLOWED_RESPONSE_BYTES} and ${MAX_ALLOWED_RESPONSE_BYTES}`,
    );
  }
  if (!Array.isArray(input.canonicalSpans)) {
    throw new OpenRouterGatewayError('canonicalSpans must be an array');
  }
  const seenSpanIds = new Set<string>();
  for (const span of input.canonicalSpans) {
    try {
      validateSpan(span);
    } catch (err) {
      throw new OpenRouterGatewayError(
        `invalid canonicalSpan: ${err instanceof Error ? err.message : 'validation_failed'}`,
      );
    }
    if (seenSpanIds.has(span.id)) {
      throw new OpenRouterGatewayError(`duplicate canonicalSpan id: ${span.id}`);
    }
    seenSpanIds.add(span.id);
  }
  const origin = validateOpenRouterOrigin(input.origin, { allowLoopbackMock: input.allowLoopbackMock });
  const built = buildOpenRouterTutorRequest({
    endpoint: input.endpoint,
    compiledPrompt: input.compiledPrompt,
    maxOutputTokens: input.maxOutputTokens,
    temperature: input.temperature,
    images: input.images,
    reasoning: input.reasoning,
    useStrictSchema: input.useStrictSchema,
    schemaVersion: input.schemaVersion,
    now: input.now,
  });
  return { origin, built, timeoutMs, maxResponseBytes };
}

async function settleCancelledBeforeNetwork(
  ledger: LedgerPort,
  attemptId: string,
): Promise<DispatchTutorResult> {
  const settled = await settleLedgerOrFail(ledger, {
    attemptId,
    receiptId: null,
    inputTokens: 0,
    outputTokens: 0,
    outcome: 'failed_unbilled',
    httpStatus: null,
    retryAfterSec: null,
  });
  if (!settled.ok) {
    return {
      status: 'uncertain_quarantined',
      reason: `ledger_settle_failed:${settled.error}`,
      backupEligible: false,
    };
  }
  return { status: 'denied', reason: 'aborted_before_dispatch', backupEligible: false };
}

async function settleInterpretedOutcome(
  ledger: LedgerPort,
  attemptId: string,
  interpreted: InterpretedOpenRouterResponse,
  canonicalSpans: readonly CanonicalEvidenceSpan[],
  useStrictSchema = false,
  groundingMode: 'course_grounded' | 'general_no_evidence' = 'course_grounded',
  schemaVersion: TutorSchemaVersion = 'v1',
  microSpanIndex: ImmutableMicroSpanIndex | null = null,
  salvagePolicy?: Omit<TruncationSalvagePolicyInput, 'finishReason'>,
): Promise<DispatchTutorResult> {
  if (interpreted.kind === 'uncertain') {
    if (interpreted.httpStatus === 200) {
      logServerEvent({
        level: 'error',
        scope: 'ai.gateway',
        event: 'provider_billing_corrupt',
        status: 200,
        outcome: 'error',
        errorCode: interpreted.reason,
        correlationId: attemptId,
      });
    }
    const settled = await settleLedgerOrFail(ledger, {
      attemptId,
      receiptId: null,
      inputTokens: 0,
      outputTokens: 0,
      outcome: 'uncertain',
      httpStatus: interpreted.httpStatus,
      retryAfterSec: interpreted.retryAfterSec,
    });
    return {
      status: 'uncertain_quarantined',
      reason: settled.ok ? interpreted.reason : `ledger_settle_failed:${settled.error}`,
      backupEligible: false,
    };
  }

  if (interpreted.kind === 'failed_unbilled') {
    const settled = await settleLedgerOrFail(ledger, {
      attemptId,
      receiptId: null,
      inputTokens: 0,
      outputTokens: 0,
      outcome: 'failed_unbilled',
      httpStatus: interpreted.httpStatus,
      retryAfterSec: interpreted.retryAfterSec,
    });
    if (!settled.ok) {
      return {
        status: 'uncertain_quarantined',
        reason: `ledger_settle_failed:${settled.error}`,
        backupEligible: false,
      };
    }
    if (interpreted.httpStatus === 429 || interpreted.retryAfterSec !== null) {
      return {
        status: 'rate_limited',
        httpStatus: interpreted.httpStatus,
        retryAfterSec: interpreted.retryAfterSec,
        backupEligible: false,
      };
    }
    return {
      status: 'provider_failed',
      httpStatus: interpreted.httpStatus,
      backupEligible: settled.backupAuthorized && DESIGNATED_BACKUP_STATUSES.has(interpreted.httpStatus),
    };
  }

  // ALWAYS settle billed tokens + receipt telemetry BEFORE validating model prose.
  const { receipt, parsed } = interpreted;
  const settled = await settleLedgerOrFail(ledger, {
    attemptId,
    receiptId: receipt.generationId,
    inputTokens: receipt.inputTokens,
    outputTokens: receipt.outputTokens,
    outcome: 'settled',
    httpStatus: 200,
    retryAfterSec: null,
    reportedMicroUsd: receipt.reportedMicroUsd,
    servedModelRevision: receipt.servedModelRevision,
    servedProvider: receipt.servedProvider ?? null,
    cachedInputTokens: receipt.cachedInputTokens,
    reasoningOutputTokens: receipt.reasoningOutputTokens,
    modelRevisionDrift: receipt.modelRevisionDrift,
    providerDrift: receipt.providerDrift === true,
    suspiciousZeroCost: receipt.suspiciousZeroCost,
  });
  if (!settled.ok) {
    return {
      status: 'uncertain_quarantined',
      reason: `ledger_settle_failed:${settled.error}`,
      backupEligible: false,
    };
  }
  if (receipt.providerDrift === true) {
    logServerEvent({
      level: 'warn',
      scope: 'ai.gateway',
      event: 'provider_zdr_drift',
      status: 200,
      outcome: 'denied',
      errorCode: 'provider_drift_blocked',
      correlationId: attemptId,
    });
    return {
      status: 'fallback_excerpts_only',
      reason: 'provider_drift_blocked',
      generationId: receipt.generationId,
      fallbackSpans: canonicalSpans,
      settledInputTokens: receipt.inputTokens,
      settledOutputTokens: receipt.outputTokens,
      reportedMicroUsd: receipt.reportedMicroUsd,
      ...(settled.settledMicroUsd !== null ? { settledMicroUsd: settled.settledMicroUsd } : {}),
    };
  }
  const choiceResult = validateBilledTutorChoice(parsed, receipt, canonicalSpans, {
    useStrictSchema,
    schemaVersion,
    microSpanIndex,
    salvagePolicy,
    groundingMode,
  });
  return {
    ...choiceResult,
    ...(settled.settledMicroUsd !== null ? { settledMicroUsd: settled.settledMicroUsd } : {}),
  };
}

export async function dispatchTutorViaOpenRouter(
  input: DispatchTutorInput,
): Promise<DispatchTutorResult> {
  const { origin, built, timeoutMs, maxResponseBytes } = validateDispatchPreconditions(input);

  if (input.signal?.aborted) {
    return { status: 'denied', reason: 'aborted_before_dispatch', backupEligible: false };
  }

  const estReserve = computeReserveMicroUsd(input.estInputTokens, input.maxOutputTokens, input.endpoint);
  const envCheck = validateRouteEnvelope(
    input.route,
    {
      elapsedSeconds:
        typeof input.elapsedSeconds === 'number' && Number.isFinite(input.elapsedSeconds) && input.elapsedSeconds >= 0
          ? input.elapsedSeconds
          : 0,
      plansPerRound: [1],
      newSubquestions: 0,
      remoteAttempts: 1,
      reservedMicroUsd: estReserve,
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
  if (!envCheck.ok) {
    return { status: 'denied', reason: envCheck.reason, backupEligible: false };
  }

  // 1. Atomic ledger reservation BEFORE any network call.
  const reserveStart = performance.now();
  const reserved = await input.ledger.reserve({
    userId: input.actor.userId,
    runId: input.actor.runId,
    jobId: input.actor.jobId ?? null,
    endpointId: input.endpoint.endpointId,
    capability: 'tutor',
    quotaGroup: 'student_pool',
    periodKey: input.actor.periodKey,
    payloadSha256: built.payloadSha256,
    idempotencyKey: input.actor.idempotencyKey,
    estInputTokens: input.estInputTokens,
    estOutputTokens: input.maxOutputTokens,
  });
  const reserveMs = Math.max(0, Math.round((performance.now() - reserveStart) * 100) / 100);
  if ('error' in reserved) {
    return { status: 'denied', reason: reserved.error, backupEligible: false, timings: { reserveMs } };
  }

  // 2. Claim remote dispatch once, separately from reservation.
  // Ownership is established ONLY by claim(); never settle before claim() so an aborted
  // idempotent replay cannot clobber another worker's live 'sending' or 'settled' attempt.
  const claimStart = performance.now();
  const claimed = await input.ledger.claim(reserved.attemptId, input.actor.userId);
  const claimMs = Math.max(0, Math.round((performance.now() - claimStart) * 100) / 100);
  if ('error' in claimed) {
    return {
      status: 'denied',
      reason: claimed.error,
      ...(claimed.state ? { ledgerState: claimed.state } : {}),
      backupEligible: false,
      timings: { reserveMs, claimMs },
    };
  }
  if (input.signal?.aborted) {
    const settleStart = performance.now();
    const cancelled = await settleCancelledBeforeNetwork(input.ledger, reserved.attemptId);
    const settleMs = Math.max(0, Math.round((performance.now() - settleStart) * 100) / 100);
    return { ...cancelled, timings: { reserveMs, claimMs, settleMs } };
  }

  // 3. Execute transport with bounded server timeout/body, then interpret & settle in one place.
  // Never propagate untrusted client request.signal into an already-claimed outbound provider call (#2):
  // once claimed, the provider call is bounded strictly by server timeoutMs so disconnects settle accurately.
  const signal = AbortSignal.timeout(timeoutMs);
  const transport = input.transport ?? fetchOpenRouterTransport;
  const providerStart = performance.now();
  let transportOutcome: OpenRouterTransportOutcome;
  try {
    transportOutcome = await transport.sendChatCompletion({
      origin,
      apiKey: input.apiKey,
      serializedBody: built.serializedBody,
      maxResponseBytes,
      signal,
      nowMs: input.now.getTime(),
    });
  } catch {
    transportOutcome = { kind: 'transport_error' };
  }
  const providerGenMs = Math.max(0, Math.round((performance.now() - providerStart) * 100) / 100);
  const interpreted = interpretOpenRouterTransportOutcome(
    transportOutcome,
    input.endpoint.modelRevision,
    input.endpoint.provider,
  );
  const settleStart = performance.now();
  const settledResult = await settleInterpretedOutcome(
    input.ledger,
    reserved.attemptId,
    interpreted,
    input.canonicalSpans,
    built.body.response_format.type === 'json_schema',
    input.groundingMode ?? 'course_grounded',
    input.schemaVersion ?? 'v1',
    input.microSpanIndex ?? null,
    input.salvagePolicy,
  );
  const settleMs = Math.max(0, Math.round((performance.now() - settleStart) * 100) / 100);
  return {
    ...settledResult,
    timings: { reserveMs, claimMs, providerGenMs, settleMs },
  };
}

