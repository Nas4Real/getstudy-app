import {
  attributeRetrievalVsRerankerMiss,
  evaluateMultimodalEmbeddingQualification,
  evaluateRerankerAdmission,
  type MultimodalEmbeddingSpaceSpec,
  type MultimodalQualificationDecision,
  type MultimodalQueryRequest,
  type RerankerAdmissionDecision,
  type RerankerAdmissionInput,
  type RetrievalVsRerankerMissAttribution,
} from './retrieval-advanced.ts';

/**
 * PR B2b — Adaptive STEM Retrieval: Query Decomposition, Expanded Budget
 * (up to 10 passages / 18,000 chars), Diversity Reranking (MMR + page/doc spread),
 * and Gated Reranker / Multimodal Visual-Search Qualification.
 *
 * Pure, zero-I/O server module.
 */

export const STANDARD_V83_MAX_PASSAGES = 6;
export const STANDARD_V83_MAX_CHARS = 8_000;
export const ADAPTIVE_V83_MAX_PASSAGES = 10;
export const ADAPTIVE_V83_MAX_CHARS = 18_000;
export const MAX_DECOMPOSED_SUBQUERIES = 4;

export interface AdaptiveRetrievalCandidate {
  readonly id: string;
  readonly documentId: string;
  readonly pageNumber: number;
  readonly groupId?: string;
  readonly text: string;
  readonly baseScore: number;
  readonly matchedSubQueryIndices?: readonly number[];
}

export interface AdaptiveEvidencePackResult {
  readonly subQueries: readonly string[];
  readonly adaptiveBudgetUsed: boolean;
  readonly maxPassages: number;
  readonly maxChars: number;
  readonly totalChars: number;
  readonly selected: readonly AdaptiveRetrievalCandidate[];
  readonly rerankerDecision: RerankerAdmissionDecision | null;
  readonly missAttribution: RetrievalVsRerankerMissAttribution | null;
  readonly multimodalDecision: MultimodalQualificationDecision | null;
}

const PART_SPLIT_RE =
  /(?:^|\n|\s+)(?=(?:(?:partie|part|question|exercice|exercise|étape|step)\s+[A-Z0-9]{1,3}\b|(?:[1-9]|1[0-2])[.)]\s+|[a-d][.)]\s+|[أبجد]\s*[.)-]\s+))/iu;

function tokenizeForDiversity(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .split(/[^a-z0-9\u0600-\u06ff]+/u)
    .filter((t) => t.length >= 2);
  return new Set(tokens);
}

function jaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const tok of a) {
    if (b.has(tok)) inter += 1;
  }
  const union = a.size + b.size - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * Decomposes complex multi-part FR/EN/AR STEM prompts into up to 4 bounded,
 * deduplicated sub-queries so retrieval covers every sub-question without starving later parts.
 */
export function decomposeComplexStemQuery(question: string): readonly string[] {
  const clean = question.trim().replace(/\s+/g, ' ');
  if (!clean) return [];

  const rawParts = question
    .split(PART_SPLIT_RE)
    .map((p) => p.trim().replace(/\s+/g, ' '))
    .filter((p) => p.length >= 8);

  const unique: string[] = [];
  const seen = new Set<string>();
  const add = (q: string) => {
    const key = q.toLowerCase();
    if (!seen.has(key) && unique.length < MAX_DECOMPOSED_SUBQUERIES) {
      seen.add(key);
      unique.push(q.slice(0, 400));
    }
  };

  if (rawParts.length >= 2) {
    for (const part of rawParts) add(part);
  } else if (clean.includes(';') || clean.includes('؟')) {
    const sepParts = clean
      .split(/[;؟]+/u)
      .map((p) => p.trim())
      .filter((p) => p.length >= 8);
    if (sepParts.length >= 2) {
      for (const part of sepParts) add(part);
    } else {
      add(clean);
    }
  } else {
    add(clean);
  }

  return unique.length > 0 ? unique : [clean.slice(0, 400)];
}

/**
 * Selects up to `maxPassages` (default adaptive 10 for multi-part/complex STEM, else 6)
 * within `maxChars` (up to 18,000 chars) using deterministic MMR diversity reranking
 * (balancing relevance, sub-query coverage, lexical novelty, and document/page spread).
 */
export function selectDiverseAdaptivePassages(args: {
  readonly question: string;
  readonly candidates: readonly AdaptiveRetrievalCandidate[];
  readonly complexStem?: boolean;
  readonly lambdaRelevance?: number;
  readonly rerankerInput?: Omit<RerankerAdmissionInput, 'candidateCount'>;
  readonly requiredGroupIds?: readonly string[];
  readonly multimodalSpec?: MultimodalEmbeddingSpaceSpec;
  readonly multimodalRequest?: MultimodalQueryRequest;
}): AdaptiveEvidencePackResult {
  const subQueries = decomposeComplexStemQuery(args.question);
  const adaptiveBudgetUsed = args.complexStem === true || subQueries.length >= 2;
  const maxPassages = adaptiveBudgetUsed ? ADAPTIVE_V83_MAX_PASSAGES : STANDARD_V83_MAX_PASSAGES;
  const maxChars = adaptiveBudgetUsed ? ADAPTIVE_V83_MAX_CHARS : STANDARD_V83_MAX_CHARS;
  const lambda =
    typeof args.lambdaRelevance === 'number' &&
    Number.isFinite(args.lambdaRelevance) &&
    args.lambdaRelevance >= 0 &&
    args.lambdaRelevance <= 1
      ? args.lambdaRelevance
      : 0.72;

  // Deduplicate by candidate id and filter empty/non-finite entries BEFORE reranker admission!
  const pool: AdaptiveRetrievalCandidate[] = [];
  const seenIds = new Set<string>();
  for (const c of args.candidates) {
    if (!c || !c.id || seenIds.has(c.id) || typeof c.text !== 'string' || !c.text.trim()) continue;
    if (!Number.isFinite(c.baseScore)) continue;
    seenIds.add(c.id);
    pool.push({ ...c, text: c.text.trim() });
  }

  const rerankerDecision = args.rerankerInput
    ? evaluateRerankerAdmission({
        ...args.rerankerInput,
        candidateCount: pool.length,
      })
    : null;

  const multimodalDecision =
    args.multimodalSpec && args.multimodalRequest
      ? evaluateMultimodalEmbeddingQualification(args.multimodalSpec, args.multimodalRequest)
      : null;

  const tokenSets = new Map<string, Set<string>>();
  for (const c of pool) {
    tokenSets.set(c.id, tokenizeForDiversity(c.text));
  }

  // Min-max normalize scores across pool so negative outlier logits never collapse positive differentiation.
  let minScore = Infinity;
  let maxScore = -Infinity;
  for (const c of pool) {
    if (c.baseScore < minScore) minScore = c.baseScore;
    if (c.baseScore > maxScore) maxScore = c.baseScore;
  }
  const scoreSpan = maxScore - minScore;
  const normalizeRel = (score: number): number =>
    scoreSpan > 1e-12 ? (score - minScore) / scoreSpan : 1;

  const selected: AdaptiveRetrievalCandidate[] = [];
  const remaining = [...pool];
  const coveredSubQueries = new Set<number>();
  const pageUsage = new Map<string, number>();
  let totalChars = 0;

  while (remaining.length > 0 && selected.length < maxPassages) {
    let bestIdx = -1;
    let bestScore = -Infinity;

    for (let i = 0; i < remaining.length; i += 1) {
      const cand = remaining[i];
      if (totalChars + cand.text.length > maxChars && selected.length > 0) {
        continue;
      }
      const normRel = normalizeRel(cand.baseScore);
      const candTokens = tokenSets.get(cand.id)!;
      let maxSim = 0;
      for (const picked of selected) {
        const sim = jaccardSimilarity(candTokens, tokenSets.get(picked.id)!);
        if (sim > maxSim) maxSim = sim;
      }

      // Bonus for covering distinct valid in-bounds uncovered sub-queries (deduplicated!).
      let newSubQueryBonus = 0;
      if (Array.isArray(cand.matchedSubQueryIndices)) {
        const seenSq = new Set<number>();
        for (const sqIdx of cand.matchedSubQueryIndices) {
          if (
            Number.isSafeInteger(sqIdx) &&
            sqIdx >= 0 &&
            sqIdx < subQueries.length &&
            !seenSq.has(sqIdx) &&
            !coveredSubQueries.has(sqIdx)
          ) {
            seenSq.add(sqIdx);
            newSubQueryBonus += 0.18;
          }
        }
      }

      // Mild penalty for stacking multiple passages from the exact same document page
      const pageKey = `${cand.documentId}:${cand.pageNumber}`;
      const samePageCount = pageUsage.get(pageKey) ?? 0;
      const pageSpreadPenalty = samePageCount * 0.08;

      const mmrScore = lambda * normRel - (1 - lambda) * maxSim + newSubQueryBonus - pageSpreadPenalty;
      if (mmrScore > bestScore) {
        bestScore = mmrScore;
        bestIdx = i;
      }
    }

    if (bestIdx === -1) break;
    const [chosen] = remaining.splice(bestIdx, 1);
    const trimmedChosen =
      totalChars + chosen.text.length <= maxChars
        ? chosen
        : { ...chosen, text: chosen.text.slice(0, Math.max(0, maxChars - totalChars)).trim() };
    if (!trimmedChosen.text) continue;

    selected.push(trimmedChosen);
    totalChars += trimmedChosen.text.length;
    const pageKey = `${chosen.documentId}:${chosen.pageNumber}`;
    pageUsage.set(pageKey, (pageUsage.get(pageKey) ?? 0) + 1);
    if (Array.isArray(chosen.matchedSubQueryIndices)) {
      for (const sqIdx of chosen.matchedSubQueryIndices) {
        if (Number.isSafeInteger(sqIdx) && sqIdx >= 0 && sqIdx < subQueries.length) {
          coveredSubQueries.add(sqIdx);
        }
      }
    }
  }

  const missAttribution =
    args.requiredGroupIds && args.requiredGroupIds.length > 0
      ? attributeRetrievalVsRerankerMiss({
          requiredGroupIds: args.requiredGroupIds,
          retrievedCandidateGroupIds: pool.map((c) => c.groupId ?? c.documentId),
          rerankedTopKGroupIds: selected.map((c) => c.groupId ?? c.documentId),
        })
      : null;

  return {
    subQueries,
    adaptiveBudgetUsed,
    maxPassages,
    maxChars,
    totalChars,
    selected,
    rerankerDecision,
    missAttribution,
    multimodalDecision,
  };
}
