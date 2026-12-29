/**
 * GetStudy AI Master Plan v4.2 (PR 3) — Calibrated Adaptive `difficulty_risk` Scorer,
 * Live Decider Runtime Resolver, and Zero-PII Telemetry Intent Attribution.
 *
 * Core engineering & product invariants:
 * - Pure, zero-I/O, strictly O(N) linear scan (< 0.2ms typical latency).
 * - Separates TASK DIFFICULTY (model tier: affordable vs premium) from ANSWER DEPTH /
 *   TEACHING APPROACH / EXAMPLES (formatting & length). Requesting more examples, greater
 *   detail, guided hints, or a comparison table NEVER triggers premium escalation on its own.
 * - Direct high-signal escalation (>= 0.70) for formal proofs, derivations, convergence/
 *   differential equations, verified work-checking with math/code, and complex debugging.
 * - Persistent academic-level bias is capped strictly at <= +0.10 (never triggers escalation alone).
 * - `memory_extract_use` decider NEVER overrides a student's `memoryEnabled = false` opt-out.
 */

import {
  DEFAULT_DECIDER_POLICIES,
  type DeciderId,
  type DeciderPolicy,
} from '../policy-compiler.ts';
import type { StudioConfigPayload } from '../studio.ts';

export type RouteTier = 'local' | 'affordable' | 'premium';
export type TelemetryIntentKind =
  | 'explain'
  | 'solve'
  | 'correct'
  | 'summarize'
  | 'revise'
  | 'discuss'
  | 'greeting'
  | 'workspace'
  | 'profile'
  | 'other';

export interface DifficultyRiskInput {
  readonly question: string;
  readonly activeSkill?: string | null;
  readonly groundingMode?: 'course_grounded' | 'general_no_evidence';
  readonly citationCount?: number;
  readonly distinctCitedPages?: number;
  readonly distinctCitedDocs?: number;
  readonly recentTurnsCount?: number;
  readonly academicLevel?: string | null;
  readonly threshold?: number;
  readonly deciderEnabled?: boolean;
  readonly maxEscalations?: number;
}

export interface DifficultyRiskDecision {
  readonly score: number;
  readonly threshold: number;
  readonly tier: 'affordable' | 'premium';
  readonly escalated: boolean;
  readonly reason: string;
  readonly signals: readonly string[];
}

export interface ResolvedRuntimeDeciders {
  readonly difficultyRisk: DeciderPolicy;
  readonly rerankRecoverEnabled: boolean;
  readonly memoryExtractUseAdminAllowed: boolean;
  readonly toolsEnabled: boolean;
}

// Explicit formal proof, derivation, differential/transform, or convergence requests (FR / EN / AR)
// Evaluated on NFD-folded Latin prose (diacritics stripped) + original Arabic script.
const DIRECT_PROOF_OR_DERIVATION_RE =
  /\b(?:demontrer?|demonstration|prouver?|preuve\s+formelle|par\s+recurrence|montrer?\s+que|convergence\s+(?:de\s+la\s+serie|absolue|uniforme)|transformee\s+de\s+(?:fourier|laplace)|equation\s+differentielle|integrale\s+(?:generalisee|impropre|double|triple)|diagonalis(?:er|ation)|valeurs?\s+propres?|espace\s+vectoriel|developpement\s+limite|taylor|theoreme\s+de\s+(?:rolle|lagrange|cauchy|bolzano|parseval|bayes|thevenin|norton|gauss|stokes|green)|prove\s+that|formal\s+proof|rigorous\s+proof|by\s+induction|derive\s+the\s+(?:formula|equation|expression)|derivation\s+of|differential\s+equation|(?:fourier|laplace)\s+transform|eigenvalues?|diagonalize|show\s+that\s+.{3,60}\s+converges?)\b|أثبت|برهن|البرهان|بالتراجع|المعادلة\s+التفاضلية|تحويل\s+(?:فورييه|لابلاس)|تقارب\s+المتسلسلة/iu;

// Work-checking / mistake-finding on a student's own derivation or code
const CHECK_WORK_CUE_RE =
  /\b(?:corrige(?:r)?\s+(?:mon|ma|mes|cet|ce)|verifie(?:r)?\s+(?:mon|ma|mes|ce)\s+(?:calcul|solution|raisonnement|preuve|exercice|code|programme)|ou\s+est\s+(?:mon|l['’])\s*erreur|check\s+my\s+(?:work|proof|solution|derivation|code)|find\s+(?:my|the)\s+(?:mistake|bug|error)|grade\s+my\s+solution)\b|صحح\s+(?:حلي|تمريني)|تحقق\s+من\s+حلي|أين\s+الخطأ/iu;

// Complex debugging / pointer / memory / concurrency / algorithmic bug diagnosis
const COMPLEX_DEBUG_RE =
  /\b(?:segfault|segmentation\s+fault|memory\s+leak|fuite\s+memoire|undefined\s+behavior|comportement\s+indefini|dangling\s+pointer|pointeur\s+fou|race\s+condition|deadlock|stack\s+overflow|debordement\s+de\s+pile|use\s+after\s+free|buffer\s+overflow|valgrind|malloc\b.{0,80}\bfree|pointeur\s+de\s+pointeur|double\s+pointeur|complexite\s+asymptotique|master\s+theorem|recurrence\s+algorithmique)\b|(?:^|[\s(])\*\*[a-z_]\w*\s*(?:=|->|\[|;|\)|,)/iu;

// Math / symbolic / STEM problem-solving density
const MATH_SYMBOLIC_DENSITY_RE =
  /(?:\\(?:int|sum|prod|lim|frac|sqrt|partial|nabla|infty|forall|exists|implies|iff|vec|matrix)|[∫∑∏√∞∂∇∀∃⇒⇔≈≤≥≠±]|H\s*\(\s*j\s*[ωw]\s*\)|[dy]\/d[tx]|y''|y'\s*[+-]|f'\s*\(|u_\{?n\+1\}?|\blim\s*_?\s*\{?[nxh]|O\(\s*n\s*(?:log|\^))/iu;

// Code block or multi-statement code snippet embedded in prompt
const CODE_SNIPPET_RE =
  /```|(?:#include\s*<|int\s+main\s*\(|void\s+\w+\s*\(|def\s+\w+\s*\(|for\s*\([^)]{3,40}\)\s*\{|while\s*\([^)]{2,40}\)\s*\{)/i;

// Multi-part exam problem structure (e.g. "1) ... 2) ..." or "a) ... b) ..." or "partie 1 ... partie 2")
const MULTI_PART_PROBLEM_RE =
  /(?:(?:^|\s)1[).]\s.{6,160}\s2[).]\s|(?:^|\s)[aA][).]\s.{6,160}\s[bB][).]\s|\bpartie\s*1\b.{6,200}\bpartie\s*2\b|\bquestion\s*1\b.{6,200}\bquestion\s*2\b)/iu;

// Routine definition / summary / formula-only / single-page explanation / depth-or-style dampers
const ROUTINE_DAMPER_RE =
  /\b(?:c['’]est\s+quoi|qu['’]est-ce\s+qu[e']|what\s+is\s+(?:a|an|the)?|define\b|definition\s+de|juste\s+la\s+formule|formula\s+only|only\s+the\s+formula|resume(?:-moi)?|summarize|summary\s+of|j['’]ai\s+pas\s+compris\s+la\s+\d+(?:ere|eme|er)?\s+page|explain\s+page\s+\d+|explique(?:-moi)?\s+la\s+page\s+\d+|donne(?:-moi)?\s+(?:un|des|plus\s+d['’])\s*(?:exemple|exemples|indice|analogie)|tableau\s+comparatif|comparison\s+table|en\s+detail|more\s+examples?|explain\s+(?:simply|differently|again)|autre\s+analogie|chnowa|chneya|fasarli)\b|ما\s+هو|ما\s+معنى|لخص|القانون\s+فقط|ببساطة|مع\s+أمثلة/iu;

const ADVANCED_ACADEMIC_LEVEL_RE =
  /\b(?:prepa|cpge|mp|pc|psi|pt|ingenieur|engineering|universite|university|licence|master|m1|m2|bac(?:calaureat)?|telecom|informatique|mathematiques)\b/i;

function foldSimple(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Pure, deterministic O(N) `difficulty_risk` classifier for Adaptive routing.
 * Guarantees that requests for more detail, examples, or teaching styles never trigger
 * premium escalation on their own, while genuine proofs, multi-step derivations,
 * mathematical verification, and complex debugging escalate cleanly above threshold.
 */
export function scoreDifficultyRisk(input: DifficultyRiskInput): DifficultyRiskDecision {
  const threshold =
    typeof input.threshold === 'number' &&
    Number.isFinite(input.threshold) &&
    input.threshold >= 0 &&
    input.threshold <= 1
      ? input.threshold
      : DEFAULT_DECIDER_POLICIES.difficulty_risk.threshold;

  if (input.deciderEnabled === false || (typeof input.maxEscalations === 'number' && input.maxEscalations < 1)) {
    return {
      score: 0,
      threshold,
      tier: 'affordable',
      escalated: false,
      reason: 'decider_disabled',
      signals: [],
    };
  }

  const cleanQuestion = foldSimple(input.question ?? '');
  if (!cleanQuestion) {
    return {
      score: 0,
      threshold,
      tier: 'affordable',
      escalated: false,
      reason: 'empty_question',
      signals: [],
    };
  }

  let score = 0;
  const signals: string[] = [];
  let primaryReason = 'routine_tutor';

  const hasDirectProof = DIRECT_PROOF_OR_DERIVATION_RE.test(cleanQuestion);
  const hasCheckWork =
    input.activeSkill === 'check_work_v1' || CHECK_WORK_CUE_RE.test(cleanQuestion);
  const hasComplexDebug = COMPLEX_DEBUG_RE.test(cleanQuestion);
  const hasMathDensity = MATH_SYMBOLIC_DENSITY_RE.test(cleanQuestion);
  const hasCodeSnippet = CODE_SNIPPET_RE.test(cleanQuestion);
  const hasMultiPart = MULTI_PART_PROBLEM_RE.test(cleanQuestion);
  const hasRoutineDamper = ROUTINE_DAMPER_RE.test(cleanQuestion);

  if (hasDirectProof) {
    score += 0.72;
    signals.push('direct_proof_or_derivation');
    primaryReason = 'explicit_proof_or_derivation';
  }

  if (hasCheckWork) {
    score += 0.45;
    signals.push('check_work_verification');
    if (primaryReason === 'routine_tutor') primaryReason = 'check_work_verification';
    if (hasMathDensity || hasCodeSnippet || cleanQuestion.length >= 160) {
      score += 0.30;
      signals.push('worked_attempt_present');
    }
  }

  if (hasComplexDebug) {
    score += 0.42;
    signals.push('complex_debugging');
    if (primaryReason === 'routine_tutor') primaryReason = 'complex_debugging';
    if (hasCodeSnippet || cleanQuestion.length >= 120) {
      score += 0.32;
      signals.push('code_or_trace_present');
    }
  }

  if (hasMathDensity) {
    score += 0.30;
    signals.push('math_symbolic_density');
    if (primaryReason === 'routine_tutor') primaryReason = 'math_symbolic_complexity';
  }

  if (hasMultiPart) {
    score += 0.28;
    signals.push('multi_part_problem');
    if (primaryReason === 'routine_tutor') primaryReason = 'multi_part_problem';
  }

  const distinctPages = Math.max(0, Math.trunc(input.distinctCitedPages ?? 0));
  const distinctDocs = Math.max(0, Math.trunc(input.distinctCitedDocs ?? 0));
  if (distinctPages >= 3 || distinctDocs >= 2) {
    score += 0.25;
    signals.push('multi_page_or_doc_synthesis');
    if (primaryReason === 'routine_tutor') primaryReason = 'multi_source_synthesis';
  }

  // `exam_rigor_v1` adds a small boost ONLY when paired with a genuine math/proof/multi-part problem,
  // never escalating a plain definition or conceptual question asked in exam rigor mode.
  if (
    input.activeSkill === 'exam_rigor_v1' &&
    (hasDirectProof || hasMathDensity || hasMultiPart || hasCheckWork)
  ) {
    score += 0.15;
    signals.push('exam_rigor_problem');
  }

  // Persistent academic level bias is strictly capped at <= +0.10 so level alone never escalates.
  if (typeof input.academicLevel === 'string' && ADVANCED_ACADEMIC_LEVEL_RE.test(foldSimple(input.academicLevel))) {
    score += 0.08;
    signals.push('academic_level_bias');
  }

  // Routine dampers suppress false-positive escalations for simple definitions, summaries,
  // single-page walkthroughs, and pure style/depth/examples requests when no formal proof is requested.
  if (hasRoutineDamper && !hasDirectProof && !hasCheckWork && !hasComplexDebug) {
    score -= 0.30;
    signals.push('routine_damper');
  }

  const clampedScore = Math.max(0, Math.min(1, Math.round(score * 1000) / 1000));
  const escalated = clampedScore >= threshold;

  return {
    score: clampedScore,
    threshold,
    tier: escalated ? 'premium' : 'affordable',
    escalated,
    reason: escalated ? primaryReason : 'below_escalation_threshold',
    signals,
  };
}

function readSingleDecider(
  rawDeciders: unknown,
  id: DeciderId,
): { readonly policy: DeciderPolicy; readonly explicitlyConfigured: boolean } {
  const fallback = DEFAULT_DECIDER_POLICIES[id];
  if (!rawDeciders || typeof rawDeciders !== 'object' || Array.isArray(rawDeciders)) {
    return { policy: fallback, explicitlyConfigured: false };
  }
  const map = rawDeciders as Record<string, unknown>;
  const entry = map[id];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { policy: fallback, explicitlyConfigured: false };
  }
  const r = entry as Record<string, unknown>;
  const enabled = typeof r.enabled === 'boolean' ? r.enabled : fallback.enabled;
  const mode =
    r.mode === 'deterministic_first' || r.mode === 'model_assisted' || r.mode === 'disabled'
      ? r.mode
      : fallback.mode;
  const threshold =
    typeof r.threshold === 'number' && Number.isFinite(r.threshold) && r.threshold >= 0 && r.threshold <= 1
      ? r.threshold
      : fallback.threshold;
  const maxEscalations =
    typeof r.maxEscalations === 'number' &&
    Number.isSafeInteger(r.maxEscalations) &&
    r.maxEscalations >= 0
      ? r.maxEscalations
      : fallback.maxEscalations;

  return {
    policy: {
      deciderId: id,
      enabled: enabled && mode !== 'disabled',
      mode,
      threshold,
      maxEscalations,
    },
    explicitlyConfigured: true,
  };
}

/**
 * Resolves live runtime decider switches from published Studio `v83Policy.deciders`.
 * Preserves existing student-consented memory behavior unless an admin explicitly
 * disables `memory_extract_use` in `v83Policy.deciders`.
 */
export function resolveRuntimeDeciders(
  publishedConfig: StudioConfigPayload | null | undefined,
): ResolvedRuntimeDeciders {
  const rawDeciders = publishedConfig?.v83Policy?.deciders;
  const diff = readSingleDecider(rawDeciders, 'difficulty_risk');
  const rerank = readSingleDecider(rawDeciders, 'rerank_recover');
  const mem = readSingleDecider(rawDeciders, 'memory_extract_use');
  const tools = readSingleDecider(rawDeciders, 'tools');

  return {
    difficultyRisk: diff.policy,
    rerankRecoverEnabled: rerank.policy.enabled,
    memoryExtractUseAdminAllowed: mem.explicitlyConfigured ? mem.policy.enabled : true,
    toolsEnabled: tools.policy.enabled,
  };
}

const SUMMARY_INTENT_RE =
  /\b(?:resume(?:-moi)?|resume|fiche\s+de\s+revision|summarize|summary|tl;?dr)\b|لخص|ملخص/iu;
const REVISE_INTENT_RE =
  /\b(?:prepare(?:-moi)?\s+pour\s+l['’]examen|reviser?|revision|quiz|qcm|flashcards?|exam\s+prep|practice\s+drill|revise)\b|مراجعة|اختبار/iu;
const SOLVE_INTENT_RE =
  /\b(?:resous|resoudre|calcule(?:r)?|demontre(?:r)?|prouve(?:r)?|solve|calculate|derive|prove|compute)\b|احسب|حل\s+التمرين|أثبت|برهن/iu;

/**
 * Maps request routing & skill metadata onto the closed zero-PII SQL `intent_kind` enum (A11).
 */
export function classifyTelemetryIntentKind(input: {
  readonly autoRouteIntent?: string | null;
  readonly activeSkill?: string | null;
  readonly question?: string | null;
  readonly isGeneralMode?: boolean;
}): TelemetryIntentKind {
  if (input.autoRouteIntent === 'greeting') return 'greeting';
  if (input.autoRouteIntent === 'profile_self_query') return 'profile';
  if (
    input.autoRouteIntent === 'workspace_read' ||
    input.autoRouteIntent === 'workspace_workflow' ||
    input.autoRouteIntent === 'workspace_action'
  ) {
    return 'workspace';
  }
  if (input.activeSkill === 'check_work_v1') return 'correct';
  const q = typeof input.question === 'string' ? foldSimple(input.question) : '';
  if (CHECK_WORK_CUE_RE.test(q)) return 'correct';
  if (SUMMARY_INTENT_RE.test(q)) return 'summarize';
  if (REVISE_INTENT_RE.test(q)) return 'revise';
  if (SOLVE_INTENT_RE.test(q) || DIRECT_PROOF_OR_DERIVATION_RE.test(q)) return 'solve';
  if (input.isGeneralMode && q.trim().length > 0 && q.trim().length < 40) return 'discuss';
  return 'explain';
}
