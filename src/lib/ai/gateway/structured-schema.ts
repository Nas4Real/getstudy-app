/**
 * GetStudy AI Assistant v2 (Slice 2) — Provider-Compatible Strict JSON Schema
 * (`getstudy_tutor_answer_v1`) & Strict Provider-to-Internal Adapter.
 *
 * Enforces:
 * - OpenAI / OpenRouter strict-mode JSON Schema compatibility (root object,
 *   no root-level `anyOf`, `additionalProperties: false`, all keys in `required`,
 *   nullable types for optional fields).
 * - Capability-gated activation ONLY for live-ZDR-qualified `(modelRevision, provider)`
 *   pairs; unqualified endpoints stay on `response_format: { type: 'json_object' }`.
 * - Exact schema token overhead constant for `reconcilePromptTokenBudget()` and
 *   ledger reserve estimation.
 * - Strict adapter strips ONLY expected nullable optional fields BEFORE `validateTutorDraft()`
 *   runs — never bypassing block, citation, or academic verification.
 */

import type { EndpointApprovalRecord } from '../gateway-policy.ts';

export const TUTOR_ANSWER_STRICT_SCHEMA_NAME = 'getstudy_tutor_answer_v1' as const;

export const TUTOR_ANSWER_STRICT_JSON_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['outcome', 'reason', 'blocks'],
  properties: {
    outcome: {
      type: 'string',
      enum: ['answer', 'no_evidence', 'insufficient_evidence'],
    },
    reason: {
      anyOf: [{ type: 'string' }, { type: 'null' }],
    },
    blocks: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'id',
          'type',
          'provenance',
          'derivedFrom',
          'citations',
          'text',
          'latex',
          'units',
          'steps',
          'variant',
          'title',
          'caption',
          'headers',
          'rows',
        ],
        properties: {
          id: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          type: {
            type: 'string',
            enum: ['text_block', 'formula_block', 'steps_block', 'callout_block', 'table_block'],
          },
          provenance: {
            type: 'string',
            enum: ['source', 'derived', 'general'],
          },
          derivedFrom: {
            anyOf: [
              { type: 'array', items: { type: 'string' } },
              { type: 'null' },
            ],
          },
          citations: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['spanId', 'quote'],
              properties: {
                spanId: { type: 'string' },
                quote: { type: 'string' },
              },
            },
          },
          text: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          latex: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          units: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          steps: {
            anyOf: [
              { type: 'array', items: { type: 'string' } },
              { type: 'null' },
            ],
          },
          variant: {
            anyOf: [
              { type: 'string', enum: ['tip', 'warning', 'note'] },
              { type: 'null' },
            ],
          },
          title: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          caption: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          headers: {
            anyOf: [
              { type: 'array', items: { type: 'string' } },
              { type: 'null' },
            ],
          },
          rows: {
            anyOf: [
              {
                type: 'array',
                items: {
                  type: 'array',
                  items: { type: 'string' },
                },
              },
              { type: 'null' },
            ],
          },
        },
      },
    },
  },
} as const);

/**
 * Conservative token overhead of `TUTOR_ANSWER_STRICT_JSON_SCHEMA` for context-window
 * reconciliation and financial ledger reservation (`chars / 3` + framing buffer).
 */
export const TUTOR_ANSWER_STRICT_SCHEMA_TOKENS = Math.ceil(
  JSON.stringify(TUTOR_ANSWER_STRICT_JSON_SCHEMA).length / 3,
) + 48;

/**
 * Exact `(modelRevision, provider)` pairs verified live against OpenRouter's strict-ZDR
 * catalog (`https://openrouter.ai/api/v1/endpoints/zdr`) as advertising `"structured_outputs"`.
 * Endpoints outside this allowlist default to `response_format: { type: 'json_object' }`
 * unless explicitly qualified via `endpoint.supportsStructuredOutputs === true`.
 */
const LIVE_ZDR_QUALIFIED_STRUCTURED_OUTPUT_PAIRS = new Set<string>([
  'openai/gpt-4o-mini-2024-07-18|OpenAI',
  'mistralai/mistral-small-3.2-24b-instruct|DeepInfra',
  'anthropic/claude-sonnet-5.6|Google',
  'openai/gpt-5.4|OpenAI',
]);

/**
 * Live-qualified strict-ZDR endpoints whose OpenRouter parameter manifest omits
 * `"temperature"` (so sending `temperature` alongside `require_parameters: true`
 * fails routing with HTTP 404).
 */
const LIVE_ZDR_OMIT_TEMPERATURE_PAIRS = new Set<string>([
  'anthropic/claude-sonnet-5.6|Google',
  'openai/gpt-5.4|OpenAI',
]);

export function doesEndpointOmitTemperature(
  endpoint: Pick<
    EndpointApprovalRecord,
    'modelRevision' | 'provider' | 'capabilityProfile' | 'qualificationReceiptId'
  >,
): boolean {
  const knownOmitPair = LIVE_ZDR_OMIT_TEMPERATURE_PAIRS.has(
    `${endpoint.modelRevision}|${endpoint.provider}`,
  );
  if (endpoint.capabilityProfile) {
    if (!endpoint.capabilityProfile.temperatureSupported) return true;
    // Only allow a baseline-seeded flagship pair to re-enable temperature once a live
    // server-issued qualification receipt has verified temperature support on OpenRouter.
    if (knownOmitPair && !endpoint.qualificationReceiptId) return true;
    return false;
  }
  return knownOmitPair;
}

/**
 * Live-qualified flagship strict-ZDR endpoints that run mandatory/default internal
 * reasoning. Routine tutor turns bound reasoning effort to `'low'` so hidden thinking
 * tokens do not starve structured JSON output and cause `truncated_output` fallbacks.
 */
const LIVE_ZDR_DEFAULT_LOW_REASONING_PAIRS = new Set<string>([
  'anthropic/claude-sonnet-5.6|Google',
  'openai/gpt-5.4|OpenAI',
]);

export function defaultRoutineReasoningControl(
  endpoint: Pick<EndpointApprovalRecord, 'modelRevision' | 'provider' | 'capabilityProfile'>,
): { readonly effort: 'low' } | undefined {
  if (endpoint.capabilityProfile) {
    if (
      endpoint.capabilityProfile.reasoningMode !== 'none' &&
      endpoint.capabilityProfile.reasoningEffortSupported
    ) {
      return { effort: 'low' };
    }
    return undefined;
  }
  return LIVE_ZDR_DEFAULT_LOW_REASONING_PAIRS.has(`${endpoint.modelRevision}|${endpoint.provider}`)
    ? { effort: 'low' }
    : undefined;
}

/**
 * Additional conservative input-token reserve buffer for providers whose strict
 * `json_schema` compiler expands the schema into internal tool/grammar system prompts
 * (measured live on `anthropic/claude-sonnet-5.6|Google`: +1,558 to +1,775 billed
 * prompt tokens over OpenAI for identical requests). Adding +2,000 prevents false-positive
 * `Over-reserve settlement` ledger circuit-breaker trips while never changing actual billed cost.
 */
const STRICT_SCHEMA_EXTRA_INPUT_TOKENS_BY_PAIR: Readonly<Record<string, number>> = Object.freeze({
  'anthropic/claude-sonnet-5.6|Google': 2000,
});

export function estimateStrictSchemaOverheadTokens(
  endpoint: Pick<EndpointApprovalRecord, 'modelRevision' | 'provider'>,
): number {
  const pair = `${endpoint.modelRevision}|${endpoint.provider}`;
  const extra = Object.hasOwn(STRICT_SCHEMA_EXTRA_INPUT_TOKENS_BY_PAIR, pair)
    ? STRICT_SCHEMA_EXTRA_INPUT_TOKENS_BY_PAIR[pair]!
    : 0;
  return TUTOR_ANSWER_STRICT_SCHEMA_TOKENS + extra;
}

export function isStructuredOutputQualified(
  endpoint: Pick<
    EndpointApprovalRecord,
    'modelRevision' | 'provider' | 'supportsStructuredOutputs' | 'capabilityProfile'
  >,
): boolean {
  if (endpoint.supportsStructuredOutputs === false) return false;
  if (endpoint.supportsStructuredOutputs === true) return true;
  if (endpoint.capabilityProfile) {
    return endpoint.capabilityProfile.strictJsonSchemaSupported;
  }
  return LIVE_ZDR_QUALIFIED_STRUCTURED_OUTPUT_PAIRS.has(
    `${endpoint.modelRevision}|${endpoint.provider}`,
  );
}

const REQUIRED_FIELDS_BY_BLOCK_TYPE: Readonly<Record<string, ReadonlySet<string>>> = Object.freeze({
  text_block: new Set(['text']),
  formula_block: new Set(['latex']),
  steps_block: new Set(['steps']),
  callout_block: new Set(['variant', 'title', 'text']),
  table_block: new Set(['headers', 'rows']),
});

const OPTIONAL_NULLABLE_BLOCK_FIELDS = new Set<string>([
  'id',
  'derivedFrom',
  'text',
  'latex',
  'units',
  'steps',
  'variant',
  'title',
  'caption',
  'headers',
  'rows',
]);

/**
 * Strictly adapts a provider-emitted `getstudy_tutor_answer_v1` JSON object into the
 * internal `validateTutorDraft()` input contract by stripping ONLY nullable optional
 * fields whose value is `null`. Required fields for a block's `type` and `citations`
 * are NEVER coerced or defaulted, so `validateTutorDraft()` continues to reject every
 * invalid or ungrounded block identically.
 */
export function adaptStrictProviderTutorDraft(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return raw;
  }
  const obj = raw as Record<string, unknown>;
  const out: Record<string, unknown> = { ...obj };
  if (out.reason === null) {
    delete out.reason;
  }
  if (!Array.isArray(obj.blocks)) {
    return out;
  }

  out.blocks = obj.blocks.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return entry;
    }
    const block = entry as Record<string, unknown>;
    const blockType = typeof block.type === 'string' ? block.type : '';
    const requiredForType = REQUIRED_FIELDS_BY_BLOCK_TYPE[blockType];
    const clean: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(block)) {
      if (
        val === null &&
        OPTIONAL_NULLABLE_BLOCK_FIELDS.has(key) &&
        !(requiredForType && requiredForType.has(key))
      ) {
        continue;
      }
      clean[key] = val;
    }
    return clean;
  });

  return out;
}
