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
  readonly index_only_non_authoritative?: boolean;
  readonly embedding_space_id?: string | null;
}

export interface EmbeddingSpaceSpec {
  readonly spaceId: string;
  readonly modelId: string;
  readonly dimensions: number;
  readonly modality: 'text' | 'multimodal_page_image';
}

export const KNOWN_EMBEDDING_SPACES: Readonly<Record<string, EmbeddingSpaceSpec>> = Object.freeze({
  'e5-small-v1': {
    spaceId: 'e5-small-v1',
    modelId: 'intfloat/multilingual-e5-small',
    dimensions: 384,
    modality: 'text',
  },
  'nemotron-3.5-embed-1b-v1': {
    spaceId: 'nemotron-3.5-embed-1b-v1',
    modelId: 'nvidia/nemotron-3.5-embed-1b',
    dimensions: 2048,
    modality: 'multimodal_page_image',
  },
});

export function assertEmbeddingSpaceCompatible(
  querySpaceId: string,
  indexSpaceId: string,
): { readonly ok: true; readonly spec: EmbeddingSpaceSpec } | { readonly ok: false; readonly reason: string } {
  const qSpec = Object.prototype.hasOwnProperty.call(KNOWN_EMBEDDING_SPACES, querySpaceId)
    ? KNOWN_EMBEDDING_SPACES[querySpaceId]
    : undefined;
  const iSpec = Object.prototype.hasOwnProperty.call(KNOWN_EMBEDDING_SPACES, indexSpaceId)
    ? KNOWN_EMBEDDING_SPACES[indexSpaceId]
    : undefined;
  if (!qSpec || !iSpec) {
    return { ok: false, reason: 'unknown_embedding_space' };
  }
  if (qSpec.spaceId !== iSpec.spaceId || qSpec.dimensions !== iSpec.dimensions) {
    return { ok: false, reason: 'embedding_space_mismatch' };
  }
  return { ok: true, spec: qSpec };
}

export type ResolvedEvidenceTarget =
  | {
      readonly kind: 'original_page_image';
      readonly documentId: string;
      readonly pageNumber: number;
      readonly title: string;
      readonly requiresUprightVision: true;
      readonly locatedVia: 'vision_page_index' | 'ocr_fallback' | 'visual_embedding';
      /** Strictly undefined: index-only summaries NEVER leak into solver/critic authoritative text. */
      readonly authoritativeText: undefined;
    }
  | {
      readonly kind: 'authoritative_text_passage';
      readonly documentId: string;
      readonly pageNumber: number;
      readonly passageNumber: number;
      readonly title: string;
      readonly requiresUprightVision: false;
      readonly authoritativeText: string;
    };

/**
 * Enforces the Phase 0B-2 handwritten/diagram safety boundary:
 *   - `vision_page_index` / `index_only_non_authoritative` passages locate the target page
 *     for retrieval ONLY and resolve strictly to `original_page_image` (zero synthetic text
 *     leaked as authoritative truth).
 *   - `ocr` / `scan_ocr` passages also upgrade to `original_page_image` (Direct Vision).
 *   - Clean `embedded_text` passages resolve to `authoritative_text_passage`.
 */
export function resolveRetrievedEvidenceTargets(
  passages: readonly ScoredPassageRow[],
): ResolvedEvidenceTarget[] {
  const seenImagePages = new Set<string>();
  const targets: ResolvedEvidenceTarget[] = [];
  for (const row of passages) {
    const isVisionIndex =
      row.index_only_non_authoritative === true || row.extraction_method === 'vision_page_index';
    const isVisualEmbedding = row.extraction_method === 'visual_embedding';
    const isScanOcr = row.extraction_method === 'ocr' || row.extraction_method === 'scan_ocr';

    if (isVisionIndex || isVisualEmbedding || isScanOcr) {
      const pageKey = `${row.document_id}:${row.page_number}`;
      if (seenImagePages.has(pageKey)) continue;
      seenImagePages.add(pageKey);
      targets.push({
        kind: 'original_page_image',
        documentId: row.document_id,
        pageNumber: row.page_number,
        title: row.title,
        requiresUprightVision: true,
        locatedVia: isVisionIndex
          ? 'vision_page_index'
          : isVisualEmbedding
            ? 'visual_embedding'
            : 'ocr_fallback',
        authoritativeText: undefined,
      });
    } else {
      targets.push({
        kind: 'authoritative_text_passage',
        documentId: row.document_id,
        pageNumber: row.page_number,
        passageNumber: row.passage_number,
        title: row.title,
        requiresUprightVision: false,
        authoritativeText: row.passage,
      });
    }
  }
  return targets;
}

export interface LiveHybridPolicy {
  readonly minDenseScore?: number;
  readonly highConfidenceDenseScore?: number;
  readonly maxDenseDropFromTop?: number;
  readonly minSoftStems?: number;
  readonly minSoftIdfCoverage?: number;
  readonly rrfK?: number;
  readonly limit?: number;
}

export interface HybridRankOptions {
  readonly isExerciseQuery?: boolean;
  readonly allowedDocumentIds?: ReadonlySet<string>;
  readonly expectedEmbeddingSpaceId?: string;
  readonly policy?: LiveHybridPolicy;
}

export interface HybridRankResult<T extends ScoredPassageRow> {
  readonly passages: T[];
  readonly retrievalMode: 'hybrid' | 'lexical';
  readonly abstainedDenseCount: number;
  readonly embeddingCallsRequired?: boolean;
}

// Empirically calibrated against intfloat/multilingual-e5-small on French academic questions:
// - True synonym paraphrases with zero stem overlap score >= 0.838 (highConfidenceDenseScore: 0.835).
// - True morphological paraphrases with soft French stem support score >= 0.82.
// - Dense-only runner-ups trailing the top dense match by > 0.025 cosine are sibling-topic noise
//   in E5-small's compressed similarity band and are pruned to prevent extra wrong-page citations.
// - Near-miss negatives (~0.801) and out-of-domain negatives (~0.76-0.78) are cleanly rejected.
export const DEFAULT_LIVE_HYBRID_POLICY = Object.freeze({
  minDenseScore: 0.82,
  highConfidenceDenseScore: 0.835,
  maxDenseDropFromTop: 0.025,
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

  // Scope-first filtering BEFORE ranking or IDF calculation (V8.3 F16):
  // out-of-scope documents never enter IDF buckets or RRF ranks.
  const scopedRows = options.allowedDocumentIds
    ? rows.filter((r) => options.allowedDocumentIds!.has(r.document_id))
    : rows;

  if (scopedRows.length === 0) {
    return { passages: [], retrievalMode: 'lexical', abstainedDenseCount: 0, embeddingCallsRequired: false };
  }

  // Deduplicate defensively by (document_id, page_number, passage_number).
  const uniqueRows: T[] = [];
  const seenKeys = new Set<string>();
  for (const row of scopedRows) {
    let candidateRow = row;
    if (options.expectedEmbeddingSpaceId) {
      if (candidateRow.embedding_space_id) {
        if (!assertEmbeddingSpaceCompatible(options.expectedEmbeddingSpaceId, candidateRow.embedding_space_id).ok) {
          continue;
        }
      } else if (isFiniteDense(candidateRow.dense_score) || candidateRow.dense_rank != null) {
        // Fail closed: dense rows lacking embedding_space_id cannot bypass expectedEmbeddingSpaceId!
        candidateRow = {
          ...candidateRow,
          dense_score: null,
          dense_rank: null,
        };
      }
    }
    const key = rowKey(candidateRow);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    uniqueRows.push(candidateRow);
  }

  // Exact exercise identifier queries never dilute lexical matches with semantic neighbors
  // and record 0 required embedding calls (F17).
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
      embeddingCallsRequired: false,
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
  const maxDenseDropFromTop =
    typeof options.policy?.maxDenseDropFromTop === 'number' &&
    Number.isFinite(options.policy.maxDenseDropFromTop) &&
    options.policy.maxDenseDropFromTop >= 0
      ? options.policy.maxDenseDropFromTop
      : DEFAULT_LIVE_HYBRID_POLICY.maxDenseDropFromTop;
  const minSoftStems = options.policy?.minSoftStems ?? DEFAULT_LIVE_HYBRID_POLICY.minSoftStems;
  const minSoftIdfCoverage =
    options.policy?.minSoftIdfCoverage ?? DEFAULT_LIVE_HYBRID_POLICY.minSoftIdfCoverage;
  const rrfK = options.policy?.rrfK ?? DEFAULT_LIVE_HYBRID_POLICY.rrfK;

  let maxDenseScore = -Infinity;
  let maxLexicalDenseScore = -Infinity;
  for (const row of uniqueRows) {
    if (isFiniteDense(row.dense_score)) {
      if (row.dense_score > maxDenseScore) {
        maxDenseScore = row.dense_score;
      }
      const hasLex =
        typeof row.lexical_score === 'number' && Number.isFinite(row.lexical_score) && row.lexical_score > 0;
      if (hasLex && row.dense_score > maxLexicalDenseScore) {
        maxLexicalDenseScore = row.dense_score;
      }
    }
  }
  const hasDenseConfirmedLexical = maxLexicalDenseScore >= highConfidenceDenseScore;
  const relativeDenseFloor = Number.isFinite(maxDenseScore)
    ? maxDenseScore - maxDenseDropFromTop
    : -Infinity;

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
    // When a lexical-matched passage already has high-confidence dense agreement, do not
    // append weaker dense-only sibling pages as noise. Weak disjunctive OR lexical hits
    // without dense confirmation still allow high-confidence semantic paraphrases through.
    if (hasDenseConfirmedLexical && row.dense_score <= maxLexicalDenseScore) {
      abstainedDenseCount += 1;
      continue;
    }
    const withinTopMargin = row.dense_score >= relativeDenseFloor - 1e-12;
    const soft = softById.get(rowKey(row));
    const passesHighConfidence = withinTopMargin && row.dense_score >= highConfidenceDenseScore;
    const passesSoftSupported =
      withinTopMargin &&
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

export interface HandwrittenPageCandidate {
  readonly documentId: string;
  readonly pageNumber: number;
  readonly visionIndexRank: number | null;
  readonly visualEmbeddingRank: number | null;
  readonly embeddingSpaceId: string;
}

/**
 * Phase 0B-2 proven scope-first independent-channel RRF for multi-page handwritten/diagram PDFs
 * (Vision Page-Index BM25 + `nemotron-3.5-embed-1b-v1` visual embeddings, strictly non-grouped
 * so independent visual + lexical channels reinforce genuine matches without C07/C11 grouped-fusion loss).
 */
export function fuseScopeFilteredHandwrittenPages(
  candidates: readonly HandwrittenPageCandidate[],
  options: {
    readonly allowedDocumentIds: ReadonlySet<string>;
    readonly expectedVisualSpaceId?: string;
    readonly rrfK?: number;
    readonly limit?: number;
  },
): readonly { readonly documentId: string; readonly pageNumber: number; readonly rrfScore: number }[] {
  const expectedSpace = options.expectedVisualSpaceId ?? 'nemotron-3.5-embed-1b-v1';
  const k = options.rrfK ?? 60;
  const limit = Math.max(1, Math.min(options.limit ?? 5, 12));

  const scored: { documentId: string; pageNumber: number; rrfScore: number }[] = [];
  for (const c of candidates) {
    if (!options.allowedDocumentIds.has(c.documentId)) continue;
    let score = 0;
    if (typeof c.visionIndexRank === 'number' && Number.isSafeInteger(c.visionIndexRank) && c.visionIndexRank >= 1) {
      score += 1 / (k + c.visionIndexRank);
    }
    if (
      typeof c.visualEmbeddingRank === 'number' &&
      Number.isSafeInteger(c.visualEmbeddingRank) &&
      c.visualEmbeddingRank >= 1 &&
      assertEmbeddingSpaceCompatible(expectedSpace, c.embeddingSpaceId).ok
    ) {
      score += 1 / (k + c.visualEmbeddingRank);
    }
    if (score > 0) {
      scored.push({ documentId: c.documentId, pageNumber: c.pageNumber, rrfScore: score });
    }
  }

  return scored
    .sort((a, b) => {
      if (Math.abs(b.rrfScore - a.rrfScore) > 1e-12) return b.rrfScore - a.rrfScore;
      if (a.documentId !== b.documentId) return a.documentId < b.documentId ? -1 : 1;
      return a.pageNumber - b.pageNumber;
    })
    .slice(0, limit);
}
