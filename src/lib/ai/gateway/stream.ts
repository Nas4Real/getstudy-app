/**
 * Stage 3 (Slice 3B.2 — C06, H08, H26):
 * Three-state-machine OpenRouter SSE stream consumer separating:
 *   1. Transport completion (incremental UTF-8, partial SSE frames, [DONE], mid-stream errors, wire cap 1 MiB)
 *   2. Candidate content accumulation (independent 64 KiB cap; once exceeded, stops buffering prose while
 *      continuing bounded drain up to maxWireBytes so authoritative trailing usage still arrives!)
 *   3. Financial billing receipt extraction (requires authoritative generationId + usage tokens; NEVER settles
 *      on finish_reason='stop' alone!).
 */
import { parseDecimalUsdToMicroUsd } from './protocol.ts';
import {
  isTrimmedNonEmpty,
  isValidPgNonNegativeInt,
  type BilledOpenRouterReceipt,
} from './types.ts';

export const DEFAULT_MAX_STREAM_WIRE_BYTES = 1_048_576; // 1 MiB wire cap
export const DEFAULT_MAX_ASSEMBLED_CONTENT_BYTES = 65_536; // 64 KiB candidate prose cap

export interface OpenRouterStreamMetrics {
  readonly wireBytesRead: number;
  readonly assembledContentBytes: number;
  readonly ttfProviderTokenMs: number | null;
  readonly ttUsageMs: number | null;
  readonly sawDoneSentinel: boolean;
  readonly contentCapExceeded: boolean;
}

export type OpenRouterStreamResult =
  | {
      readonly kind: 'billed';
      readonly receipt: BilledOpenRouterReceipt;
      readonly assembledContent: string | null;
      readonly finishReason: string | null;
      readonly contentCapExceeded: boolean;
      readonly midStreamError: string | null;
      readonly metrics: OpenRouterStreamMetrics;
    }
  | {
      readonly kind: 'uncertain';
      readonly reason: string;
      readonly httpStatus: number | null;
      readonly metrics: OpenRouterStreamMetrics;
    };

export interface ConsumeOpenRouterStreamOptions {
  readonly expectedModelRevision: string;
  readonly maxWireBytes?: number;
  readonly maxAssembledContentBytes?: number;
  readonly onFirstToken?: (elapsedMs: number) => void;
  readonly nowMs?: () => number;
}

function extractUsageReceipt(
  generationId: string | null,
  servedModel: string | null,
  usage: Record<string, unknown>,
  expectedModelRevision: string,
): BilledOpenRouterReceipt | null {
  const promptTokens = usage.prompt_tokens;
  const completionTokens = usage.completion_tokens;
  if (
    !isTrimmedNonEmpty(generationId, 160) ||
    !isValidPgNonNegativeInt(promptTokens) ||
    !isValidPgNonNegativeInt(completionTokens)
  ) {
    return null;
  }

  let reportedMicroUsd: bigint | null = null;
  if (usage.cost !== undefined && usage.cost !== null) {
    try {
      reportedMicroUsd = parseDecimalUsdToMicroUsd(usage.cost);
    } catch {
      reportedMicroUsd = null;
    }
  }

  const promptDetails =
    usage.prompt_tokens_details && typeof usage.prompt_tokens_details === 'object'
      ? (usage.prompt_tokens_details as Record<string, unknown>)
      : null;
  const completionDetails =
    usage.completion_tokens_details && typeof usage.completion_tokens_details === 'object'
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
    servedModelRevision: servedModel,
    cachedInputTokens,
    reasoningOutputTokens,
    modelRevisionDrift: Boolean(servedModel && servedModel !== expectedModelRevision),
    suspiciousZeroCost: reportedMicroUsd === 0n && promptTokens + completionTokens > 0,
  };
}

/**
 * Consumes an HTTP 200 `text/event-stream` OpenRouter chat completion body across arbitrary chunk
 * boundaries and fragmented UTF-8 sequences while enforcing independent wire (1 MiB) and
 * assembled-content (64 KiB) bounds with billing-preserving drain (H26).
 */
export async function consumeOpenRouterSseStream(
  body: ReadableStream<Uint8Array>,
  options: ConsumeOpenRouterStreamOptions,
): Promise<OpenRouterStreamResult> {
  const maxWireBytes = options.maxWireBytes ?? DEFAULT_MAX_STREAM_WIRE_BYTES;
  const maxContentBytes = options.maxAssembledContentBytes ?? DEFAULT_MAX_ASSEMBLED_CONTENT_BYTES;
  const nowMs = options.nowMs ?? (() => performance.now());
  const startedAtMs = nowMs();

  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const encoder = new TextEncoder();

  let wireBytesRead = 0;
  let assembledContentBytes = 0;
  let contentCapExceeded = false;
  let sawDoneSentinel = false;
  let ttfProviderTokenMs: number | null = null;
  let ttUsageMs: number | null = null;

  let generationId: string | null = null;
  let servedModel: string | null = null;
  let finishReason: string | null = null;
  let latestReceipt: BilledOpenRouterReceipt | null = null;
  let midStreamError: string | null = null;
  let contentChunks: string[] = [];

  let lineBuffer = '';
  let currentEventDataLines: string[] = [];

  const flushSseEvent = () => {
    if (currentEventDataLines.length === 0) return;
    const rawData = currentEventDataLines.join('\n').trim();
    currentEventDataLines = [];
    if (!rawData) return;

    if (rawData === '[DONE]') {
      sawDoneSentinel = true;
      return;
    }

    let parsed: Record<string, unknown>;
    try {
      const obj = JSON.parse(rawData);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        midStreamError = midStreamError ?? 'malformed_sse_json';
        return;
      }
      parsed = obj as Record<string, unknown>;
    } catch {
      midStreamError = midStreamError ?? 'malformed_sse_json';
      return;
    }

    if (isTrimmedNonEmpty(parsed.id, 160)) {
      generationId = parsed.id;
    }
    if (typeof parsed.model === 'string' && parsed.model.trim().length > 0 && parsed.model.trim().length <= 160) {
      servedModel = parsed.model.trim();
    }

    // Mid-stream error inside HTTP 200 SSE stream (C06): record error, stop retaining prose, keep draining for usage.
    if (parsed.error !== undefined && parsed.error !== null) {
      midStreamError = 'provider_mid_stream_error';
      contentChunks = [];
    }

    const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
    const first = choices[0] && typeof choices[0] === 'object' ? (choices[0] as Record<string, unknown>) : null;
    if (first) {
      if (typeof first.finish_reason === 'string' && first.finish_reason.length > 0) {
        finishReason = first.finish_reason;
      }
      const delta = first.delta && typeof first.delta === 'object' ? (first.delta as Record<string, unknown>) : null;
      const piece = typeof delta?.content === 'string' ? delta.content : '';
      if (piece.length > 0) {
        if (ttfProviderTokenMs === null) {
          ttfProviderTokenMs = Math.max(0, Math.round((nowMs() - startedAtMs) * 100) / 100);
          try {
            options.onFirstToken?.(ttfProviderTokenMs);
          } catch {
            // ignore callback errors
          }
        }
        // H26: Once assembled prose exceeds 64 KiB (or mid-stream error occurred), drop prose buffer immediately
        // while CONTINUING to drain bounded wire bytes so trailing usage still arrives!
        if (!contentCapExceeded && !midStreamError) {
          const pieceBytes = encoder.encode(piece).byteLength;
          if (assembledContentBytes + pieceBytes > maxContentBytes) {
            contentCapExceeded = true;
            contentChunks = [];
            assembledContentBytes += pieceBytes;
          } else {
            assembledContentBytes += pieceBytes;
            contentChunks.push(piece);
          }
        }
      }
    }

    if (parsed.usage && typeof parsed.usage === 'object' && !Array.isArray(parsed.usage)) {
      const receipt = extractUsageReceipt(
        generationId,
        servedModel,
        parsed.usage as Record<string, unknown>,
        options.expectedModelRevision,
      );
      if (receipt) {
        latestReceipt = receipt;
        if (ttUsageMs === null) {
          ttUsageMs = Math.max(0, Math.round((nowMs() - startedAtMs) * 100) / 100);
        }
      }
    }
  };

  const processLines = (text: string) => {
    lineBuffer += text;
    let newlineIdx = lineBuffer.indexOf('\n');
    while (newlineIdx !== -1) {
      const line = lineBuffer.slice(0, newlineIdx).replace(/\r$/, '');
      lineBuffer = lineBuffer.slice(newlineIdx + 1);
      if (line === '') {
        flushSseEvent();
      } else if (line.startsWith(':')) {
        // SSE keep-alive comment — ignore
      } else if (line.startsWith('data:')) {
        currentEventDataLines.push(line.slice(5).replace(/^ /, ''));
      }
      newlineIdx = lineBuffer.indexOf('\n');
    }
  };

  const makeMetrics = (): OpenRouterStreamMetrics => ({
    wireBytesRead,
    assembledContentBytes,
    ttfProviderTokenMs,
    ttUsageMs,
    sawDoneSentinel,
    contentCapExceeded,
  });

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      wireBytesRead += value.byteLength;
      if (wireBytesRead > maxWireBytes) {
        await reader.cancel().catch(() => undefined);
        // If authoritative usage ALREADY arrived before hitting wire cap, settle it accurately!
        if (latestReceipt) {
          return {
            kind: 'billed',
            receipt: latestReceipt,
            assembledContent: null,
            finishReason,
            contentCapExceeded: true,
            midStreamError: 'wire_byte_limit_exceeded',
            metrics: makeMetrics(),
          };
        }
        return {
          kind: 'uncertain',
          reason: 'stream_wire_byte_limit_exceeded',
          httpStatus: 200,
          metrics: makeMetrics(),
        };
      }
      processLines(decoder.decode(value, { stream: true }));
      // Stop reading once [DONE] AND authoritative usage have both arrived.
      if (sawDoneSentinel && latestReceipt) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
    const tail = decoder.decode();
    if (tail) processLines(tail);
    if (lineBuffer.trim().length > 0) {
      processLines('\n');
    }
    flushSseEvent();
  } catch {
    // Stream aborted/reset mid-flight: if authoritative usage already arrived, settle it; otherwise uncertain.
    if (latestReceipt) {
      return {
        kind: 'billed',
        receipt: latestReceipt,
        assembledContent: null,
        finishReason,
        contentCapExceeded,
        midStreamError: midStreamError ?? 'stream_transport_interrupted_after_usage',
        metrics: makeMetrics(),
      };
    }
    return {
      kind: 'uncertain',
      reason: 'stream_transport_interrupted',
      httpStatus: 200,
      metrics: makeMetrics(),
    };
  } finally {
    reader.releaseLock();
  }

  // C06: NEVER settle solely on finish_reason === 'stop' without authoritative usage!
  if (!latestReceipt) {
    return {
      kind: 'uncertain',
      reason: sawDoneSentinel
        ? 'stream_missing_authoritative_usage'
        : 'stream_truncated_before_usage',
      httpStatus: 200,
      metrics: makeMetrics(),
    };
  }

  const validAssembled =
    !contentCapExceeded && !midStreamError && sawDoneSentinel
      ? contentChunks.join('')
      : null;

  return {
    kind: 'billed',
    receipt: latestReceipt,
    assembledContent: validAssembled,
    finishReason,
    contentCapExceeded,
    midStreamError,
    metrics: makeMetrics(),
  };
}
