import type { CompiledTutorPrompt } from '../tutor-context.ts';
import {
  validateEndpointApproval,
  type EndpointApprovalRecord,
} from '../gateway-policy.ts';
import { resolveOpenRouterRoutingSlug } from '../endpoint-capabilities.ts';
import { validateVisionCropAttachment } from '../vision-crop-guard.ts';
import {
  TUTOR_ANSWER_STRICT_JSON_SCHEMA,
  TUTOR_ANSWER_STRICT_SCHEMA_NAME,
  defaultRoutineReasoningControl,
  doesEndpointOmitTemperature,
  isStructuredOutputQualified,
} from './structured-schema.ts';
import {
  TUTOR_ANSWER_V2_STRICT_JSON_SCHEMA,
  TUTOR_ANSWER_V2_STRICT_SCHEMA_NAME,
} from './structured-schema-v2.ts';
import {
  DECIMAL_USD_RE,
  EXPECTED_LAYER_ORDER,
  FORBIDDEN_MODEL_REVISION_RE,
  MAX_RETRY_AFTER_SEC,
  MAX_STANDARD_OUTPUT_TOKENS,
  OpenRouterGatewayError,
  PREMIUM_REASONING_MAX_OUTPUT_TOKENS,
  isTrimmedNonEmpty,
  isValidPgNonNegativeInt,
  sha256Hex,
  type BuiltOpenRouterRequest,
  type LedgerPort,
  type LedgerSettleInput,
  type MultimodalImageAttachment,
  type OpenRouterGenerationReceipt,
  type OpenRouterOriginOptions,
  type OpenRouterReasoningControl,
  type OpenRouterRequestInput,
  type OpenRouterResponseFormat,
  type OpenRouterUserMessageContent,
} from './types.ts';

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

function validateCompiledPromptSections(
  compiledPrompt: CompiledTutorPrompt | undefined,
): { readonly systemContent: string; readonly userText: string } {
  const sections = compiledPrompt?.sections;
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
    !/^PREFERENCES: language=(?:auto|fr|en|ar); depth=(?:auto|concise|standard|detailed); course_first=(?:true|false)(?:; examples=(?:minimal|when_useful|always))?(?:; level=(?:lycee|bac|prepa|licence|master|ingenieur))?(?:; mode=(?:exam_rigor|guided_hints|concept_first|direct))?(?:; habits=(?:show_all_steps|verify_units_and_domain|flag_common_mistakes|use_course_notation)(?:,(?:show_all_steps|verify_units_and_domain|flag_common_mistakes|use_course_notation)){0,3})?$/.test(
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
  return {
    systemContent: [sections[0].content, sections[2].content, sections[3].content].join('\n\n'),
    userText: [sections[1].content, sections[4].content].join('\n\n'),
  };
}

function buildUserMessageContent(
  userText: string,
  images: readonly MultimodalImageAttachment[] | undefined,
  endpointModality: EndpointApprovalRecord['modality'],
): OpenRouterUserMessageContent {
  if (!images || images.length === 0) {
    return userText;
  }
  if (endpointModality !== 'vision') {
    throw new OpenRouterGatewayError('image attachments require a vision-qualified endpoint');
  }
  if (images.length > 8) {
    throw new OpenRouterGatewayError('at most 8 image attachments are permitted per request');
  }
  const parts: (
    | { readonly type: 'text'; readonly text: string }
    | { readonly type: 'image_url'; readonly image_url: { readonly url: string } }
  )[] = [{ type: 'text', text: userText }];
  for (const img of images) {
    const cropCheck = validateVisionCropAttachment(img);
    if (!cropCheck.ok) {
      if (cropCheck.reason === 'crop_not_orientation_normalized') {
        throw new OpenRouterGatewayError(
          'all image attachments must be upright orientation-normalized before vision dispatch',
        );
      }
      throw new OpenRouterGatewayError(`invalid vision attachment: ${cropCheck.reason}`);
    }
    parts.push({ type: 'image_url', image_url: { url: cropCheck.crop.dataUrl } });
  }
  return parts;
}

function buildReasoningControlField(
  reasoning: OpenRouterReasoningControl | undefined,
  maxOutputTokens: number,
): BuiltOpenRouterRequest['body']['reasoning'] | undefined {
  if (!reasoning) return undefined;
  const { maxTokens, effort, enabled } = reasoning;
  const specified =
    (maxTokens !== undefined ? 1 : 0) + (effort !== undefined ? 1 : 0) + (enabled !== undefined ? 1 : 0);
  if (specified !== 1) {
    throw new OpenRouterGatewayError('reasoning control must specify exactly one of maxTokens, effort, or enabled');
  }
  if (maxTokens !== undefined) {
    if (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens >= maxOutputTokens) {
      throw new OpenRouterGatewayError('reasoning.maxTokens must be a positive integer strictly below maxOutputTokens');
    }
    return { max_tokens: maxTokens };
  }
  if (effort !== undefined) {
    if (effort !== 'low' && effort !== 'medium' && effort !== 'high') {
      throw new OpenRouterGatewayError('reasoning.effort must be low, medium, or high');
    }
    return { effort };
  }
  return typeof enabled === 'boolean' ? { enabled } : undefined;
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
  const isTutorTextEndpoint =
    input.endpoint.modality === 'text' &&
    (input.endpoint.capabilityClass === 'routine_tutor' ||
      input.endpoint.capabilityClass === 'deep_tutor');

  if (isVisionRequest && !isVisionEndpoint) {
    throw new OpenRouterGatewayError('image attachments require a vision-qualified endpoint');
  }
  if (!isTutorTextEndpoint && !isVisionEndpoint) {
    throw new OpenRouterGatewayError('endpoint must be an approved routine_tutor/deep_tutor text or vision endpoint');
  }
  if (
    input.endpoint.modelRevision.trim() !== input.endpoint.modelRevision ||
    FORBIDDEN_MODEL_REVISION_RE.test(input.endpoint.modelRevision)
  ) {
    throw new OpenRouterGatewayError(
      'free-tier, auto-router, and dynamic routing/egress OpenRouter model slugs are forbidden',
    );
  }
  // Phase 0B / PR 2B proven ceiling: honor qualified endpoint capabilityProfile directly when present,
  // preserving legacy routine (1200), flagship reasoning (2800), and vision (8000) limits when absent.
  const defaultReasoning = defaultRoutineReasoningControl(input.endpoint);
  const qualifiedMaxOut = input.endpoint.capabilityProfile?.maxOutputTokens;
  const maxAllowedOutputTokens = isVisionEndpoint
    ? 8000
    : typeof qualifiedMaxOut === 'number' && Number.isSafeInteger(qualifiedMaxOut) && qualifiedMaxOut >= 128
      ? qualifiedMaxOut
      : defaultReasoning
        ? PREMIUM_REASONING_MAX_OUTPUT_TOKENS
        : MAX_STANDARD_OUTPUT_TOKENS;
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

  const { systemContent, userText } = validateCompiledPromptSections(input.compiledPrompt);
  const userContent = buildUserMessageContent(userText, input.images, input.endpoint.modality);
  const effectiveReasoning = input.reasoning ?? defaultReasoning;
  const reasoningField = buildReasoningControlField(effectiveReasoning, input.maxOutputTokens);

  const useStrictJsonSchema =
    input.useStrictSchema === true && isStructuredOutputQualified(input.endpoint);
  const useV2StrictSchema = useStrictJsonSchema && input.schemaVersion === 'v2';
  const responseFormat: OpenRouterResponseFormat =
    useStrictJsonSchema && input.customJsonSchema
      ? {
          type: 'json_schema' as const,
          json_schema: {
            name: input.customJsonSchema.name,
            strict: true as const,
            schema: input.customJsonSchema.schema,
          },
        }
      : useV2StrictSchema
        ? {
            type: 'json_schema' as const,
            json_schema: {
              name: TUTOR_ANSWER_V2_STRICT_SCHEMA_NAME,
              strict: true as const,
              schema: TUTOR_ANSWER_V2_STRICT_JSON_SCHEMA,
            },
          }
        : useStrictJsonSchema
          ? {
              type: 'json_schema' as const,
              json_schema: {
                name: TUTOR_ANSWER_STRICT_SCHEMA_NAME,
                strict: true as const,
                schema: TUTOR_ANSWER_STRICT_JSON_SCHEMA,
              },
            }
          : { type: 'json_object' as const };

  const omitTemperature = doesEndpointOmitTemperature(input.endpoint);
  const routingSlug = resolveOpenRouterRoutingSlug(input.endpoint);
  const body: BuiltOpenRouterRequest['body'] = {
    model: input.endpoint.modelRevision,
    messages: [
      { role: 'system' as const, content: systemContent },
      { role: 'user' as const, content: userContent },
    ],
    max_tokens: input.maxOutputTokens,
    ...(!omitTemperature ? { temperature } : {}),
    response_format: responseFormat,
    ...(reasoningField ? { reasoning: reasoningField } : {}),
    provider: {
      order: [routingSlug] as readonly [string],
      only: [routingSlug] as readonly [string],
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

export function parseRetryAfterHeader(raw: string | null, nowMs: number): number | null {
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

export async function settleLedgerOrFail(
  ledger: LedgerPort,
  payload: LedgerSettleInput,
): Promise<
  | { readonly ok: true; readonly backupAuthorized: boolean; readonly settledMicroUsd: bigint | null }
  | { readonly ok: false; readonly error: string }
> {
  const res = await ledger.settle(payload);
  if (!res || typeof res !== 'object') {
    return { ok: false, error: 'empty_settle_response' };
  }
  if ('error' in res && typeof res.error === 'string' && res.error.length > 0) {
    return { ok: false, error: res.error };
  }
  const settledMicroUsd = typeof res.settledMicroUsd === 'bigint' ? res.settledMicroUsd : null;
  return { ok: true, backupAuthorized: res.backupAuthorized !== false, settledMicroUsd };
}

export async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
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
