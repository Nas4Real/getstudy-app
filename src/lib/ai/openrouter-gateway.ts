import { createHash } from 'node:crypto';
import { validateSpan, type CanonicalEvidenceSpan } from './packing.ts';
import type { CompiledTutorPrompt } from './tutor-context.ts';
import {
  computeReserveMicroUsd,
  validateEndpointApproval,
  validateRouteEnvelope,
  type EndpointApprovalRecord,
  type MvpRouteName,
} from './gateway-policy.ts';
import { validateTutorDraft, type ValidatedTutorProjection } from './tutor-output.ts';
import type { MultimodalImageAttachment } from './publication-gate.ts';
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
  readonly now: Date;
}

export interface BuiltOpenRouterRequest {
  readonly body: {
    readonly model: string;
    readonly messages: readonly [
      { readonly role: 'system'; readonly content: string },
      { readonly role: 'user'; readonly content: OpenRouterUserMessageContent },
    ];
    readonly max_tokens: number;
    readonly temperature: number;
    readonly response_format: { readonly type: 'json_object' };
    readonly reasoning?:
      | { readonly max_tokens: number }
      | { readonly effort: 'low' | 'medium' | 'high' }
      | { readonly enabled: boolean };
    readonly provider: {
      readonly order: readonly [string];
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
  readonly cachedInputTokens?: number | null;
  readonly reasoningOutputTokens?: number | null;
  readonly modelRevisionDrift?: boolean;
  readonly suspiciousZeroCost?: boolean;
}

export interface LedgerPort {
  reserve(input: LedgerReserveInput): Promise<{ readonly attemptId: string; readonly reservedMicroUsd?: bigint } | { readonly error: string }>;
  claim(attemptId: string, userId: string): Promise<{ readonly attemptId: string; readonly state: string } | { readonly error: string }>;
  settle(input: LedgerSettleInput): Promise<{
    readonly attemptId?: string;
    readonly state?: string;
    readonly settledMicroUsd?: bigint;
    readonly backupAuthorized?: boolean;
    readonly error?: string;
  }>;
}

export interface DispatchTutorInput {
  readonly origin: string;
  readonly allowLoopbackMock?: boolean;
  readonly apiKey: string;
  readonly endpoint: EndpointApprovalRecord;
  readonly compiledPrompt: CompiledTutorPrompt;
  readonly canonicalSpans: readonly CanonicalEvidenceSpan[];
  readonly ledger: LedgerPort;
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
  readonly timeoutMs?: number;
  readonly elapsedSeconds?: number;
  readonly maxResponseBytes?: number;
  readonly signal?: AbortSignal;
  readonly now: Date;
}

export type DispatchTutorResult =
  | {
      readonly status: 'completed' | 'partial' | 'no_evidence' | 'insufficient_evidence';
      readonly generationId: string;
      readonly projection: ValidatedTutorProjection;
      readonly settledInputTokens: number;
      readonly settledOutputTokens: number;
      readonly reportedMicroUsd: bigint | null;
    }
  | {
      readonly status: 'fallback_excerpts_only';
      readonly reason: string;
      readonly generationId: string;
      readonly fallbackSpans: readonly CanonicalEvidenceSpan[];
      readonly settledInputTokens: number;
      readonly settledOutputTokens: number;
      readonly reportedMicroUsd: bigint | null;
      readonly reasoningStarved?: boolean;
    }
  | {
      readonly status: 'denied';
      readonly reason: string;
      readonly backupEligible: false;
    }
  | {
      readonly status: 'rate_limited';
      readonly httpStatus: number;
      readonly retryAfterSec: number | null;
      readonly backupEligible: false;
    }
  | {
      readonly status: 'provider_failed';
      readonly httpStatus: number;
      readonly backupEligible: boolean;
    }
  | {
      readonly status: 'uncertain_quarantined';
      readonly reason: string;
      readonly backupEligible: false;
    };

export class OpenRouterGatewayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OpenRouterGatewayError';
  }
}

const MAX_STANDARD_OUTPUT_TOKENS = 1200;
const DEFAULT_MAX_RESPONSE_BYTES = 65536;
const DEFAULT_TIMEOUT_MS = 10000;
const PG_INT32_MAX = 2_147_483_647;
const MAX_RETRY_AFTER_SEC = 86_400;
const DECIMAL_USD_RE = /^(\d+)(?:\.(\d+))?$/;
const API_KEY_VISIBLE_ASCII_RE = /^[\x21-\x7e]{1,512}$/;
const FORBIDDEN_MODEL_REVISION_RE =
  /^(?:openrouter\/(?:free|auto))(?::|$)|:(?:free|online|nitro|floor|exacto|extended)(?::|$)/i;
const UNBILLED_HTTP_STATUSES = new Set<number>([400, 401, 402, 403, 404, 422, 429, 502, 503]);
const DESIGNATED_BACKUP_STATUSES = new Set<number>([404, 502, 503]);
const MAX_ALLOWED_TIMEOUT_MS = 120_000;
const MIN_ALLOWED_TIMEOUT_MS = 50;
const MAX_ALLOWED_RESPONSE_BYTES = 1_048_576;
const MIN_ALLOWED_RESPONSE_BYTES = 128;
const EXPECTED_LAYER_ORDER = [
  'system_policy',
  'current_user_intent',
  'explicit_preferences',
  'builtin_skill',
  'untrusted_evidence',
] as const;

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function isTrimmedNonEmpty(value: unknown, maxLen: number): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= maxLen &&
    value.trim() === value &&
    !value.includes('\0')
  );
}

function isValidPgNonNegativeInt(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= PG_INT32_MAX
  );
}

export function validateOpenRouterOrigin(
  rawOrigin: string,
  options: OpenRouterOriginOptions = {},
): string {
  if (typeof rawOrigin !== 'string' || rawOrigin.trim() !== rawOrigin || rawOrigin.length === 0) {
    throw new OpenRouterGatewayError('origin must be a trimmed non-empty URL');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    throw new OpenRouterGatewayError('invalid origin URL');
  }
  if (parsed.username || parsed.password) {
    throw new OpenRouterGatewayError('embedded credentials are forbidden in provider origin');
  }
  if (parsed.search || parsed.hash || (parsed.pathname !== '/' && parsed.pathname !== '')) {
    throw new OpenRouterGatewayError('provider origin must not contain path, query, or hash');
  }

  if (parsed.protocol === 'https:' && parsed.hostname === 'openrouter.ai' && parsed.port === '') {
    return 'https://openrouter.ai';
  }
  if (
    options.allowLoopbackMock === true &&
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]') &&
    parsed.port !== ''
  ) {
    return `${parsed.protocol}//${parsed.hostname}:${parsed.port}`;
  }
  throw new OpenRouterGatewayError('provider origin not on strict OpenRouter allowlist');
}

export function parseDecimalUsdToMicroUsd(value: unknown): bigint {
  let text: string;
  let positiveNumber = false;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) {
      throw new OpenRouterGatewayError('USD cost must be finite and non-negative');
    }
    positiveNumber = value > 0;
    // Convert finite non-negative numbers cleanly without scientific notation when possible.
    text = value.toFixed(12).replace(/\.?0+$/, '') || '0';
  } else if (typeof value === 'string') {
    text = value.trim();
  } else {
    throw new OpenRouterGatewayError('USD cost must be a non-negative decimal string or number');
  }

  const m = DECIMAL_USD_RE.exec(text);
  if (!m) {
    throw new OpenRouterGatewayError(`invalid decimal USD string: ${text}`);
  }
  const whole = BigInt(m[1]);
  const fracRaw = m[2] ?? '';
  const fracMicrosStr = fracRaw.slice(0, 6).padEnd(6, '0');
  const remainderStr = fracRaw.slice(6);
  const hasSubMicroRemainder = /[1-9]/.test(remainderStr);
  const micros = whole * 1_000_000n + BigInt(fracMicrosStr) + (hasSubMicroRemainder ? 1n : 0n);
  if (positiveNumber && micros === 0n) {
    return 1n;
  }
  return micros;
}

export function parseOpenRouterGenerationReceipt(raw: unknown): OpenRouterGenerationReceipt {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new OpenRouterGatewayError('generation receipt must be an object');
  }
  const container = raw as Record<string, unknown>;
  const data =
    container.data && typeof container.data === 'object' && !Array.isArray(container.data)
      ? (container.data as Record<string, unknown>)
      : container;

  if (!isTrimmedNonEmpty(data.id, 160)) {
    throw new OpenRouterGatewayError('generation receipt missing valid id');
  }
  const inputTokens = data.tokens_prompt;
  const outputTokens = data.tokens_completion;
  if (!isValidPgNonNegativeInt(inputTokens) || !isValidPgNonNegativeInt(outputTokens)) {
    throw new OpenRouterGatewayError('generation receipt missing valid 32-bit integer token counts');
  }
  const reportedMicroUsd =
    data.total_cost === undefined || data.total_cost === null
      ? null
      : parseDecimalUsdToMicroUsd(data.total_cost);
  const cancelled = data.cancelled === true;

  return {
    generationId: data.id,
    inputTokens,
    outputTokens,
    reportedMicroUsd,
    cancelled,
  };
}

export function buildOpenRouterTutorRequest(input: OpenRouterRequestInput): BuiltOpenRouterRequest {
  if (!input || typeof input !== 'object') {
    throw new OpenRouterGatewayError('request input required');
  }
  const approval = validateEndpointApproval(input.endpoint, input.now);
  if (!approval.ok) {
    throw new OpenRouterGatewayError(`endpoint approval failed: ${approval.reason}`);
  }
  const isVisionRequest = Boolean(input.images && input.images.length > 0);
  const isVisionEndpoint =
    input.endpoint.modality === 'vision' &&
    (input.endpoint.capabilityClass === 'vision_tutor' ||
      input.endpoint.capabilityClass === 'deep_tutor' ||
      input.endpoint.capabilityClass === 'decision');
  const isRoutineTextEndpoint =
    input.endpoint.modality === 'text' && input.endpoint.capabilityClass === 'routine_tutor';

  if (isVisionRequest && !isVisionEndpoint) {
    throw new OpenRouterGatewayError('image attachments require a vision-qualified endpoint');
  }
  if (!isRoutineTextEndpoint && !isVisionEndpoint) {
    throw new OpenRouterGatewayError('endpoint must be an approved routine_tutor text or vision endpoint');
  }
  if (
    input.endpoint.modelRevision.trim() !== input.endpoint.modelRevision ||
    FORBIDDEN_MODEL_REVISION_RE.test(input.endpoint.modelRevision)
  ) {
    throw new OpenRouterGatewayError(
      'free-tier, auto-router, and dynamic routing/egress OpenRouter model slugs are forbidden',
    );
  }
  // Phase 0B proven ceiling: routine text keeps legacy <= 1200 cap; vision/reasoning endpoints allow up to 8000.
  const maxAllowedOutputTokens = isVisionEndpoint ? 8000 : MAX_STANDARD_OUTPUT_TOKENS;
  if (
    !Number.isSafeInteger(input.maxOutputTokens) ||
    input.maxOutputTokens < 1 ||
    input.maxOutputTokens > maxAllowedOutputTokens
  ) {
    throw new OpenRouterGatewayError(`maxOutputTokens must be between 1 and ${maxAllowedOutputTokens}`);
  }
  const temperature = input.temperature ?? 0.1;
  if (typeof temperature !== 'number' || !Number.isFinite(temperature) || temperature < 0 || temperature > 0.3) {
    throw new OpenRouterGatewayError('temperature must be finite between 0 and 0.3');
  }

  const sections = input.compiledPrompt?.sections;
  if (
    !Array.isArray(sections) ||
    sections.length !== EXPECTED_LAYER_ORDER.length ||
    !EXPECTED_LAYER_ORDER.every(
      (layer, idx) =>
        sections[idx]?.layer === layer &&
        typeof sections[idx]?.content === 'string' &&
        !sections[idx].content.includes('\0') &&
        sections[idx].content.trim().length > 0,
    )
  ) {
    throw new OpenRouterGatewayError('compiledPrompt must follow the 5-layer V3.1.1 hierarchy with non-empty sections');
  }
  if (
    !/^PREFERENCES: language=(?:fr|en|ar); depth=(?:concise|standard|detailed); course_first=(?:true|false)$/.test(
      sections[2].content,
    )
  ) {
    throw new OpenRouterGatewayError('explicit_preferences section may contain only closed validated enum values');
  }
  if (
    !sections[4].content.startsWith('<untrusted_evidence>\n') ||
    !sections[4].content.endsWith('\n</untrusted_evidence>')
  ) {
    throw new OpenRouterGatewayError('untrusted_evidence section must preserve delimiter framing');
  }

  const systemContent = [sections[0].content, sections[2].content, sections[3].content].join('\n\n');
  const userText = [sections[1].content, sections[4].content].join('\n\n');

  let userContent: OpenRouterUserMessageContent = userText;
  if (input.images && input.images.length > 0) {
    if (input.endpoint.modality !== 'vision') {
      throw new OpenRouterGatewayError('image attachments require a vision-qualified endpoint');
    }
    if (input.images.length > 8) {
      throw new OpenRouterGatewayError('at most 8 image attachments are permitted per request');
    }
    const parts: (
      | { readonly type: 'text'; readonly text: string }
      | { readonly type: 'image_url'; readonly image_url: { readonly url: string } }
    )[] = [{ type: 'text', text: userText }];
    for (const img of input.images) {
      if (!img || img.orientationNormalized !== true) {
        throw new OpenRouterGatewayError(
          'all image attachments must be upright orientation-normalized before vision dispatch',
        );
      }
      if (!/^[0-9a-f]{64}$/.test(img.cropDigest)) {
        throw new OpenRouterGatewayError('image attachment cropDigest must be a lowercase 64-hex SHA-256');
      }
      if (!/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(img.dataUrl)) {
        throw new OpenRouterGatewayError('image attachment dataUrl must be an inline png/jpeg/webp base64 data URL');
      }
      parts.push({ type: 'image_url', image_url: { url: img.dataUrl } });
    }
    userContent = parts;
  }

  let reasoningField: BuiltOpenRouterRequest['body']['reasoning'] | undefined = undefined;
  if (input.reasoning) {
    const { maxTokens, effort, enabled } = input.reasoning;
    const specified =
      (maxTokens !== undefined ? 1 : 0) + (effort !== undefined ? 1 : 0) + (enabled !== undefined ? 1 : 0);
    if (specified !== 1) {
      throw new OpenRouterGatewayError('reasoning control must specify exactly one of maxTokens, effort, or enabled');
    }
    if (maxTokens !== undefined) {
      if (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens >= input.maxOutputTokens) {
        throw new OpenRouterGatewayError('reasoning.maxTokens must be a positive integer strictly below maxOutputTokens');
      }
      reasoningField = { max_tokens: maxTokens };
    } else if (effort !== undefined) {
      if (effort !== 'low' && effort !== 'medium' && effort !== 'high') {
        throw new OpenRouterGatewayError('reasoning.effort must be low, medium, or high');
      }
      reasoningField = { effort };
    } else if (typeof enabled === 'boolean') {
      reasoningField = { enabled };
    }
  }

  const body: BuiltOpenRouterRequest['body'] = {
    model: input.endpoint.modelRevision,
    messages: [
      { role: 'system' as const, content: systemContent },
      { role: 'user' as const, content: userContent },
    ],
    max_tokens: input.maxOutputTokens,
    temperature,
    response_format: { type: 'json_object' as const },
    ...(reasoningField ? { reasoning: reasoningField } : {}),
    provider: {
      order: [input.endpoint.provider] as readonly [string],
      allow_fallbacks: false as const,
      data_collection: 'deny' as const,
      zdr: true as const,
      require_parameters: true as const,
    },
  };

  const serializedBody = JSON.stringify(body);
  return {
    body,
    serializedBody,
    payloadSha256: sha256Hex(serializedBody),
  };
}

function parseRetryAfterHeader(raw: string | null, nowMs: number): number | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const val = BigInt(trimmed);
    const maxBig = BigInt(MAX_RETRY_AFTER_SEC);
    return Number(val > maxBig ? maxBig : val);
  }
  const parsedMs = Date.parse(trimmed);
  if (Number.isFinite(parsedMs)) {
    const diffSec = Math.ceil((parsedMs - nowMs) / 1000);
    return Math.min(MAX_RETRY_AFTER_SEC, Math.max(0, diffSec));
  }
  // Present but unparseable Retry-After still disallows backup conservatively.
  return 0;
}

async function settleLedgerOrFail(
  ledger: LedgerPort,
  payload: LedgerSettleInput,
): Promise<{ readonly ok: true; readonly backupAuthorized: boolean } | { readonly ok: false; readonly error: string }> {
  const res = await ledger.settle(payload);
  if (!res || typeof res !== 'object') {
    return { ok: false, error: 'empty_settle_response' };
  }
  if ('error' in res && typeof res.error === 'string' && res.error.length > 0) {
    return { ok: false, error: res.error };
  }
  return { ok: true, backupAuthorized: res.backupAuthorized !== false };
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    return '';
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new OpenRouterGatewayError('response_too_large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(merged);
}

export async function dispatchTutorViaOpenRouter(
  input: DispatchTutorInput,
): Promise<DispatchTutorResult> {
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
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < MIN_ALLOWED_TIMEOUT_MS ||
    timeoutMs > MAX_ALLOWED_TIMEOUT_MS
  ) {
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
  const origin = validateOpenRouterOrigin(input.origin, {
    allowLoopbackMock: input.allowLoopbackMock,
  });
  const built = buildOpenRouterTutorRequest({
    endpoint: input.endpoint,
    compiledPrompt: input.compiledPrompt,
    maxOutputTokens: input.maxOutputTokens,
    temperature: input.temperature,
    images: input.images,
    reasoning: input.reasoning,
    now: input.now,
  });

  if (input.signal?.aborted) {
    return { status: 'denied', reason: 'aborted_before_dispatch', backupEligible: false };
  }

  const estReserve = computeReserveMicroUsd(
    input.estInputTokens,
    input.maxOutputTokens,
    input.endpoint,
  );
  const envCheck = validateRouteEnvelope(input.route, {
    elapsedSeconds:
      typeof input.elapsedSeconds === 'number' && Number.isFinite(input.elapsedSeconds) && input.elapsedSeconds >= 0
        ? input.elapsedSeconds
        : 0,
    plansPerRound: [1],
    newSubquestions: 0,
    remoteAttempts: 1,
    reservedMicroUsd: estReserve,
  });
  if (!envCheck.ok) {
    return { status: 'denied', reason: envCheck.reason, backupEligible: false };
  }

  // 1. Atomic ledger reservation BEFORE any network call.
  // SQL course_ai.admit matches capability='tutor' against endpoint capability_class='routine_tutor'.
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
  if ('error' in reserved) {
    return { status: 'denied', reason: reserved.error, backupEligible: false };
  }

  // 2. Claim remote dispatch once, separately from reservation.
  const claimed = await input.ledger.claim(reserved.attemptId, input.actor.userId);
  if ('error' in claimed) {
    return { status: 'denied', reason: claimed.error, backupEligible: false };
  }

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = input.signal ? AbortSignal.any([input.signal, timeoutSignal]) : timeoutSignal;

  let response: Response;
  try {
    response = await fetch(`${origin}/api/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${input.apiKey}`,
      },
      body: built.serializedBody,
      redirect: 'error',
      cache: 'no-store',
      signal,
    });
  } catch {
    // Uncertain remote execution (timeout, abort, redirect block, network crash):
    // keep reservation in exposure, keep slot occupied, and quarantine affected endpoint.
    const settled = await settleLedgerOrFail(input.ledger, {
      attemptId: reserved.attemptId,
      receiptId: null,
      inputTokens: 0,
      outputTokens: 0,
      outcome: 'uncertain',
      httpStatus: null,
      retryAfterSec: null,
    });
    return {
      status: 'uncertain_quarantined',
      reason: settled.ok ? 'transport_timeout_or_uncertain_outcome' : `ledger_settle_failed:${settled.error}`,
      backupEligible: false,
    };
  }

  const retryAfterSec = parseRetryAfterHeader(response.headers.get('retry-after'), input.now.getTime());

  // Non-200 HTTP handling: inspect status BEFORE reading body so oversized/non-UTF-8 error pages never quarantine healthy 429/503 responses.
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    if (!UNBILLED_HTTP_STATUSES.has(response.status)) {
      const settled = await settleLedgerOrFail(input.ledger, {
        attemptId: reserved.attemptId,
        receiptId: null,
        inputTokens: 0,
        outputTokens: 0,
        outcome: 'uncertain',
        httpStatus: response.status,
        retryAfterSec,
      });
      return {
        status: 'uncertain_quarantined',
        reason: settled.ok ? `ambiguous_http_${response.status}` : `ledger_settle_failed:${settled.error}`,
        backupEligible: false,
      };
    }
    const settled = await settleLedgerOrFail(input.ledger, {
      attemptId: reserved.attemptId,
      receiptId: null,
      inputTokens: 0,
      outputTokens: 0,
      outcome: 'failed_unbilled',
      httpStatus: response.status,
      retryAfterSec,
    });
    if (!settled.ok) {
      return {
        status: 'uncertain_quarantined',
        reason: `ledger_settle_failed:${settled.error}`,
        backupEligible: false,
      };
    }
    if (response.status === 429 || retryAfterSec !== null) {
      return {
        status: 'rate_limited',
        httpStatus: response.status,
        retryAfterSec,
        backupEligible: false,
      };
    }
    return {
      status: 'provider_failed',
      httpStatus: response.status,
      backupEligible: settled.backupAuthorized && DESIGNATED_BACKUP_STATUSES.has(response.status),
    };
  }

  // Only read bounded body text for HTTP 200 responses.
  let bodyText: string;
  try {
    bodyText = await readBoundedResponseText(response, maxResponseBytes);
  } catch {
    const settled = await settleLedgerOrFail(input.ledger, {
      attemptId: reserved.attemptId,
      receiptId: null,
      inputTokens: 0,
      outputTokens: 0,
      outcome: 'uncertain',
      httpStatus: 200,
      retryAfterSec,
    });
    return {
      status: 'uncertain_quarantined',
      reason: settled.ok ? 'oversized_or_unreadable_200_body' : `ledger_settle_failed:${settled.error}`,
      backupEligible: false,
    };
  }

  // Parse HTTP 200 JSON envelope
  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(bodyText);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('not_object');
    }
    parsed = raw as Record<string, unknown>;
  } catch {
    const settled = await settleLedgerOrFail(input.ledger, {
      attemptId: reserved.attemptId,
      receiptId: null,
      inputTokens: 0,
      outputTokens: 0,
      outcome: 'uncertain',
      httpStatus: 200,
      retryAfterSec,
    });
    return {
      status: 'uncertain_quarantined',
      reason: settled.ok ? 'malformed_200_envelope' : `ledger_settle_failed:${settled.error}`,
      backupEligible: false,
    };
  }

  // OpenRouter can return an error envelope inside HTTP 200 (e.g. quota/rate limit).
  // Fail closed to uncertain whenever error.code is missing/non-integer/not explicitly unbilled OR when id/usage co-occurs.
  if (parsed.error !== undefined && parsed.error !== null) {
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
      const settled = await settleLedgerOrFail(input.ledger, {
        attemptId: reserved.attemptId,
        receiptId: null,
        inputTokens: 0,
        outputTokens: 0,
        outcome: 'uncertain',
        httpStatus: recordedStatus,
        retryAfterSec,
      });
      return {
        status: 'uncertain_quarantined',
        reason: settled.ok
          ? hasPotentialBilling
            ? 'error_envelope_with_potential_billing'
            : 'ambiguous_200_error_envelope'
          : `ledger_settle_failed:${settled.error}`,
        backupEligible: false,
      };
    }

    const mappedStatus = errCode;
    const settled = await settleLedgerOrFail(input.ledger, {
      attemptId: reserved.attemptId,
      receiptId: null,
      inputTokens: 0,
      outputTokens: 0,
      outcome: 'failed_unbilled',
      httpStatus: mappedStatus,
      retryAfterSec,
    });
    if (!settled.ok) {
      return {
        status: 'uncertain_quarantined',
        reason: `ledger_settle_failed:${settled.error}`,
        backupEligible: false,
      };
    }
    if (mappedStatus === 429 || retryAfterSec !== null) {
      return {
        status: 'rate_limited',
        httpStatus: mappedStatus,
        retryAfterSec,
        backupEligible: false,
      };
    }
    return {
      status: 'provider_failed',
      httpStatus: mappedStatus,
      backupEligible: settled.backupAuthorized && DESIGNATED_BACKUP_STATUSES.has(mappedStatus),
    };
  }

  // Missing generation ID or missing valid 32-bit integer usage on HTTP 200 -> uncertain billing (never treat missing as 0!).
  const generationId = parsed.id;
  const usage = parsed.usage as Record<string, unknown> | undefined;
  const promptTokens = usage?.prompt_tokens;
  const completionTokens = usage?.completion_tokens;
  if (
    !isTrimmedNonEmpty(generationId, 160) ||
    !isValidPgNonNegativeInt(promptTokens) ||
    !isValidPgNonNegativeInt(completionTokens)
  ) {
    const settled = await settleLedgerOrFail(input.ledger, {
      attemptId: reserved.attemptId,
      receiptId: null,
      inputTokens: 0,
      outputTokens: 0,
      outcome: 'uncertain',
      httpStatus: 200,
      retryAfterSec,
    });
    return {
      status: 'uncertain_quarantined',
      reason: settled.ok ? 'missing_generation_id_or_usage' : `ledger_settle_failed:${settled.error}`,
      backupEligible: false,
    };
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
  const promptDetails =
    usage?.prompt_tokens_details && typeof usage.prompt_tokens_details === 'object'
      ? (usage.prompt_tokens_details as Record<string, unknown>)
      : null;
  const completionDetails =
    usage?.completion_tokens_details && typeof usage.completion_tokens_details === 'object'
      ? (usage.completion_tokens_details as Record<string, unknown>)
      : null;
  const cachedInputTokens = isValidPgNonNegativeInt(promptDetails?.cached_tokens)
    ? promptDetails!.cached_tokens
    : null;
  const reasoningOutputTokens = isValidPgNonNegativeInt(completionDetails?.reasoning_tokens)
    ? completionDetails!.reasoning_tokens
    : null;
  const modelRevisionDrift = Boolean(
    servedModelRevision && servedModelRevision !== input.endpoint.modelRevision,
  );
  const suspiciousZeroCost = reportedMicroUsd === 0n && promptTokens + completionTokens > 0;

  // 3. ALWAYS settle billed tokens + receipt telemetry BEFORE validating model prose (billed failed answers still incur cost!).
  const settled = await settleLedgerOrFail(input.ledger, {
    attemptId: reserved.attemptId,
    receiptId: generationId,
    inputTokens: promptTokens,
    outputTokens: completionTokens,
    outcome: 'settled',
    httpStatus: 200,
    retryAfterSec: null,
    reportedMicroUsd,
    servedModelRevision,
    cachedInputTokens,
    reasoningOutputTokens,
    modelRevisionDrift,
    suspiciousZeroCost,
  });
  if (!settled.ok) {
    return {
      status: 'uncertain_quarantined',
      reason: `ledger_settle_failed:${settled.error}`,
      backupEligible: false,
    };
  }

  // 4. Parse & validate model draft strictly against canonical packed spans.
  const choices = parsed.choices;
  const firstChoice = Array.isArray(choices) && choices[0] && typeof choices[0] === 'object'
    ? (choices[0] as Record<string, unknown>)
    : null;
  const finishReason = firstChoice?.finish_reason;
  const message = firstChoice?.message && typeof firstChoice.message === 'object'
    ? (firstChoice.message as Record<string, unknown>)
    : null;
  const content = message?.content;

  if (finishReason !== 'stop') {
    const isEmptyContent = typeof content !== 'string' || content.trim().length === 0;
    const reasoningStarved = finishReason === 'length' && isEmptyContent;
    return {
      status: 'fallback_excerpts_only',
      reason:
        finishReason === 'length'
          ? 'truncated_output'
          : `incomplete_finish_reason:${typeof finishReason === 'string' && finishReason.length > 0 ? finishReason : 'missing'}`,
      generationId,
      fallbackSpans: input.canonicalSpans,
      settledInputTokens: promptTokens,
      settledOutputTokens: completionTokens,
      reportedMicroUsd,
      ...(reasoningStarved ? { reasoningStarved: true } : {}),
    };
  }

  if (typeof content !== 'string' || content.trim().length === 0) {
    return {
      status: 'fallback_excerpts_only',
      reason: 'empty_model_content',
      generationId,
      fallbackSpans: input.canonicalSpans,
      settledInputTokens: promptTokens,
      settledOutputTokens: completionTokens,
      reportedMicroUsd,
    };
  }

  let draftJson: unknown;
  try {
    draftJson = JSON.parse(content);
  } catch {
    return {
      status: 'fallback_excerpts_only',
      reason: 'invalid_model_json',
      generationId,
      fallbackSpans: input.canonicalSpans,
      settledInputTokens: promptTokens,
      settledOutputTokens: completionTokens,
      reportedMicroUsd,
    };
  }
  if (!draftJson || typeof draftJson !== 'object' || Array.isArray(draftJson)) {
    return {
      status: 'fallback_excerpts_only',
      reason: 'invalid_model_json',
      generationId,
      fallbackSpans: input.canonicalSpans,
      settledInputTokens: promptTokens,
      settledOutputTokens: completionTokens,
      reportedMicroUsd,
    };
  }

  const projection = validateTutorDraft(draftJson, {
    canonicalSpans: input.canonicalSpans,
  });

  if (projection.status === 'validation_failed') {
    return {
      status: 'fallback_excerpts_only',
      reason: projection.reason ?? 'draft_validation_failed',
      generationId,
      fallbackSpans: input.canonicalSpans,
      settledInputTokens: promptTokens,
      settledOutputTokens: completionTokens,
      reportedMicroUsd,
    };
  }

  return {
    status: projection.status,
    generationId,
    projection,
    settledInputTokens: promptTokens,
    settledOutputTokens: completionTokens,
    reportedMicroUsd,
  };
}
