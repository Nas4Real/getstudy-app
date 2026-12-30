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

export const TUTOR_V2_CONTRACT_VERSION = '2.1' as const;
export const TUTOR_V2_ALLOWED_STATUSES = Object.freeze([
  'answer',
  'no_evidence',
  'insufficient_evidence',
] as const);
export const TUTOR_V2_ALLOWED_SECTION_KINDS = Object.freeze([
  'course',
  'general',
  'practice',
  'callout',
] as const);
export const TUTOR_V2_GENERAL_ALLOWED_SECTION_KINDS = Object.freeze([
  'general',
  'practice',
  'callout',
] as const);

export const TUTOR_ANSWER_V2_STRICT_JSON_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['status', 'reason', 'sections'],
  properties: {
    status: {
      type: 'string',
      enum: [...TUTOR_V2_ALLOWED_STATUSES],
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
            enum: [...TUTOR_V2_ALLOWED_SECTION_KINDS],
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
 * Single compiled versioned response contract shared by the strict JSON Schema,
 * `tutor-context.ts` prompt compiler, and `semantic-normalizer.ts` runtime validator (v6 PR 4).
 */
export const TUTOR_V2_CONTRACT = Object.freeze({
  version: TUTOR_V2_CONTRACT_VERSION,
  schemaName: TUTOR_ANSWER_V2_STRICT_SCHEMA_NAME,
  allowedStatuses: TUTOR_V2_ALLOWED_STATUSES,
  allowedSectionKinds: TUTOR_V2_ALLOWED_SECTION_KINDS,
  generalAllowedSectionKinds: TUTOR_V2_GENERAL_ALLOWED_SECTION_KINDS,
  strictJsonSchema: TUTOR_ANSWER_V2_STRICT_JSON_SCHEMA,
});

export function buildV2CoursePromptContract(): string {
  const statuses = TUTOR_V2_ALLOWED_STATUSES.map((s) => `"${s}"`).join('|');
  const kinds = TUTOR_V2_ALLOWED_SECTION_KINDS.map((k) => `"${k}"`).join('|');
  return (
    `Raw JSON only (no HTML/SVG/external links or images; Markdown headings/lists/tables/code + $LaTeX$/$$LaTeX$$ ok in body): ` +
    `{"status":${statuses},"reason":null|"<=400c","sections":[{"kind":${kinds},"body":"...","cites":["S1"]}]}. ` +
    `ABSTAIN RULE: Use status:"no_evidence"/"insufficient_evidence" ONLY when the question asks for specific facts absent from evidence; when abstaining, sections MUST be [] (empty) and put the short explanation in reason. ` +
    `VAGUE PROMPTS: If the student sends a brief/vague message (e.g. "pas compris", "explain", "help") with excerpts attached, DO NOT abstain — use status:"answer" to clearly explain the core concept from the excerpts (citing S1..Sn) and ask which specific part or page they want to focus on. ` +
    `GROUNDING: For status:"answer", set reason:null and include >=1 kind:"course" section citing >=1 exact micro-span id (S1..Sn) from evidence JSON in cites (NEVER copy UUIDs or verbatim quotes, and NEVER write [S1] or (S1) inline inside body prose — put IDs ONLY in the cites array); keep domain/negation conditions exact. ` +
    `MULTI-PART STRUCTURE: For multi-part or chapter overviews, split into 2-5 concise sections (1 part per section object, citing only that part's spans) and stay crisp (~150-350 words total) so every section completes cleanly. ` +
    `Original analogies use kind:"general",cites:[]; generated practice exercises use kind:"practice",cites:[]. NEVER make claims about the student's PDF/course inside general/practice.`
  );
}

export function buildV2GeneralPromptContract(): string {
  const kinds = TUTOR_V2_GENERAL_ALLOWED_SECTION_KINDS.map((k) => `"${k}"`).join('|');
  return (
    `Raw JSON only (no HTML/SVG/external links or images; Markdown headings/lists/tables/code + $LaTeX$/$$LaTeX$$ ok in body): ` +
    `{"status":"answer"|"insufficient_evidence","reason":null|"<=400c","sections":[{"kind":${kinds},"body":"...","cites":[]}]}. ` +
    `ABSTAIN RULE: When status is "insufficient_evidence", sections MUST be [] (empty) and put the short explanation in reason; for status:"answer", set reason:null. ` +
    `STRICT PROVENANCE: Use ONLY kind:${kinds} with cites:[] on EVERY section. NEVER emit kind:"course" or any citations.`
  );
}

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
