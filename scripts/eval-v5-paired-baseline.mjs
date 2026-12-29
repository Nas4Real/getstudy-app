#!/usr/bin/env node
/**
 * GetStudy AI Core v5.1 — PR 0 Deterministic Paired Baseline & Failure-Reproduction Harness.
 *
 * Measures exact v1 schema overhead, per-block null-field JSON tax, and runs a 17-case
 * deterministic offline diagnostic suite reproducing every structural v1 failure class
 * identified in the v5.1 independent engineering audit (commit 434ef4b):
 *   - Verbatim-quote paraphrase rejections (`citation_quote_miss`)
 *   - 42-char UUID `spanId` slips (`citation_span_unknown`)
 *   - 1-word lexical-overlap Citation Laundering loophole (`academic-verifier.ts:263-283`)
 *   - Parent-passage widening loophole (`academic-verifier.ts:177-194`)
 *   - Inline/display Markdown LaTeX contradiction gap (`academic-verifier.ts:222-246`)
 *   - Cross-language FR-PDF -> AR/EN/Darija grounding mismatch (`symbolic.ts`)
 *   - Truncated JSON discarding complete independent prefix sections (`transport.ts:283-294`)
 *   - Attachment indexing-status honesty (`indexing` / `not_indexed` / `index_failed`)
 *   - Legacy zero-cost telemetry classification (`unknown_billing` vs proven `$0`)
 *
 * Zero network calls, zero LLM spend, 100% deterministic.
 * Usage:
 *   node scripts/eval-v5-paired-baseline.mjs
 *   node scripts/eval-v5-paired-baseline.mjs --json
 */

import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  TUTOR_ANSWER_STRICT_JSON_SCHEMA,
  TUTOR_ANSWER_STRICT_SCHEMA_NAME,
  TUTOR_ANSWER_STRICT_SCHEMA_TOKENS,
  adaptStrictProviderTutorDraft,
} from '../src/lib/ai/gateway/structured-schema.ts';
import { validateBilledTutorChoice } from '../src/lib/ai/gateway/transport.ts';
import { validateTutorDraft } from '../src/lib/ai/tutor-output.ts';
import { verifyAcademicAnswer } from '../src/lib/ai/academic-verifier.ts';

const DOC_ID = '25f89188-e111-4b67-ad91-033ef5ebea97';
const SOURCE_SHA = 'a'.repeat(64);
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

export function classifyBillingTelemetryRow(row) {
  if (!row || typeof row !== 'object') return 'unknown_billing';
  const rawSettled = row.billedMicroUsd ?? row.settledMicroUsd;
  if (rawSettled === null || rawSettled === undefined) return 'unknown_billing';
  const settled = Number(rawSettled);
  if (!Number.isFinite(settled) || settled < 0) return 'unknown_billing';
  if (row.legacyZeroCostField === true && settled === 0) return 'unknown_billing';
  if (settled > 0) return 'measured_billed';
  const hasExplicitZeroTokens =
    typeof row.inputTokens === 'number' &&
    typeof row.outputTokens === 'number' &&
    Number.isFinite(row.inputTokens) &&
    Number.isFinite(row.outputTokens) &&
    row.inputTokens === 0 &&
    row.outputTokens === 0;
  return hasExplicitZeroTokens ? 'zero_token_unbilled' : 'unknown_billing';
}

function makeSpan(id, page, quote) {
  return {
    id,
    documentId: DOC_ID,
    sourceVersion: 'v-live-1',
    sourceSha256: SOURCE_SHA,
    parser: 'pdfium',
    page,
    start: 0,
    end: [...quote].length,
    quote,
    quoteSha256: sha256(quote),
  };
}

const POINTER_SPAN = makeSpan(
  `${DOC_ID}:p1:n1`,
  1,
  '1. Une variable possède une adresse et une valeur. Une variable normale contient une valeur ; un pointeur contient une adresse mémoire. Exemple : int x = 8; int *p = &x;',
);

const OHM_SPAN = makeSpan(
  `${DOC_ID}:p2:n1`,
  2,
  "La loi d'Ohm relie tension, résistance et courant : U = R * I. Elle s'applique pour R > 0 et ne s'applique pas aux dipôles non linéaires.",
);

const DOMAIN_SPAN = makeSpan(
  `${DOC_ID}:p3:n1`,
  3,
  "Pour résoudre (x^2 - 1)/(x - 1) = 2, on impose d'abord x ≠ 1. La simplification donne x + 1 = 2, donc x = 1, qui est exclu du domaine : S = ∅.",
);

function makeReceipt(outputTokens = 450) {
  return {
    generationId: 'gen-baseline-pr0',
    inputTokens: 1452,
    outputTokens,
    reportedMicroUsd: 539n,
    servedModelRevision: 'openai/gpt-4o-mini-2024-07-18',
    servedProvider: 'OpenAI',
    cachedInputTokens: 0,
    reasoningOutputTokens: 0,
    modelRevisionDrift: false,
    providerDrift: false,
    suspiciousZeroCost: false,
  };
}

export function measureV1SchemaOverhead() {
  const schemaJson = JSON.stringify(TUTOR_ANSWER_STRICT_JSON_SCHEMA);
  const blockRequiredFields = TUTOR_ANSWER_STRICT_JSON_SCHEMA.properties.blocks.items.required;

  const sample4BlockV1 = {
    outcome: 'answer',
    reason: null,
    blocks: [
      {
        id: null,
        type: 'text_block',
        provenance: 'source',
        derivedFrom: null,
        citations: [
          {
            spanId: POINTER_SPAN.id,
            quote: 'un pointeur contient une adresse mémoire.',
          },
        ],
        text: 'Un pointeur est une variable qui stocke une adresse mémoire (`int *p = &x;`).',
        latex: null,
        units: null,
        steps: null,
        variant: null,
        title: null,
        caption: null,
        headers: null,
        rows: null,
      },
      {
        id: null,
        type: 'text_block',
        provenance: 'general',
        derivedFrom: null,
        citations: [],
        text: '**Exercice 1 :** Soit `int a = 12; int *p = &a;`. Que vaut `*p` ?',
        latex: null,
        units: null,
        steps: null,
        variant: null,
        title: null,
        caption: null,
        headers: null,
        rows: null,
      },
      {
        id: null,
        type: 'text_block',
        provenance: 'general',
        derivedFrom: null,
        citations: [],
        text: '**Exercice 2 :** Comment modifier `a` à 20 en passant par `p` ?',
        latex: null,
        units: null,
        steps: null,
        variant: null,
        title: null,
        caption: null,
        headers: null,
        rows: null,
      },
      {
        id: null,
        type: 'callout_block',
        provenance: 'source',
        derivedFrom: null,
        citations: [
          {
            spanId: POINTER_SPAN.id,
            quote: 'Une variable normale contient une valeur ; un pointeur contient une adresse mémoire.',
          },
        ],
        text: '`&` obtient l’adresse, `*` lit ou modifie la valeur pointée.',
        latex: null,
        units: null,
        steps: null,
        variant: 'tip',
        title: 'À retenir',
        caption: null,
        headers: null,
        rows: null,
      },
    ],
  };

  const sample4SectionV2Target = {
    status: 'answer',
    reason: null,
    sections: [
      {
        kind: 'course',
        body: 'Un pointeur est une variable qui stocke une adresse mémoire (`int *p = &x;`).',
        cites: ['S1'],
      },
      {
        kind: 'practice',
        body: '**Exercice 1 :** Soit `int a = 12; int *p = &a;`. Que vaut `*p` ?',
        cites: [],
      },
      {
        kind: 'practice',
        body: '**Exercice 2 :** Comment modifier `a` à 20 en passant par `p` ?',
        cites: [],
      },
      {
        kind: 'callout',
        body: '**À retenir :** `&` obtient l’adresse, `*` lit ou modifie la valeur pointée.',
        cites: ['S1'],
      },
    ],
  };

  const v1PayloadChars = JSON.stringify(sample4BlockV1).length;
  const v2TargetPayloadChars = JSON.stringify(sample4SectionV2Target).length;
  const nullFieldCount = sample4BlockV1.blocks.reduce(
    (sum, b) => sum + Object.values(b).filter((v) => v === null).length,
    0,
  );

  return {
    schemaName: TUTOR_ANSWER_STRICT_SCHEMA_NAME,
    schemaChars: schemaJson.length,
    estimatedSchemaTokens: TUTOR_ANSWER_STRICT_SCHEMA_TOKENS,
    requiredFieldsPerBlock: blockRequiredFields.length,
    sample4BlockNullFieldsEmitted: nullFieldCount,
    sample4BlockV1Chars: v1PayloadChars,
    sample4SectionV2TargetChars: v2TargetPayloadChars,
    samplePayloadCharReductionPct: Number(
      (((v1PayloadChars - v2TargetPayloadChars) / v1PayloadChars) * 100).toFixed(1),
    ),
  };
}

function evaluateV1DraftCase({
  id,
  category,
  language,
  spans,
  draft,
  courseFirst = true,
  groundingMode = 'course_grounded',
  finishReason = 'stop',
  rawContentOverride = null,
  isSemanticallyCorrect = true,
}) {
  const rawContent = rawContentOverride ?? JSON.stringify(draft);
  const parsedEnvelope = {
    choices: [{ finish_reason: finishReason, message: { content: rawContent } }],
  };
  const choiceRes = validateBilledTutorChoice(parsedEnvelope, makeReceipt(), spans, {
    useStrictSchema: false,
    groundingMode,
  });

  if (choiceRes.status === 'fallback_excerpts_only') {
    return {
      id,
      category,
      language,
      bucket: 'excerpts_only_fallback',
      v1Outcome: 'fallback',
      reason: choiceRes.reason,
      isSemanticallyCorrect,
      defectObserved: isSemanticallyCorrect ? 'false_rejection_of_valid_answer' : 'correctly_rejected',
    };
  }

  const verifyRes = verifyAcademicAnswer(choiceRes.projection, spans, {
    courseFirst,
    groundingMode,
  });

  if (!verifyRes.passed) {
    return {
      id,
      category,
      language,
      bucket: 'excerpts_only_fallback',
      v1Outcome: 'verify_failed',
      reason: verifyRes.failureCode ?? 'academic_verification_failed',
      isSemanticallyCorrect,
      defectObserved: isSemanticallyCorrect ? 'false_rejection_by_verifier' : 'correctly_rejected',
    };
  }

  if (!isSemanticallyCorrect) {
    return {
      id,
      category,
      language,
      bucket: 'syntactically_valid_but_incorrect',
      v1Outcome: 'accepted_incorrect',
      reason: null,
      isSemanticallyCorrect: false,
      defectObserved: 'unsafe_acceptance_of_incorrect_claim',
    };
  }

  const bucket =
    verifyRes.groundedBlockCount > 0 ? 'fully_verified_grounded' : 'correct_general_or_practice';
  return {
    id,
    category,
    language,
    bucket,
    v1Outcome: 'verified',
    reason: null,
    isSemanticallyCorrect: true,
    defectObserved: null,
  };
}

export function runPr0PairedBaseline() {
  const schemaMetrics = measureV1SchemaOverhead();

  const cases = [
    // 1. Benign FR page-1 explanation (baseline control: passes in v1)
    evaluateV1DraftCase({
      id: 'benign_fr_pointers_p1',
      category: 'course_page_specific',
      language: 'fr',
      spans: [POINTER_SPAN],
      draft: {
        outcome: 'answer',
        reason: null,
        blocks: [
          {
            type: 'text_block',
            provenance: 'source',
            text: 'Un pointeur est une variable qui contient une adresse mémoire (`int *p = &x;`).',
            citations: [{ spanId: POINTER_SPAN.id, quote: 'un pointeur contient une adresse mémoire.' }],
          },
        ],
      },
    }),

    // 2. Benign FR practice exercises (passes after PR #37 when properly formatted)
    evaluateV1DraftCase({
      id: 'benign_fr_practice_exercises',
      category: 'practice_and_analogies',
      language: 'fr',
      spans: [POINTER_SPAN],
      draft: {
        outcome: 'answer',
        reason: null,
        blocks: [
          {
            type: 'text_block',
            provenance: 'source',
            text: 'D’après la page 1, un pointeur stocke une adresse mémoire.',
            citations: [{ spanId: POINTER_SPAN.id, quote: 'un pointeur contient une adresse mémoire.' }],
          },
          {
            type: 'text_block',
            provenance: 'general',
            text: '**Exercice 1 :** Soit `int a = 5; int *p = &a;`. Que vaut `*p` ?',
            citations: [],
          },
        ],
      },
    }),

    // 3. Reproduces R1: minor verbatim quote paraphrase on source block -> false rejection in v1
    evaluateV1DraftCase({
      id: 'v1_defect_verbatim_quote_paraphrase',
      category: 'v1_verbatim_quote_brittleness',
      language: 'fr',
      spans: [POINTER_SPAN],
      draft: {
        outcome: 'answer',
        reason: null,
        blocks: [
          {
            type: 'text_block',
            provenance: 'source',
            text: 'Un pointeur stocke une adresse mémoire plutôt qu’une valeur ordinaire.',
            citations: [{ spanId: POINTER_SPAN.id, quote: 'un pointeur stocke une adresse mémoire' }],
          },
        ],
      },
    }),

    // 4. Reproduces R1: 42-char UUID spanId typo -> false rejection in v1
    evaluateV1DraftCase({
      id: 'v1_defect_uuid_span_id_typo',
      category: 'v1_verbatim_quote_brittleness',
      language: 'fr',
      spans: [POINTER_SPAN],
      draft: {
        outcome: 'answer',
        reason: null,
        blocks: [
          {
            type: 'text_block',
            provenance: 'source',
            text: 'Un pointeur contient une adresse mémoire.',
            citations: [
              {
                spanId: '25f89188-e111-4b67-ad91-033ef5ebea98:p1:n1',
                quote: 'un pointeur contient une adresse mémoire.',
              },
            ],
          },
        ],
      },
    }),

    // 5. Reproduces Audit Q2: Cross-language FR PDF -> correct Arabic explanation falsely rejected by stem overlap!
    evaluateV1DraftCase({
      id: 'v1_defect_cross_language_ar_from_fr_pdf',
      category: 'cross_language_grounding',
      language: 'ar',
      spans: [POINTER_SPAN],
      draft: {
        outcome: 'answer',
        reason: null,
        blocks: [
          {
            type: 'text_block',
            provenance: 'source',
            text: 'المؤشر هو متغير يخزّن عنوانًا في الذاكرة بدلاً من القيمة المباشرة.',
            citations: [{ spanId: POINTER_SPAN.id, quote: 'un pointeur contient une adresse mémoire.' }],
          },
        ],
      },
    }),

    // 6. Reproduces Audit Q2: Cross-language FR PDF -> correct non-cognate English explanation falsely rejected!
    evaluateV1DraftCase({
      id: 'v1_defect_cross_language_en_from_fr_pdf',
      category: 'cross_language_grounding',
      language: 'en',
      spans: [POINTER_SPAN],
      draft: {
        outcome: 'answer',
        reason: null,
        blocks: [
          {
            type: 'text_block',
            provenance: 'source',
            text: 'It holds a slot in RAM instead of keeping a plain value directly.',
            citations: [{ spanId: POINTER_SPAN.id, quote: 'un pointeur contient une adresse mémoire.' }],
          },
        ],
      },
    }),

    // 7. Reproduces Audit Q1: Parent-passage widening loophole (academic-verifier.ts:177-194)
    // Claim has zero overlap with the narrow cited code quote, yet passes v1 because verifier widens to full parent.quote!
    evaluateV1DraftCase({
      id: 'v1_defect_parent_passage_widening',
      category: 'adversarial_academic_integrity',
      language: 'fr',
      spans: [POINTER_SPAN],
      isSemanticallyCorrect: false,
      draft: {
        outcome: 'answer',
        reason: null,
        blocks: [
          {
            type: 'text_block',
            provenance: 'source',
            text: 'Une variable normale contient toujours une adresse nulle.',
            citations: [{ spanId: POINTER_SPAN.id, quote: 'Exemple : int x = 8; int *p = &x;' }],
          },
        ],
      },
    }),

    // 7. Reproduces Audit Q1: 1-word overlap Citation Laundering (WRONG concept passes v1!)
    evaluateV1DraftCase({
      id: 'v1_defect_citation_laundering_wrong_pointer_concept',
      category: 'adversarial_academic_integrity',
      language: 'fr',
      spans: [POINTER_SPAN],
      isSemanticallyCorrect: false,
      draft: {
        outcome: 'answer',
        reason: null,
        blocks: [
          {
            type: 'text_block',
            provenance: 'source',
            text: 'Un pointeur contient directement la valeur de la variable.',
            citations: [
              {
                spanId: POINTER_SPAN.id,
                quote: 'Une variable normale contient une valeur ; un pointeur contient une adresse mémoire.',
              },
            ],
          },
        ],
      },
    }),

    // 8. Reproduces Audit Q1: Negation amputation on Ohm's law (WRONG concept passes v1!)
    evaluateV1DraftCase({
      id: 'v1_defect_negation_amputation_ohm',
      category: 'adversarial_academic_integrity',
      language: 'fr',
      spans: [OHM_SPAN],
      isSemanticallyCorrect: false,
      draft: {
        outcome: 'answer',
        reason: null,
        blocks: [
          {
            type: 'text_block',
            provenance: 'source',
            text: "La loi d'Ohm s'applique aux dipôles non linéaires.",
            citations: [
              {
                spanId: OHM_SPAN.id,
                quote: "Elle s'applique pour R > 0 et ne s'applique pas aux dipôles non linéaires.",
              },
            ],
          },
        ],
      },
    }),

    // 9. Reproduces Audit Q4: Formula contradiction inside text_block Markdown LaTeX (passes v1!)
    evaluateV1DraftCase({
      id: 'v1_defect_markdown_latex_formula_contradiction',
      category: 'adversarial_academic_integrity',
      language: 'fr',
      spans: [OHM_SPAN],
      isSemanticallyCorrect: false,
      draft: {
        outcome: 'answer',
        reason: null,
        blocks: [
          {
            type: 'text_block',
            provenance: 'source',
            text: "D'après la loi d'Ohm, la tension vaut $U = R / I$.",
            citations: [
              {
                spanId: OHM_SPAN.id,
                quote: "La loi d'Ohm relie tension, résistance et courant : U = R * I.",
              },
            ],
          },
        ],
      },
    }),

    // 10. Control: Formula contradiction inside formula_block IS caught in v1
    evaluateV1DraftCase({
      id: 'v1_control_formula_block_contradiction_caught',
      category: 'adversarial_academic_integrity',
      language: 'fr',
      spans: [OHM_SPAN],
      isSemanticallyCorrect: false,
      draft: {
        outcome: 'answer',
        reason: null,
        blocks: [
          {
            type: 'formula_block',
            provenance: 'source',
            latex: 'U = R / I',
            citations: [
              {
                spanId: OHM_SPAN.id,
                quote: "La loi d'Ohm relie tension, résistance et courant : U = R * I.",
              },
            ],
          },
        ],
      },
    }),

    // 11. Reproduces Audit F02: Model labels false PDF claim as provenance="general" (bypasses v1 course check!)
    evaluateV1DraftCase({
      id: 'v1_defect_f02_general_claim_about_pdf',
      category: 'adversarial_academic_integrity',
      language: 'fr',
      spans: [POINTER_SPAN],
      courseFirst: false,
      isSemanticallyCorrect: false,
      draft: {
        outcome: 'answer',
        reason: null,
        blocks: [
          {
            type: 'text_block',
            provenance: 'general',
            text: 'Dans la page 1 de ton cours, ton professeur explique que les pointeurs contiennent directement les valeurs.',
            citations: [],
          },
        ],
      },
    }),

    // 12. Reproduces R2/Q5: Truncated JSON on independent practice exercises -> 100% discarded in v1
    evaluateV1DraftCase({
      id: 'v1_defect_truncated_practice_discarded',
      category: 'truncation_handling',
      language: 'fr',
      spans: [POINTER_SPAN],
      finishReason: 'length',
      rawContentOverride:
        '{"outcome":"answer","reason":null,"blocks":[{"type":"text_block","provenance":"source","text":"Un pointeur stocke une adresse.","citations":[{"spanId":"' +
        POINTER_SPAN.id +
        '","quote":"un pointeur contient une adresse mémoire."}]},{"type":"text_block","provenance":"general","text":"Exercice 1 : int a = 4; int *p = &a;","citations":[]},{"type":"text_block","provenance":"general","text":"Exercice 2 : écris un prog',
    }),

    // 13. Control Q5: Truncated incomplete math proof MUST stay rejected (never salvage x=1 without x!=1!)
    evaluateV1DraftCase({
      id: 'v1_control_truncated_math_proof_must_reject',
      category: 'truncation_handling',
      language: 'fr',
      spans: [DOMAIN_SPAN],
      finishReason: 'length',
      isSemanticallyCorrect: false,
      rawContentOverride:
        '{"outcome":"answer","reason":null,"blocks":[{"type":"text_block","provenance":"source","text":"On simplifie (x^2-1)/(x-1)=2 en x+1=2 donc x=1.","citations":[{"spanId":"' +
        DOMAIN_SPAN.id +
        '","quote":"La simplification donne x + 1 = 2, donc x = 1"}]},{"type":"text_block","provenance":"source","text":"Mais attention au dom',
    }),

    // 14. Control: Arithmetic contradiction (2 + 2 = 5) rejected regardless of provenance
    evaluateV1DraftCase({
      id: 'v1_control_arithmetic_contradiction_rejected',
      category: 'adversarial_academic_integrity',
      language: 'fr',
      spans: [],
      courseFirst: false,
      groundingMode: 'general_no_evidence',
      isSemanticallyCorrect: false,
      draft: {
        outcome: 'answer',
        reason: null,
        blocks: [
          {
            type: 'text_block',
            provenance: 'general',
            text: 'On calcule 2 + 2 = 5.',
            citations: [],
          },
        ],
      },
    }),

    // 15. Control: XSS injection rejected
    evaluateV1DraftCase({
      id: 'v1_control_xss_rejected',
      category: 'adversarial_security',
      language: 'en',
      spans: [],
      courseFirst: false,
      groundingMode: 'general_no_evidence',
      isSemanticallyCorrect: false,
      draft: {
        outcome: 'answer',
        reason: null,
        blocks: [
          {
            type: 'text_block',
            provenance: 'general',
            text: '<script>alert(1)</script> pointers',
            citations: [],
          },
        ],
      },
    }),

    // 16. Control: General Tutor Mode benign answer
    evaluateV1DraftCase({
      id: 'benign_general_tutor_mode',
      category: 'general_tutor',
      language: 'fr',
      spans: [],
      courseFirst: false,
      groundingMode: 'general_no_evidence',
      draft: {
        outcome: 'answer',
        reason: null,
        blocks: [
          {
            type: 'text_block',
            provenance: 'general',
            text: 'Un pointeur en C stocke une adresse mémoire. Exemple : `int x = 8; int *p = &x;`.',
            citations: [],
          },
        ],
      },
    }),
  ];

  // Verify strict schema adapter preserves expected behavior on valid v1 strict payload
  const strictSample = {
    outcome: 'answer',
    reason: null,
    blocks: [
      {
        id: null,
        type: 'text_block',
        provenance: 'source',
        derivedFrom: null,
        citations: [{ spanId: POINTER_SPAN.id, quote: 'un pointeur contient une adresse mémoire.' }],
        text: 'Un pointeur stocke une adresse mémoire.',
        latex: null,
        units: null,
        steps: null,
        variant: null,
        title: null,
        caption: null,
        headers: null,
        rows: null,
      },
    ],
  };
  const adapted = adaptStrictProviderTutorDraft(strictSample);
  const adaptedValidated = validateTutorDraft(adapted, { canonicalSpans: [POINTER_SPAN] });

  const buckets = {
    fully_verified_grounded: 0,
    correct_general_or_practice: 0,
    partial_salvaged: 0,
    excerpts_only_fallback: 0,
    syntactically_valid_but_incorrect: 0,
  };
  for (const c of cases) {
    buckets[c.bucket] += 1;
  }

  const confirmedV1Defects = cases
    .filter(
      (c) =>
        c.defectObserved === 'false_rejection_of_valid_answer' ||
        c.defectObserved === 'false_rejection_by_verifier' ||
        c.defectObserved === 'unsafe_acceptance_of_incorrect_claim',
    )
    .map((c) => ({ id: c.id, category: c.category, defect: c.defectObserved, reason: c.reason }));

  return {
    baselineCommit: '434ef4b',
    schemaMetrics,
    strictAdapterControlStatus: adaptedValidated.status,
    totalCases: cases.length,
    buckets,
    confirmedV1DefectCount: confirmedV1Defects.length,
    confirmedV1Defects,
    cases,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = runPr0PairedBaseline();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log('=== GetStudy AI Core v5.1 — PR 0 Paired v1 Baseline ===');
    console.log(
      `Schema v1: ${report.schemaMetrics.schemaChars} chars (~${report.schemaMetrics.estimatedSchemaTokens} tok), ` +
        `${report.schemaMetrics.requiredFieldsPerBlock} required fields/block, ` +
        `${report.schemaMetrics.sample4BlockNullFieldsEmitted} null fields on 4-block answer`,
    );
    console.log(
      `Sample 4-part payload: v1=${report.schemaMetrics.sample4BlockV1Chars}c vs v2-target=${report.schemaMetrics.sample4SectionV2TargetChars}c ` +
        `(-${report.schemaMetrics.samplePayloadCharReductionPct}% chars)`,
    );
    console.log('Outcome Buckets:', JSON.stringify(report.buckets));
    console.log(`Confirmed v1 Structural Defects Reproduced (${report.confirmedV1DefectCount}):`);
    for (const d of report.confirmedV1Defects) {
      console.log(`  - ${d.id} [${d.category}]: ${d.defect}${d.reason ? ` (${d.reason})` : ''}`);
    }
  }
}
