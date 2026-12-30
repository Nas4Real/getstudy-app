import { createHash } from 'node:crypto';
import type { CanonicalEvidenceSpan } from '../packing.ts';
import type { ImmutableMicroSpanIndex } from '../micro-spans.ts';
import type { CompiledTutorPrompt } from '../tutor-context.ts';
import type { TutorSchemaVersion } from './structured-schema-v2.ts';
import type { TruncationSalvagePolicyInput } from './local-json-repair.ts';
import type {
  EndpointApprovalRecord,
  MvpRouteName,
} from '../gateway-policy.ts';
import type { ValidatedTutorProjection } from '../tutor-output.ts';
import type { MultimodalImageAttachment } from '../publication-gate.ts';
export type { MultimodalImageAttachment };

export interface OpenRouterOriginOptions {
  readonly allowLoopbackMock?: boolean;
}

export interface OpenRouterReasoningControl {
  readonly maxTokens?: number;
  readonly effort?: 'low' | 'medium' | 'high';
  readonly enabled?: boolean;
}

export type OpenRouterUserMessageContent =
  | string
  | readonly (
      | { readonly type: 'text'; readonly text: string }
      | { readonly type: 'image_url'; readonly image_url: { readonly url: string } }
    )[];

export interface OpenRouterRequestInput {
  readonly endpoint: EndpointApprovalRecord;
  readonly compiledPrompt: CompiledTutorPrompt;
  readonly maxOutputTokens: number;
  readonly temperature?: number;
  readonly images?: readonly MultimodalImageAttachment[];
  readonly reasoning?: OpenRouterReasoningControl;
  readonly useStrictSchema?: boolean;
  readonly schemaVersion?: TutorSchemaVersion;
  readonly customJsonSchema?: {
    readonly name: string;
    readonly schema: Readonly<Record<string, unknown>>;
  };
  readonly now: Date;
}

export type OpenRouterResponseFormat =
  | { readonly type: 'json_object' }
  | {
      readonly type: 'json_schema';
      readonly json_schema: {
        readonly name: string;
        readonly strict: true;
        readonly schema: Readonly<Record<string, unknown>>;
      };
    };

export interface BuiltOpenRouterRequest {
  readonly body: {
    readonly model: string;
    readonly messages: readonly [
      { readonly role: 'system'; readonly content: string },
      { readonly role: 'user'; readonly content: OpenRouterUserMessageContent },
    ];
    readonly max_tokens: number;
    readonly temperature?: number;
    readonly response_format: OpenRouterResponseFormat;
    readonly reasoning?:
      | { readonly max_tokens: number }
      | { readonly effort: 'low' | 'medium' | 'high' }
      | { readonly enabled: boolean };
    readonly provider: {
      readonly order: readonly [string];
      readonly only: readonly [string];
      readonly allow_fallbacks: false;
      readonly data_collection: 'deny';
      readonly zdr: true;
      readonly require_parameters: true;
    };
  };
  readonly serializedBody: string;
  readonly payloadSha256: string;
}

export interface OpenRouterGenerationReceipt {
  readonly generationId: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reportedMicroUsd: bigint | null;
  readonly cancelled: boolean;
}

export interface LedgerReserveInput {
  readonly userId: string;
  readonly runId: string | null;
  readonly jobId: string | null;
  readonly endpointId: string;
  readonly capability: 'tutor';
  readonly quotaGroup: 'student_pool';
  readonly periodKey: string;
  readonly payloadSha256: string;
  readonly idempotencyKey: string;
  readonly estInputTokens: number;
  readonly estOutputTokens: number;
}

export interface LedgerSettleInput {
  readonly attemptId: string;
  readonly receiptId: string | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly outcome: 'settled' | 'failed_unbilled' | 'uncertain';
  readonly httpStatus: number | null;
  readonly retryAfterSec: number | null;
  readonly reportedMicroUsd?: bigint | null;
  readonly servedModelRevision?: string | null;
  readonly servedProvider?: string | null;
  readonly cachedInputTokens?: number | null;
  readonly reasoningOutputTokens?: number | null;
  readonly modelRevisionDrift?: boolean;
  readonly providerDrift?: boolean;
  readonly suspiciousZeroCost?: boolean;
}

export interface LedgerPort {
  reserve(input: LedgerReserveInput): Promise<{ readonly attemptId: string; readonly reservedMicroUsd?: bigint } | { readonly error: string }>;
  claim(
    attemptId: string,
    userId: string,
  ): Promise<
    | { readonly attemptId: string; readonly state: string }
    | { readonly error: string; readonly state?: string }
  >;
  settle(input: LedgerSettleInput): Promise<{
    readonly attemptId?: string;
    readonly state?: string;
    readonly settledMicroUsd?: bigint;
    readonly backupAuthorized?: boolean;
    readonly error?: string;
  }>;
}

export interface OpenRouterTransportRequest {
  readonly origin: string;
  readonly apiKey: string;
  readonly serializedBody: string;
  readonly maxResponseBytes: number;
  readonly signal: AbortSignal;
  readonly nowMs: number;
}

export type OpenRouterTransportOutcome =
  | { readonly kind: 'transport_error' }
  | { readonly kind: 'http_non_200'; readonly httpStatus: number; readonly retryAfterSec: number | null }
  | { readonly kind: 'body_read_error'; readonly retryAfterSec: number | null }
  | { readonly kind: 'http_200'; readonly bodyText: string; readonly retryAfterSec: number | null };

export interface OpenRouterTransport {
  sendChatCompletion(req: OpenRouterTransportRequest): Promise<OpenRouterTransportOutcome>;
}

export interface BilledOpenRouterReceipt {
  readonly generationId: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reportedMicroUsd: bigint | null;
  readonly servedModelRevision: string | null;
  readonly servedProvider?: string | null;
  readonly cachedInputTokens: number | null;
  readonly reasoningOutputTokens: number | null;
  readonly modelRevisionDrift: boolean;
  readonly providerDrift?: boolean;
  readonly suspiciousZeroCost: boolean;
}

export type InterpretedOpenRouterResponse =
  | {
      readonly kind: 'uncertain';
      readonly reason: string;
      readonly httpStatus: number | null;
      readonly retryAfterSec: number | null;
    }
  | {
      readonly kind: 'failed_unbilled';
      readonly httpStatus: number;
      readonly retryAfterSec: number | null;
    }
  | {
      readonly kind: 'billed';
      readonly parsed: Record<string, unknown>;
      readonly receipt: BilledOpenRouterReceipt;
    };

export interface DispatchTutorInput {
  readonly origin: string;
  readonly allowLoopbackMock?: boolean;
  readonly apiKey: string;
  readonly endpoint: EndpointApprovalRecord;
  readonly compiledPrompt: CompiledTutorPrompt;
  readonly canonicalSpans: readonly CanonicalEvidenceSpan[];
  readonly ledger: LedgerPort;
  readonly transport?: OpenRouterTransport;
  readonly actor: {
    readonly userId: string;
    readonly runId: string | null;
    readonly jobId?: string | null;
    readonly periodKey: string;
    readonly idempotencyKey: string;
  };
  readonly route: MvpRouteName;
  readonly maxOutputTokens: number;
  readonly estInputTokens: number;
  readonly temperature?: number;
  readonly images?: readonly MultimodalImageAttachment[];
  readonly reasoning?: OpenRouterReasoningControl;
  readonly useStrictSchema?: boolean;
  readonly schemaVersion?: TutorSchemaVersion;
  readonly microSpanIndex?: ImmutableMicroSpanIndex | null;
  readonly salvagePolicy?: Omit<TruncationSalvagePolicyInput, 'finishReason'>;
  readonly groundingMode?: 'course_grounded' | 'general_no_evidence';
  readonly maxReservedMicroUsdOverride?: bigint;
  readonly hardSecondsOverride?: number;
  readonly timeoutMs?: number;
  readonly elapsedSeconds?: number;
  readonly maxResponseBytes?: number;
  readonly signal?: AbortSignal;
  readonly now: Date;
}

export interface DispatchStageTimings {
  readonly reserveMs?: number;
  readonly claimMs?: number;
  readonly providerGenMs?: number;
  readonly settleMs?: number;
}

export type DispatchTutorResult =
  | {
      readonly status: 'completed' | 'partial' | 'no_evidence' | 'insufficient_evidence';
      readonly generationId: string;
      readonly projection: ValidatedTutorProjection;
      readonly settledInputTokens: number;
      readonly settledOutputTokens: number;
      readonly reportedMicroUsd: bigint | null;
      readonly settledMicroUsd?: bigint | null;
      readonly timings?: DispatchStageTimings;
      readonly finishReason?: string | null;
      readonly rawModelOutput?: string | null;
      readonly cachedInputTokens?: number | null;
      readonly reasoningOutputTokens?: number | null;
      readonly servedModelRevision?: string | null;
      readonly servedProvider?: string | null;
    }
  | {
      readonly status: 'fallback_excerpts_only';
      readonly reason: string;
      readonly generationId: string;
      readonly fallbackSpans: readonly CanonicalEvidenceSpan[];
      readonly settledInputTokens: number;
      readonly settledOutputTokens: number;
      readonly reportedMicroUsd: bigint | null;
      readonly settledMicroUsd?: bigint | null;
      readonly reasoningStarved?: boolean;
      readonly timings?: DispatchStageTimings;
      readonly finishReason?: string | null;
      readonly rawModelOutput?: string | null;
      readonly cachedInputTokens?: number | null;
      readonly reasoningOutputTokens?: number | null;
      readonly servedModelRevision?: string | null;
      readonly servedProvider?: string | null;
    }
  | {
      readonly status: 'denied';
      readonly reason: string;
      readonly ledgerState?: string;
      readonly backupEligible: false;
      readonly timings?: DispatchStageTimings;
    }
  | {
      readonly status: 'rate_limited';
      readonly httpStatus: number;
      readonly retryAfterSec: number | null;
      readonly backupEligible: false;
      readonly timings?: DispatchStageTimings;
    }
  | {
      readonly status: 'provider_failed';
      readonly httpStatus: number;
      readonly backupEligible: boolean;
      readonly timings?: DispatchStageTimings;
    }
  | {
      readonly status: 'uncertain_quarantined';
      readonly reason: string;
      readonly backupEligible: false;
      readonly timings?: DispatchStageTimings;
    };

export class OpenRouterGatewayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OpenRouterGatewayError';
  }
}

export const MAX_STANDARD_OUTPUT_TOKENS = 1200;
/**
 * Output token ceiling for live-qualified flagship reasoning endpoints under the V8.3
 * `premium` profile, preserving headroom for bounded `'low'` reasoning tokens alongside
 * rich structured JSON answers (including `exam_rigor`) while keeping all non-reasoning
 * endpoints capped at 1200.
 */
export const PREMIUM_REASONING_MAX_OUTPUT_TOKENS = 3200;
export const DEFAULT_MAX_RESPONSE_BYTES = 65536;
export const DEFAULT_TIMEOUT_MS = 10000;
export const PG_INT32_MAX = 2_147_483_647;
export const MAX_RETRY_AFTER_SEC = 86_400;
export const DECIMAL_USD_RE = /^(\d+)(?:\.(\d+))?$/;
export const API_KEY_VISIBLE_ASCII_RE = /^[\x21-\x7e]{1,512}$/;
export const FORBIDDEN_MODEL_REVISION_RE =
  /\s|^(?:openrouter\/(?:free|auto))(?::|$)|:(?:free|online|nitro|floor|exacto|extended|batch|tee)(?::|$)/i;
export const UNBILLED_HTTP_STATUSES = new Set<number>([400, 401, 402, 403, 404, 422, 429, 502, 503]);
export const DESIGNATED_BACKUP_STATUSES = new Set<number>([404, 502, 503]);
export const MAX_ALLOWED_TIMEOUT_MS = 120_000;
export const MIN_ALLOWED_TIMEOUT_MS = 50;
export const MAX_ALLOWED_RESPONSE_BYTES = 1_048_576;
export const MIN_ALLOWED_RESPONSE_BYTES = 128;
export const EXPECTED_LAYER_ORDER = [
  'system_policy',
  'current_user_intent',
  'explicit_preferences',
  'builtin_skill',
  'untrusted_evidence',
] as const;

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function isTrimmedNonEmpty(value: unknown, maxLen: number): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= maxLen &&
    value.trim() === value &&
    !value.includes('\0')
  );
}

export function isValidPgNonNegativeInt(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= PG_INT32_MAX
  );
}
