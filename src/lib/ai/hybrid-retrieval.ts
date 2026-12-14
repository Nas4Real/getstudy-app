import {
  fuseFamilyRrf,
  scoreSoftLexicalSupport,
  type LexicalSupportScore,
  type RankedCandidate,
} from './retrieval.ts';

export interface ScoredPassageRow {
  readonly document_id: string;
  readonly title: string;
  readonly page_number: number;
  readonly passage_number: number;
  readonly passage: string;
  readonly mime_type: string;
  readonly extraction_method: string;
  readonly lexical_score: number;
  readonly dense_score: number | null;
  readonly lexical_rank: number | null;
  readonly dense_rank: number | null;
}

export interface LiveHybridPolicy {
  readonly minDenseScore?: number;
  readonly highConfidenceDenseScore?: number;
  readonly minSoftStems?: number;
  readonly minSoftIdfCoverage?: number;
  readonly rrfK?: number;
  readonly limit?: number;
}

export interface HybridRankOptions {
  readonly isExerciseQuery?: boolean;
  readonly policy?: LiveHybridPolicy;
}

export interface HybridRankResult<T extends ScoredPassageRow> {
  readonly passages: T[];
  readonly retrievalMode: 'hybrid' | 'lexical';
  readonly abstainedDenseCount: number;
}

// Empirically calibrated against intfloat/multilingual-e5-small on French academic questions:
// - True synonym paraphrases with zero stem overlap score >= 0.838 (highConfidenceDenseScore: 0.835).
// - True morphological paraphrases with soft French stem support score >= 0.82.
// - Near-miss negatives (~0.801) and out-of-domain negatives (~0.76-0.78) are cleanly rejected.
export const DEFAULT_LIVE_HYBRID_POLICY = Object.freeze({
  minDenseScore: 0.82,
  highConfidenceDenseScore: 0.835,
  minSoftStems: 1,
  minSoftIdfCoverage: 0.25,
  rrfK: 60,
  limit: 10,
});

function rowKey(row: Pick<ScoredPassageRow, 'document_id' | 'page_number' | 'passage_number'>): string {
  return `${row.document_id}:${row.page_number}:${row.passage_number}`;
}

function compareKey(
  a: Pick<ScoredPassageRow, 'document_id' | 'page_number' | 'passage_number'>,
  b: Pick<ScoredPassageRow, 'document_id' | 'page_number' | 'passage_number'>,
): number {
  if (a.document_id !== b.document_id) return a.document_id < b.document_id ? -1 : 1;
  if (a.page_number !== b.page_number) return a.page_number - b.page_number;
  return a.passage_number - b.passage_number;
}

function isFiniteDense(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function rankAndFilterHybridPassages<T extends ScoredPassageRow>(
  question: string,
  rows: readonly T[],
  options: HybridRankOptions = {},
): HybridRankResult<T> {
  const limit = Math.max(
    1,
    Math.min(
      typeof options.policy?.limit === 'number' && Number.isSafeInteger(options.policy.limit)
        ? options.policy.limit
        : DEFAULT_LIVE_HYBRID_POLICY.limit,
      20,
    ),
  );

  if (rows.length === 0) {
    return { passages: [], retrievalMode: 'lexical', abstainedDenseCount: 0 };
  }

  // Deduplicate defensively by (document_id, page_number, passage_number).
  const uniqueRows: T[] = [];
  const seenKeys = new Set<string>();
  for (const row of rows) {
    const key = rowKey(row);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    uniqueRows.push(row);
  }

  // Exact exercise identifier queries never dilute lexical matches with semantic neighbors.
  if (options.isExerciseQuery) {
    const lexicalOnly = uniqueRows
      .filter((r) => typeof r.lexical_score === 'number' && Number.isFinite(r.lexical_score) && r.lexical_score > 0)
      .sort((a, b) => {
        if (b.lexical_score !== a.lexical_score) return b.lexical_score - a.lexical_score;
        return compareKey(a, b);
      });
    return {
      passages: lexicalOnly.slice(0, limit),
      retrievalMode: 'lexical',
      abstainedDenseCount: 0,
    };
  }

  const hasDenseSignal = uniqueRows.some((r) => isFiniteDense(r.dense_score));
  // Assign a unique synthetic page integer per (document_id, page_number) so multi-document
  // chapter queries never merge page 1 of different documents into one IDF bucket.
  const syntheticPageByDocPage = new Map<string, number>();
  let nextSyntheticPage = 1;
  const softInput = uniqueRows.map((r) => {
    const docPageKey = `${r.document_id}:${r.page_number}`;
    let syntheticPage = syntheticPageByDocPage.get(docPageKey);
    if (syntheticPage === undefined) {
      syntheticPage = nextSyntheticPage;
      nextSyntheticPage += 1;
      syntheticPageByDocPage.set(docPageKey, syntheticPage);
    }
    return {
      id: rowKey(r),
      page: syntheticPage,
      start: r.passage_number,
      text: r.passage,
    };
  });
  const softScores = scoreSoftLexicalSupport(question, softInput);
  const softById = new Map<string, LexicalSupportScore>();
  for (const s of softScores) {
    if (!softById.has(s.id)) softById.set(s.id, s);
  }

  if (!hasDenseSignal) {
    const lexicalOnly = uniqueRows
      .filter((r) => typeof r.lexical_score === 'number' && Number.isFinite(r.lexical_score) && r.lexical_score > 0)
      .sort((a, b) => {
        if (b.lexical_score !== a.lexical_score) return b.lexical_score - a.lexical_score;
        const softDiff = (softById.get(rowKey(b))?.idfCoverage ?? 0) - (softById.get(rowKey(a))?.idfCoverage ?? 0);
        if (Math.abs(softDiff) > 1e-12) return softDiff > 0 ? 1 : -1;
        return compareKey(a, b);
      });
    return {
      passages: lexicalOnly.slice(0, limit),
      retrievalMode: 'lexical',
      abstainedDenseCount: 0,
    };
  }

  const minDenseScore = options.policy?.minDenseScore ?? DEFAULT_LIVE_HYBRID_POLICY.minDenseScore;
  const highConfidenceDenseScore =
    options.policy?.highConfidenceDenseScore ?? DEFAULT_LIVE_HYBRID_POLICY.highConfidenceDenseScore;
  const minSoftStems = options.policy?.minSoftStems ?? DEFAULT_LIVE_HYBRID_POLICY.minSoftStems;
  const minSoftIdfCoverage =
    options.policy?.minSoftIdfCoverage ?? DEFAULT_LIVE_HYBRID_POLICY.minSoftIdfCoverage;
  const rrfK = options.policy?.rrfK ?? DEFAULT_LIVE_HYBRID_POLICY.rrfK;

  const admittedRows: T[] = [];
  let abstainedDenseCount = 0;
  for (const row of uniqueRows) {
    const hasLexical =
      typeof row.lexical_score === 'number' && Number.isFinite(row.lexical_score) && row.lexical_score > 0;
    if (hasLexical) {
      admittedRows.push(row);
      continue;
    }
    if (!isFiniteDense(row.dense_score)) {
      continue;
    }
    const soft = softById.get(rowKey(row));
    const passesHighConfidence = row.dense_score >= highConfidenceDenseScore;
    const passesSoftSupported =
      row.dense_score >= minDenseScore &&
      (soft?.matchedStems ?? 0) >= minSoftStems &&
      (soft?.idfCoverage ?? 0) >= minSoftIdfCoverage;
    if (passesHighConfidence || passesSoftSupported) {
      admittedRows.push(row);
    } else {
      abstainedDenseCount += 1;
    }
  }

  if (admittedRows.length === 0) {
    return { passages: [], retrievalMode: 'hybrid', abstainedDenseCount };
  }

  const rowById = new Map<string, T>(admittedRows.map((r) => [rowKey(r), r]));

  const sqlLexicalBranch: RankedCandidate[] = admittedRows
    .filter((r) => r.lexical_score > 0)
    .sort((a, b) => {
      const rankA = a.lexical_rank ?? Number.MAX_SAFE_INTEGER;
      const rankB = b.lexical_rank ?? Number.MAX_SAFE_INTEGER;
      if (rankA !== rankB) return rankA - rankB;
      if (b.lexical_score !== a.lexical_score) return b.lexical_score - a.lexical_score;
      return compareKey(a, b);
    })
    .map((r) => ({ id: rowKey(r), page: r.page_number, start: r.passage_number, score: r.lexical_score }));

  const softLexicalBranch: RankedCandidate[] = softScores
    .filter((s) => rowById.has(s.id) && s.matchedStems >= 1)
    .map((s) => {
      const original = rowById.get(s.id)!;
      return { id: s.id, page: original.page_number, start: original.passage_number, score: s.idfCoverage };
    });

  // Only dense scores meeting the calibrated dense threshold may contribute an RRF dense boost.
  const denseFloor = Math.min(minDenseScore, highConfidenceDenseScore);
  const denseBranch: RankedCandidate[] = admittedRows
    .filter((r) => isFiniteDense(r.dense_score) && r.dense_score >= denseFloor)
    .sort((a, b) => {
      const rankA = a.dense_rank ?? Number.MAX_SAFE_INTEGER;
      const rankB = b.dense_rank ?? Number.MAX_SAFE_INTEGER;
      if (rankA !== rankB) return rankA - rankB;
      if ((b.dense_score ?? -1) !== (a.dense_score ?? -1)) return (b.dense_score ?? -1) - (a.dense_score ?? -1);
      return compareKey(a, b);
    })
    .map((r) => ({
      id: rowKey(r),
      page: r.page_number,
      start: r.passage_number,
      score: r.dense_score ?? 0,
    }));

  const branches = [
    ...(sqlLexicalBranch.length > 0
      ? [{ family: 'lexical' as const, variantId: 'sql-lexical', candidates: sqlLexicalBranch }]
      : []),
    ...(softLexicalBranch.length > 0
      ? [{ family: 'lexical' as const, variantId: 'soft-idf', candidates: softLexicalBranch }]
      : []),
    ...(denseBranch.length > 0
      ? [{ family: 'dense' as const, variantId: 'e5-dense', candidates: denseBranch }]
      : []),
  ];

  const fused = fuseFamilyRrf(branches, {
    k: rrfK,
    weights: { lexical: 1, dense: 1 },
    limit,
  });

  const passages: T[] = [];
  for (const candidate of fused) {
    const row = rowById.get(candidate.id);
    if (row) passages.push(row);
  }

  return {
    passages,
    retrievalMode: 'hybrid',
    abstainedDenseCount,
  };
}
