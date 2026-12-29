/**
 * GetStudy AI Core v5.1 (PR 1) — Compact 3-Field Strict JSON Schema (`getstudy_tutor_answer_v2`).
 *
 * Replaces the 14-field nullable union (`v1`: 1,593 chars, 38 `null` fields on a 4-block answer)
 * with a flat 3-field zero-null section contract (`~475 chars`, `-70%` schema overhead):
 *   { status: "answer"|"no_evidence"|"insufficient_evidence", reason: string|null,
 *     sections: [{ kind: "course"|"general"|"practice"|"callout", body: string, cites: string[] }] }
 *
 * Strict OpenAI / OpenRouter schema rules satisfied:
 * - Root object, no root-level `anyOf`, `additionalProperties: false`, every key in `required`.
 * - Zero nullable keys inside `sections[]` items!
 * - Companion `v1` schema remains intact in `structured-schema.ts` for paired A/B testing and
 *   1-toggle rollback (`GETSTUDY_AI_SCHEMA_VERSION=v1`).
 */

import type { EndpointApprovalRecord } from '../gateway-policy.ts';

export type TutorSchemaVersion = 'v1' | 'v2';

export const TUTOR_ANSWER_V2_STRICT_SCHEMA_NAME = 'getstudy_tutor_answer_v2' as const;

export const TUTOR_ANSWER_V2_STRICT_JSON_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['status', 'reason', 'sections'],
  properties: {
    status: {
      type: 'string',
      enum: ['answer', 'no_evidence', 'insufficient_evidence'],
    },
    reason: {
      anyOf: [{ type: 'string' }, { type: 'null' }],
    },
    sections: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'body', 'cites'],
        properties: {
          kind: {
            type: 'string',
            enum: ['course', 'general', 'practice', 'callout'],
          },
          body: { type: 'string' },
          cites: {
            type: 'array',
            items: { type: 'string' },
          },
        },
      },
    },
  },
} as const);

/**
 * Conservative token overhead for `getstudy_tutor_answer_v2` (`chars / 3` + 32 framing buffer).
 */
export const TUTOR_ANSWER_V2_STRICT_SCHEMA_TOKENS =
  Math.ceil(JSON.stringify(TUTOR_ANSWER_V2_STRICT_JSON_SCHEMA).length / 3) + 32;

/**
 * Conservative Anthropic compiler reserve buffer for v2 until PR 3 measures live Anthropic v2
 * prompt tokens (keeps over-reserve risk at zero while avoiding v1's 14-field tax).
 */
const V2_EXTRA_INPUT_TOKENS_BY_PAIR: Readonly<Record<string, number>> = Object.freeze({
  'anthropic/claude-sonnet-5.6|Google': 900,
});

export function estimateV2StrictSchemaOverheadTokens(
  endpoint: Pick<EndpointApprovalRecord, 'modelRevision' | 'provider'>,
): number {
  const pair = `${endpoint.modelRevision}|${endpoint.provider}`;
  const extra = Object.hasOwn(V2_EXTRA_INPUT_TOKENS_BY_PAIR, pair)
    ? V2_EXTRA_INPUT_TOKENS_BY_PAIR[pair]!
    : 0;
  return TUTOR_ANSWER_V2_STRICT_SCHEMA_TOKENS + extra;
}

export function resolveConfiguredSchemaVersion(
  env: Readonly<Record<string, string | undefined>> = process.env,
): TutorSchemaVersion {
  const raw = env.GETSTUDY_AI_SCHEMA_VERSION?.trim().toLowerCase();
  if (raw === 'v1') return 'v1';
  return 'v2';
}
