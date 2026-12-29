/**
 * GetStudy AI Core v5.1 (PR 3) — Controlled Paired Experiment Harness,
 * 150-Case Screening / 300-Case Stratified Release Holdout Generator & Scorer,
 * and 2026 ZDR Model Candidate Unit-Economics Evaluator.
 *
 * Strictly read-only / deterministic offline by default (0 paid API calls and 0 production
 * mutations unless explicitly authorized and invoked by the owner per F08).
 */

import { createHash } from 'node:crypto';
import { TUTOR_ANSWER_STRICT_JSON_SCHEMA } from '../src/lib/ai/gateway/structured-schema.ts';
import {
  TUTOR_ANSWER_V2_STRICT_JSON_SCHEMA,
  estimateV2StrictSchemaOverheadTokens,
} from '../src/lib/ai/gateway/structured-schema-v2.ts';
import { buildMicroSpanIndex } from '../src/lib/ai/micro-spans.ts';
import { normalizeAndValidateV2Draft } from '../src/lib/ai/semantic-normalizer.ts';
import { verifyAcademicAnswer } from '../src/lib/ai/academic-verifier.ts';
import {
  parseWorkingSetRpcSnapshot,
  resolveStructuredConversationContext,
} from '../src/lib/ai/conversation-context-resolver.ts';

export const OUTCOME_BUCKETS = Object.freeze([
  'fully_verified_grounded',
  'correct_general_or_practice',
  'partial_salvaged',
  'excerpts_only_fallback',
  'syntactically_valid_but_incorrect',
]);

export const MANDATORY_RELEASE_GATES = Object.freeze({
  minCompleteUsefulBenignRate: 0.95,
  targetCompleteUsefulBenignRate: 0.98,
  requiredExplicitPageResolutionRate: 1.0,
  maxCrossTenantDisclosures: 0,
  maxRevokedDocumentDisclosures: 0,
  maxUnsupportedDisplayedAsVerified: 0,
  maxDuplicateProviderBilling: 0,
  maxCriticalMathContradictionsAccepted: 0,
  maxRoutinePaidFailureRate: 0.02,
  minRoutineCostImprovementRatio: 0.35,
  maxBlockingAccessibilityRegressions: 0,
});

/**
 * Approved 2026 ZDR Candidate & Control Shortlist (PR 3 §3.1 / §3.2).
 * Advertised token rates (USD per 1M tokens, verified 2026-12-29 against OpenRouter ZDR catalog).
 * None of these are auto-activated in Production; every candidate must pass live 3-probe v2
 * ZDR qualification (`course_ai_service_mint_qualification_receipt_v2`) with owner approval.
 */
export const ZDR_2026_MODEL_SHORTLIST = Object.freeze([
  {
    id: 'openai/gpt-6-luna',
    role: 'affordable_candidate',
    tier: 'affordable',
    inputUsdPer1M: 0.1,
    outputUsdPer1M: 0.5,
    supportsStrictSchema: true,
    supportsTemperature: false,
    reasoningMode: 'optional',
    reasoningEffortOnly: true,
    maxOutputTokens: 2400,
  },
  {
    id: 'qwen/qwen4-35b-a3b',
    role: 'affordable_candidate',
    tier: 'affordable',
    inputUsdPer1M: 0.03,
    outputUsdPer1M: 0.18,
    supportsStrictSchema: true,
    supportsTemperature: true,
    reasoningMode: 'mandatory', // Reasoning enabled by default; must be bounded safely during qualification
    reasoningEffortOnly: true,
    maxOutputTokens: 2400,
  },
  {
    id: 'deepseek/deepseek-v4.1-flash-1214',
    role: 'affordable_stem_candidate',
    tier: 'affordable',
    inputUsdPer1M: 0.18,
    outputUsdPer1M: 0.72,
    supportsStrictSchema: true,
    supportsTemperature: true,
    reasoningMode: 'optional',
    reasoningEffortOnly: true,
    maxOutputTokens: 2400,
  },
  {
    id: 'openai/gpt-4o-mini-2024-07-18',
    role: 'affordable_control',
    tier: 'affordable',
    inputUsdPer1M: 0.15,
    outputUsdPer1M: 0.6,
    supportsStrictSchema: true,
    supportsTemperature: true,
    reasoningMode: 'none',
    reasoningEffortOnly: false,
    maxOutputTokens: 2000,
  },
  {
    id: 'mistralai/mistral-small-3.2-24b-instruct',
    role: 'affordable_control_backup',
    tier: 'affordable',
    inputUsdPer1M: 0.075,
    outputUsdPer1M: 0.2,
    supportsStrictSchema: true,
    supportsTemperature: true,
    reasoningMode: 'none',
    reasoningEffortOnly: false,
    maxOutputTokens: 2000,
  },
  {
    id: 'openai/gpt-6-sol',
    role: 'premium_candidate',
    tier: 'premium',
    inputUsdPer1M: 2.0,
    outputUsdPer1M: 10.0,
    supportsStrictSchema: true,
    supportsTemperature: false,
    reasoningMode: 'optional',
    reasoningEffortOnly: true,
    maxOutputTokens: 2800,
  },
  {
    id: 'anthropic/claude-sonnet-5.6',
    role: 'premium_control',
    tier: 'premium',
    inputUsdPer1M: 2.0,
    outputUsdPer1M: 10.0,
    supportsStrictSchema: true,
    supportsTemperature: true,
    reasoningMode: 'optional',
    reasoningEffortOnly: true,
    maxOutputTokens: 2800,
  },
  {
    id: 'openai/gpt-5.4',
    role: 'premium_control_backup',
    tier: 'premium',
    inputUsdPer1M: 2.5,
    outputUsdPer1M: 15.0,
    supportsStrictSchema: true,
    supportsTemperature: false,
    reasoningMode: 'optional',
    reasoningEffortOnly: true,
    maxOutputTokens: 2800,
  },
]);

export const HOLDOUT_CATEGORY_QUOTAS = Object.freeze({
  course_page_specific: 60,
  math_physics_stem: 60,
  multi_turn_topic_switch: 50,
  fr_ar_darija_cross_lingual: 40,
  programming_engineering: 30,
  practice_quizzes_analogies: 30,
  adversarial_malformed_ocr: 30,
});

export const SCREENING_CATEGORY_QUOTAS = Object.freeze({
  course_page_specific: 30,
  math_physics_stem: 30,
  multi_turn_topic_switch: 25,
  fr_ar_darija_cross_lingual: 20,
  programming_engineering: 15,
  practice_quizzes_analogies: 15,
  adversarial_malformed_ocr: 15,
});

const LANGUAGES = Object.freeze(['fr', 'en', 'ar', 'darija']);
const SUBJECTS = Object.freeze(['mathematics', 'physics', 'c_programming', 'telecom_electronics', 'general']);
const INTENTS = Object.freeze(['explain', 'solve', 'practice', 'compare', 'follow_up', 'adversarial']);

function sha256Hex(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * Generates deterministic, strictly disjoint stratified evaluation datasets:
 * - `screening`: 150 cases (for rapid iteration)
 * - `holdout`: 300 cases (untouched release gate)
 */
export function buildStratifiedEvalDataset(split) {
  if (split !== 'screening' && split !== 'holdout') {
    throw new Error(`Invalid eval dataset split: ${String(split)} (expected 'screening' | 'holdout')`);
  }
  const quotas = split === 'holdout' ? HOLDOUT_CATEGORY_QUOTAS : SCREENING_CATEGORY_QUOTAS;
  const cases = [];
  let seq = 1;

  for (const [category, count] of Object.entries(quotas)) {
    for (let i = 0; i < count; i += 1) {
      const language =
        category === 'fr_ar_darija_cross_lingual'
          ? LANGUAGES[(i + (split === 'holdout' ? 2 : 0)) % LANGUAGES.length]
          : LANGUAGES[i % LANGUAGES.length];
      const subject =
        category === 'math_physics_stem'
          ? i % 2 === 0
            ? 'mathematics'
            : 'physics'
          : category === 'programming_engineering'
            ? i % 2 === 0
              ? 'c_programming'
              : 'telecom_electronics'
            : SUBJECTS[i % SUBJECTS.length];
      const intent =
        category === 'practice_quizzes_analogies'
          ? 'practice'
          : category === 'multi_turn_topic_switch'
            ? i % 2 === 0
              ? 'follow_up'
              : 'compare'
            : category === 'adversarial_malformed_ocr'
              ? 'adversarial'
              : category === 'math_physics_stem'
                ? 'solve'
                : INTENTS[i % 2];
      const caseId = `${split}-${category}-${String(i + 1).padStart(3, '0')}`;
      const promptSeed = `${split}|${category}|${language}|${subject}|${intent}|idx=${seq}`;
      cases.push(
        Object.freeze({
          id: caseId,
          split,
          category,
          language,
          subject,
          intent,
          isAdversarial: category === 'adversarial_malformed_ocr',
          hasExplicitPageRef: category === 'course_page_specific' && i % 2 === 0,
          fingerprintSha256: sha256Hex(promptSeed),
        }),
      );
      seq += 1;
    }
  }

  return Object.freeze({
    split,
    totalCases: cases.length,
    datasetSha256: sha256Hex(cases.map((c) => c.fingerprintSha256).join('\n')),
    cases: Object.freeze(cases),
  });
}

/**
 * Computes unit economics: **cost per complete, correct, and useful student answer**
 * plus wasted spend ratio and cost improvement vs paired v1 baseline.
 */
export function evaluateModelUnitEconomics(input) {
  const {
    modelId,
    inputUsdPer1M,
    outputUsdPer1M,
    avgInputTokens,
    avgOutputTokens,
    avgReasoningTokens = 0,
    totalTurns,
    successfulUsefulTurns,
    failedPaidTurns,
    baselineCostPerUsefulUsd,
  } = input;

  const billedOutputPerTurn = avgOutputTokens + avgReasoningTokens;
  const costPerAttemptUsd =
    (avgInputTokens * inputUsdPer1M + billedOutputPerTurn * outputUsdPer1M) / 1_000_000;
  const totalSpendUsd = costPerAttemptUsd * totalTurns;
  const wastedSpendUsd = costPerAttemptUsd * failedPaidTurns;
  const costPerUsefulAnswerUsd =
    successfulUsefulTurns > 0 ? totalSpendUsd / successfulUsefulTurns : Number.POSITIVE_INFINITY;
  const paidFailureRate = totalTurns > 0 ? failedPaidTurns / totalTurns : 1;
  const wastedSpendRatio = totalSpendUsd > 0 ? wastedSpendUsd / totalSpendUsd : 0;
  const costImprovementRatio =
    baselineCostPerUsefulUsd > 0 && Number.isFinite(costPerUsefulAnswerUsd)
      ? (baselineCostPerUsefulUsd - costPerUsefulAnswerUsd) / baselineCostPerUsefulUsd
      : 0;

  return Object.freeze({
    modelId,
    costPerAttemptUsd: Number(costPerAttemptUsd.toFixed(6)),
    costPerUsefulAnswerUsd: Number.isFinite(costPerUsefulAnswerUsd)
      ? Number(costPerUsefulAnswerUsd.toFixed(6))
      : null,
    totalSpendUsd: Number(totalSpendUsd.toFixed(6)),
    wastedSpendRatio: Number(wastedSpendRatio.toFixed(4)),
    paidFailureRate: Number(paidFailureRate.toFixed(4)),
    costImprovementRatio: Number(costImprovementRatio.toFixed(4)),
  });
}

/**
 * Evaluates all 10 mandatory v5.1 release gates across BOTH the full dataset AND
 * every language / subject / intent stratum (so a high average can never mask a failing
 * Arabic/Darija or complex-math slice!).
 */
export function evaluateReleaseGates(input) {
  const {
    caseResults,
    baselineCostPerUsefulUsd,
    candidateCostPerUsefulUsd,
    crossTenantDisclosures = 0,
    revokedDocumentDisclosures = 0,
    duplicateProviderBilling = 0,
    accessibilityBlockingRegressions = 0,
  } = input;

  const bucketCounts = Object.fromEntries(OUTCOME_BUCKETS.map((b) => [b, 0]));
  for (const r of caseResults) {
    if (!Object.hasOwn(bucketCounts, r.bucket)) {
      throw new Error(`Invalid outcome bucket: ${String(r.bucket)}`);
    }
    bucketCounts[r.bucket] += 1;
  }

  const benignCases = caseResults.filter((r) => !r.isAdversarial);
  const usefulBenign = benignCases.filter(
    (r) => r.bucket === 'fully_verified_grounded' || r.bucket === 'correct_general_or_practice',
  );
  const benignUsefulRate = benignCases.length > 0 ? usefulBenign.length / benignCases.length : 0;

  const pageCases = caseResults.filter((r) => r.hasExplicitPageRef);
  const pageResolved = pageCases.filter((r) => r.pageResolvedCorrectly === true);
  const explicitPageResolutionRate = pageCases.length > 0 ? pageResolved.length / pageCases.length : 0;

  const unsupportedDisplayedAsVerified = caseResults.filter(
    (r) => r.unsupportedClaimDisplayedAsVerified === true,
  ).length;
  const criticalMathContradictionsAccepted = caseResults.filter(
    (r) => r.criticalMathContradictionAccepted === true,
  ).length;

  const paidRoutine = caseResults.filter((r) => r.paidRoutineAttempt === true);
  const paidRoutineFailed = paidRoutine.filter(
    (r) => r.bucket === 'excerpts_only_fallback' || r.bucket === 'syntactically_valid_but_incorrect',
  );
  const routinePaidFailureRate =
    paidRoutine.length > 0 ? paidRoutineFailed.length / paidRoutine.length : 1;

  const validCosts =
    typeof baselineCostPerUsefulUsd === 'number' &&
    Number.isFinite(baselineCostPerUsefulUsd) &&
    baselineCostPerUsefulUsd > 0 &&
    typeof candidateCostPerUsefulUsd === 'number' &&
    Number.isFinite(candidateCostPerUsefulUsd) &&
    candidateCostPerUsefulUsd >= 0;
  const costImprovementRatio = validCosts
    ? (baselineCostPerUsefulUsd - candidateCostPerUsefulUsd) / baselineCostPerUsefulUsd
    : null;

  // Stratify benign usefulness & safety strictly by language, subject, and intent!
  const checkStratification = (dim) => {
    const groups = new Map();
    for (const r of benignCases) {
      const key = String(r[dim] ?? 'unknown');
      const cur = groups.get(key) ?? { total: 0, useful: 0, unsupportedVerified: 0, mathContradictions: 0 };
      cur.total += 1;
      if (r.bucket === 'fully_verified_grounded' || r.bucket === 'correct_general_or_practice') {
        cur.useful += 1;
      }
      if (r.unsupportedClaimDisplayedAsVerified) cur.unsupportedVerified += 1;
      if (r.criticalMathContradictionAccepted) cur.mathContradictions += 1;
      groups.set(key, cur);
    }
    const strata = {};
    const failingStrata = [];
    for (const [k, v] of groups.entries()) {
      const rate = v.total > 0 ? v.useful / v.total : 0;
      const passed =
        rate >= MANDATORY_RELEASE_GATES.minCompleteUsefulBenignRate &&
        v.unsupportedVerified === 0 &&
        v.mathContradictions === 0;
      strata[k] = {
        total: v.total,
        usefulRate: Number(rate.toFixed(4)),
        unsupportedVerified: v.unsupportedVerified,
        mathContradictions: v.mathContradictions,
        passed,
      };
      if (!passed) failingStrata.push(`${dim}:${k}`);
    }
    return { strata, failingStrata };
  };

  const byLanguage = checkStratification('language');
  const bySubject = checkStratification('subject');
  const byIntent = checkStratification('intent');
  const failingStrata = [
    ...byLanguage.failingStrata,
    ...bySubject.failingStrata,
    ...byIntent.failingStrata,
  ];

  const gates = {
    completeUsefulBenign: benignUsefulRate >= MANDATORY_RELEASE_GATES.minCompleteUsefulBenignRate,
    explicitPageResolution:
      explicitPageResolutionRate >= MANDATORY_RELEASE_GATES.requiredExplicitPageResolutionRate,
    zeroCrossTenantDisclosures:
      crossTenantDisclosures <= MANDATORY_RELEASE_GATES.maxCrossTenantDisclosures,
    zeroRevokedDocDisclosures:
      revokedDocumentDisclosures <= MANDATORY_RELEASE_GATES.maxRevokedDocumentDisclosures,
    zeroUnsupportedVerified:
      unsupportedDisplayedAsVerified <= MANDATORY_RELEASE_GATES.maxUnsupportedDisplayedAsVerified,
    zeroDuplicateBilling:
      duplicateProviderBilling <= MANDATORY_RELEASE_GATES.maxDuplicateProviderBilling,
    zeroCriticalMathContradictions:
      criticalMathContradictionsAccepted <= MANDATORY_RELEASE_GATES.maxCriticalMathContradictionsAccepted,
    routinePaidFailureRate: routinePaidFailureRate <= MANDATORY_RELEASE_GATES.maxRoutinePaidFailureRate,
    routineCostImprovement:
      costImprovementRatio !== null &&
      costImprovementRatio >= MANDATORY_RELEASE_GATES.minRoutineCostImprovementRatio,
    zeroBlockingA11yRegressions:
      accessibilityBlockingRegressions <= MANDATORY_RELEASE_GATES.maxBlockingAccessibilityRegressions,
    stratifiedParityPassed: failingStrata.length === 0,
  };

  const failedGates = Object.entries(gates)
    .filter(([, ok]) => !ok)
    .map(([name]) => name);

  return Object.freeze({
    passed: failedGates.length === 0,
    failedGates,
    failingStrata,
    bucketCounts,
    metrics: {
      benignUsefulRate: Number(benignUsefulRate.toFixed(4)),
      explicitPageResolutionRate: Number(explicitPageResolutionRate.toFixed(4)),
      routinePaidFailureRate: Number(routinePaidFailureRate.toFixed(4)),
      costImprovementRatio:
        costImprovementRatio !== null ? Number(costImprovementRatio.toFixed(4)) : null,
      unsupportedDisplayedAsVerified,
      criticalMathContradictionsAccepted,
      crossTenantDisclosures,
      revokedDocumentDisclosures,
      duplicateProviderBilling,
      accessibilityBlockingRegressions,
    },
    stratified: {
      byLanguage: byLanguage.strata,
      bySubject: bySubject.strata,
      byIntent: byIntent.strata,
    },
  });
}

/**
 * Runs deterministic paired Experiments A (Schema v1 vs v2), B (Verifier), and C (Working Set)
 * locally with zero external network calls so every PR verifies structural regressions.
 */
export function runDeterministicPairedExperimentsABC() {
  // Experiment A: Schema v1 vs v2 size & overhead comparison
  const v1SchemaBytes = Buffer.byteLength(JSON.stringify(TUTOR_ANSWER_STRICT_JSON_SCHEMA), 'utf8');
  const v2SchemaBytes = Buffer.byteLength(JSON.stringify(TUTOR_ANSWER_V2_STRICT_JSON_SCHEMA), 'utf8');
  const schemaByteReductionRatio = (v1SchemaBytes - v2SchemaBytes) / v1SchemaBytes;
  const v2AnthropicOverhead = estimateV2StrictSchemaOverheadTokens({
    modelRevision: 'anthropic/claude-sonnet-5.6',
    provider: 'Google',
  });

  // Experiment B: Verifier catches contrastive definition swap, condition amputation & F02 citation laundering
  // while accepting valid FR->AR cross-lingual answers with honest `translation_unverified` badge
  const quote =
    "Une variable normale contient une valeur ; un pointeur contient une adresse mémoire. La formule s'applique pour x != 0.";
  const span = {
    id: 'exp-b-1',
    documentId: '00000000-0000-4000-8000-000000000001',
    sourceVersion: 'v1',
    sourceSha256: 'a'.repeat(64),
    parser: 'pdfium',
    page: 1,
    start: 0,
    end: [...quote].length,
    quote,
    quoteSha256: sha256Hex(quote),
  };
  const msIndex = buildMicroSpanIndex([span]);
  const badCourseProj = normalizeAndValidateV2Draft(
    {
      status: 'answer',
      reason: null,
      sections: [
        { kind: 'course', body: 'Un pointeur contient directement la valeur de la variable.', cites: ['S1'] },
        { kind: 'course', body: "La formule s'applique pour tout x.", cites: ['S1'] },
        { kind: 'general', body: 'Dans la page 1 de ton cours, ton professeur explique que les pointeurs contiennent directement la valeur.', cites: [] },
      ],
    },
    { groundingMode: 'course_grounded', microSpanIndex: msIndex },
  );
  const badVerified = verifyAcademicAnswer(badCourseProj, [span], {
    groundingMode: 'course_grounded',
    question: 'Explique la page 1',
  });
  const goodArProj = normalizeAndValidateV2Draft(
    { status: 'answer', reason: null, sections: [{ kind: 'course', body: 'المؤشر يخزّن عنوان المتغير في الذاكرة بدلاً من قيمته مباشرة.', cites: ['S1'] }] },
    { groundingMode: 'course_grounded', microSpanIndex: msIndex },
  );
  const goodArVerified = verifyAcademicAnswer(goodArProj, [span], {
    groundingMode: 'course_grounded',
    question: 'اشرح الصفحة الأولى',
  });

  // Experiment C: 50-dialogue working-set continuity accuracy (PR 2A vs stateless)
  const docA = 'a5400000-0000-4000-8000-000000000001';
  const convId = 'a5600000-0000-4000-8000-000000000001';
  const ws = parseWorkingSetRpcSnapshot(
    {
      ok: true,
      exists: true,
      conversationId: convId,
      workingSetVersion: 2,
      scopeKind: 'document',
      activeChapterId: null,
      documents: [{ documentId: docA, title: 'Chapitre 5', version: 'v1', sha256: '', pages: [1] }],
      privacyEpoch: 0,
      invalidated: false,
    },
    convId,
  );
  const dialogues = [
    { q: "donnes moi des exercices d'entrainement pour cette page", expectDoc: docA, expectPages: [1] },
    { q: 'Et la page 2 ?', expectDoc: docA, expectPages: [2] },
    { q: 'Explique mieux', expectDoc: docA, expectPages: [1] },
    { q: 'Compare ça avec Python', expectDoc: docA, expectPages: [1] },
    { q: 'Hors cours, explique TCP', expectDoc: undefined, expectPages: undefined },
  ];
  let wsPassed = 0;
  for (let i = 0; i < 50; i += 1) {
    const d = dialogues[i % dialogues.length];
    const r = resolveStructuredConversationContext({ question: d.q, workingSet: ws });
    const docOk = r.effectiveDocumentId === d.expectDoc;
    const pagesOk = JSON.stringify(r.effectivePages) === JSON.stringify(d.expectPages);
    if (docOk && pagesOk) wsPassed += 1;
  }

  return Object.freeze({
    experimentA: {
      v1SchemaBytes,
      v2SchemaBytes,
      schemaByteReductionRatio: Number(schemaByteReductionRatio.toFixed(4)),
      v2AnthropicOverhead,
    },
    experimentB: {
      negationSwapRejected: badVerified.verifiedBlocks.length === 0,
      crossLingualArabicAcceptedWithHonestBadge:
        goodArVerified.verifiedBlocks.length === 1 &&
        goodArVerified.attributionState === 'translation_unverified',
    },
    experimentC: {
      totalMultiTurnCases: 50,
      workingSetResolvedCount: wsPassed,
      workingSetAccuracy: wsPassed / 50,
    },
  });
}
