export interface EmbeddingSpaceDescriptor {
  readonly id: string;
  readonly model: string;
  readonly revision: string;
  readonly dims: number;
  readonly queryPrefix: string;
  readonly passagePrefix: string;
  readonly pooling: 'mean' | 'cls';
  readonly normalization: 'l2';
}

export interface RankedCandidate {
  readonly id: string;
  readonly page: number;
  readonly start: number;
  readonly score?: number;
}

export interface EmbeddedPassage extends RankedCandidate {
  readonly space: EmbeddingSpaceDescriptor;
  readonly vector: readonly number[] | Float64Array;
}

export interface RetrievalBranch {
  readonly family: 'lexical' | 'dense' | 'visual';
  readonly variantId: string;
  readonly candidates: readonly RankedCandidate[];
}

export interface RankByCosineOptions {
  readonly limit?: number;
  readonly minScore?: number;
}

export interface FamilyRrfOptions {
  readonly k?: number;
  readonly weights?: Partial<Record<'lexical' | 'dense' | 'visual', number>>;
  readonly limit?: number;
  readonly exactIdentifierHits?: readonly RankedCandidate[] | null;
}

export interface RerankEntry {
  readonly index: number;
  readonly score: number;
}

export interface RerankResult {
  readonly applied: boolean;
  readonly reason?: string;
  readonly candidates: RankedCandidate[];
}

export class RetrievalContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetrievalContractError';
  }
}

export const E5_SMALL_SPACE: EmbeddingSpaceDescriptor = {
  id: 'e5-small-v1',
  model: 'intfloat/multilingual-e5-small',
  revision: '614241f622f53c4eeff9890bdc4f31cfecc418b3',
  dims: 384,
  queryPrefix: 'query: ',
  passagePrefix: 'passage: ',
  pooling: 'mean',
  normalization: 'l2',
};

const ALLOWED_FAMILIES = new Set<'lexical' | 'dense' | 'visual'>(['lexical', 'dense', 'visual']);
const NORM_SQ_TOLERANCE = 0.02;
const MAX_UNIT_COORD = Math.sqrt(1 + NORM_SQ_TOLERANCE);

function quantizeScore(score: number): number {
  return Math.round(score * 1e12);
}

function compareCandidates(a: RankedCandidate, b: RankedCandidate): number {
  const qDiff = quantizeScore(b.score ?? 0) - quantizeScore(a.score ?? 0);
  if (qDiff !== 0) return qDiff;
  if (a.page !== b.page) return a.page - b.page;
  if (a.start !== b.start) return a.start - b.start;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function isValidEmbeddingSpace(space: EmbeddingSpaceDescriptor): boolean {
  if (!space || typeof space !== 'object') return false;
  return (
    typeof space.id === 'string' &&
    space.id.trim().length > 0 &&
    typeof space.model === 'string' &&
    space.model.trim().length > 0 &&
    typeof space.revision === 'string' &&
    space.revision.trim().length > 0 &&
    Number.isSafeInteger(space.dims) &&
    space.dims > 0 &&
    typeof space.queryPrefix === 'string' &&
    typeof space.passagePrefix === 'string' &&
    (space.pooling === 'mean' || space.pooling === 'cls') &&
    space.normalization === 'l2'
  );
}

export function spacesCompatible(a: EmbeddingSpaceDescriptor, b: EmbeddingSpaceDescriptor): boolean {
  if (!isValidEmbeddingSpace(a) || !isValidEmbeddingSpace(b)) return false;
  return (
    a.id === b.id &&
    a.model === b.model &&
    a.revision === b.revision &&
    a.dims === b.dims &&
    a.queryPrefix === b.queryPrefix &&
    a.passagePrefix === b.passagePrefix &&
    a.pooling === b.pooling &&
    a.normalization === b.normalization
  );
}

export function validateUnitVector(vector: unknown, space: EmbeddingSpaceDescriptor): Float64Array {
  if (!isValidEmbeddingSpace(space)) {
    throw new RetrievalContractError('invalid embedding space descriptor');
  }
  const isTyped = vector instanceof Float64Array || vector instanceof Float32Array;
  if (!Array.isArray(vector) && !isTyped) {
    throw new RetrievalContractError('embedding vector must be a numeric array');
  }
  if (vector.length !== space.dims) {
    throw new RetrievalContractError(`embedding dimension mismatch: got ${vector.length}, expected ${space.dims}`);
  }
  const out = new Float64Array(space.dims);
  let sumSq = 0;
  for (let i = 0; i < space.dims; i += 1) {
    const v = vector[i];
    if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > MAX_UNIT_COORD) {
      throw new RetrievalContractError(`invalid embedding coordinate at index ${i}`);
    }
    out[i] = v;
    sumSq += v * v;
  }
  if (sumSq === 0 || Math.abs(sumSq - 1) > NORM_SQ_TOLERANCE) {
    throw new RetrievalContractError(`embedding vector is not L2 unit-normalized (norm^2=${sumSq})`);
  }
  return out;
}

export function cosineSimilarity(a: Float64Array, b: Float64Array, space: EmbeddingSpaceDescriptor): number {
  if (a.length !== space.dims || b.length !== space.dims) {
    throw new RetrievalContractError('cosine similarity vector dimension mismatch');
  }
  let dot = 0;
  for (let i = 0; i < space.dims; i += 1) {
    dot += a[i] * b[i];
  }
  return Math.max(-1, Math.min(1, dot));
}

export function rankByCosine(
  queryVector: unknown,
  querySpace: EmbeddingSpaceDescriptor,
  passages: readonly EmbeddedPassage[],
  options: RankByCosineOptions = {},
): RankedCandidate[] {
  const qVec = validateUnitVector(queryVector, querySpace);
  const limit = options.limit ?? 20;
  const minScore = options.minScore ?? -1;
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new RetrievalContractError('limit must be a positive integer');
  }
  if (typeof minScore !== 'number' || !Number.isFinite(minScore)) {
    throw new RetrievalContractError('minScore must be finite');
  }

  const scored: RankedCandidate[] = [];
  for (const passage of passages) {
    if (!spacesCompatible(querySpace, passage.space)) {
      throw new RetrievalContractError(`incompatible embedding space for passage ${passage.id}`);
    }
    const pVec = validateUnitVector(passage.vector, querySpace);
    const score = cosineSimilarity(qVec, pVec, querySpace);
    if (score >= minScore) {
      scored.push({
        id: passage.id,
        page: passage.page,
        start: passage.start,
        score,
      });
    }
  }
  scored.sort(compareCandidates);
  return scored.slice(0, limit);
}

export function fuseFamilyRrf(
  branches: readonly RetrievalBranch[],
  options: FamilyRrfOptions = {},
): RankedCandidate[] {
  const limit = options.limit ?? 6;
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new RetrievalContractError('limit must be a positive integer');
  }

  // Exact-identifier bypass: strict identifier hits never get diluted by semantic neighbors.
  if (options.exactIdentifierHits != null) {
    return options.exactIdentifierHits.slice(0, limit).map(c => ({
      id: c.id,
      page: c.page,
      start: c.start,
      ...(c.score !== undefined ? { score: c.score } : {}),
    }));
  }

  const k = options.k ?? 60;
  if (typeof k !== 'number' || !Number.isFinite(k) || k <= 0) {
    throw new RetrievalContractError('RRF k must be a positive finite number');
  }
  const weights: Record<'lexical' | 'dense' | 'visual', number> = {
    lexical: options.weights?.lexical ?? 1,
    dense: options.weights?.dense ?? 1,
    visual: options.weights?.visual ?? 1,
  };
  for (const [family, weight] of Object.entries(weights)) {
    if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0) {
      throw new RetrievalContractError(`invalid weight for family ${family}`);
    }
  }

  // Track best reciprocal-rank contribution per (candidateId, family) so duplicate variants
  // within the same family never inflate that family's score.
  const metaById = new Map<string, { page: number; start: number }>();
  const familyBestById = new Map<string, Map<'lexical' | 'dense' | 'visual', number>>();

  for (const branch of branches) {
    if (!ALLOWED_FAMILIES.has(branch.family)) {
      throw new RetrievalContractError(`unknown retrieval family: ${String(branch.family)}`);
    }
    if (weights[branch.family] === 0) {
      continue;
    }
    const seenInVariant = new Set<string>();
    let rank = 0;
    for (const candidate of branch.candidates) {
      if (seenInVariant.has(candidate.id)) continue;
      seenInVariant.add(candidate.id);
      rank += 1;

      if (!metaById.has(candidate.id)) {
        metaById.set(candidate.id, { page: candidate.page, start: candidate.start });
      }
      let famMap = familyBestById.get(candidate.id);
      if (!famMap) {
        famMap = new Map();
        familyBestById.set(candidate.id, famMap);
      }
      const contrib = 1 / (k + rank);
      const prev = famMap.get(branch.family) ?? 0;
      if (contrib > prev) {
        famMap.set(branch.family, contrib);
      }
    }
  }

  const fused: RankedCandidate[] = [];
  for (const [id, famMap] of familyBestById.entries()) {
    let totalScore = 0;
    for (const [family, bestContrib] of famMap.entries()) {
      totalScore += weights[family] * bestContrib;
    }
    const meta = metaById.get(id)!;
    fused.push({ id, page: meta.page, start: meta.start, score: totalScore });
  }
  fused.sort(compareCandidates);
  return fused.slice(0, limit);
}

export function applyRerankContract(
  candidates: readonly RankedCandidate[],
  rerankOutput: unknown,
  limit: number,
): RerankResult {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new RetrievalContractError('limit must be a positive integer');
  }
  const safeLimit = Math.min(limit, candidates.length);
  const fallback = candidates.slice(0, safeLimit).map(c => ({ ...c }));

  if (!Array.isArray(rerankOutput)) {
    return { applied: false, reason: 'rerank_output_not_array', candidates: fallback };
  }
  if (rerankOutput.length !== safeLimit) {
    return { applied: false, reason: 'rerank_cardinality_mismatch', candidates: fallback };
  }

  const seenIndices = new Set<number>();
  const parsed: RerankEntry[] = [];
  for (const item of rerankOutput) {
    if (!item || typeof item !== 'object') {
      return { applied: false, reason: 'rerank_entry_malformed', candidates: fallback };
    }
    const idx = (item as { index?: unknown }).index;
    const score = (item as { score?: unknown }).score;
    if (typeof idx !== 'number' || !Number.isSafeInteger(idx) || idx < 0 || idx >= candidates.length) {
      return { applied: false, reason: 'rerank_index_out_of_bounds', candidates: fallback };
    }
    if (seenIndices.has(idx)) {
      return { applied: false, reason: 'rerank_duplicate_index', candidates: fallback };
    }
    if (typeof score !== 'number' || !Number.isFinite(score)) {
      return { applied: false, reason: 'rerank_non_finite_score', candidates: fallback };
    }
    seenIndices.add(idx);
    parsed.push({ index: idx, score });
  }

  parsed.sort((a, b) => {
    const qDiff = quantizeScore(b.score) - quantizeScore(a.score);
    if (qDiff !== 0) return qDiff;
    return a.index - b.index;
  });

  return {
    applied: true,
    candidates: parsed.map(entry => ({
      ...candidates[entry.index],
      score: entry.score,
    })),
  };
}

// Karpathy Experiment E6 (B4): Deterministic French lexical-support abstention gate
// for hybrid (lexical + dense) fallback. Blocks in-domain near-miss negatives where
// dense cosine is high but domain-specific IDF lexical support is absent.

const FRENCH_SUPPORT_STOPWORDS = new Set([
  'les', 'des', 'une', 'dans', 'pour', 'avec', 'sur', 'par', 'est', 'sont', 'que', 'qui',
  'quoi', 'quel', 'quelle', 'quels', 'quelles', 'comment', 'pourquoi', 'peut', 'peux',
  'pouvez', 'donne', 'explique', 'montre', 'resume', 'calculer', 'determiner', 'trouver',
  'etre', 'avoir', 'fait', 'faire', 'plus', 'moins', 'tout', 'tous', 'toute', 'toutes',
  'cette', 'cet', 'ces', 'son', 'ses', 'leur', 'leurs', 'aux', 'dun', 'dune', 'entre',
  'lors', 'selon', 'sans', 'tres', 'bien', 'aussi', 'comme', 'ainsi', 'donc', 'mais',
  'ou', 'et', 'en', 'de', 'du', 'la', 'le', 'un', 'au', 'ce', 'se', 'sa', 'il', 'elle',
  'on', 'nous', 'vous', 'ils', 'elles', 'ne', 'pas', 'si', 'suivant', 'suivante',
  'fonction', 'signal', 'variable', 'exercice', 'question', 'partie', 'cours', 'methode',
  'permet', 'permettant',
]);

export interface LexicalSupportPassage {
  id: string;
  page: number;
  start: number;
  text: string;
}

export interface LexicalSupportScore {
  id: string;
  page: number;
  start: number;
  matchedStems: number;
  queryStemCount: number;
  idfCoverage: number;
}

export interface HybridAbstentionPolicy {
  minDenseScore?: number;
  minMatchedStems?: number;
  minIdfCoverage?: number;
  rrfK?: number;
  limit?: number;
}

export interface HybridAbstentionDecision {
  outcome: 'excerpts' | 'no_evidence';
  candidates: RankedCandidate[];
  topDenseScore: number;
  topMatchedStems: number;
  topIdfCoverage: number;
  reason:
    | 'passed'
    | 'no_candidates'
    | 'empty_query_stems'
    | 'below_dense_threshold'
    | 'insufficient_lexical_support'
    | 'below_idf_coverage';
}

export const DEFAULT_HYBRID_ABSTENTION_POLICY = Object.freeze({
  minDenseScore: 0.82,
  minMatchedStems: 2,
  minIdfCoverage: 0.33,
  rrfK: 20,
  limit: 1,
});

function stemFrenchToken(raw: string): string {
  let s = raw.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  if (s.length > 4 && s.endsWith('s')) {
    s = s.slice(0, -1);
  }
  if (
    s.length > 5 &&
    /(?:ation|ement|ique|euse|eur|ion|ee|er|ir|re)$/.test(s)
  ) {
    s = s.replace(/(?:ation|ement|ique|euse|eur|ion|ee|er|ir|re)$/, '');
  }
  return s;
}

export function tokenizeFrenchSupport(text: string): string[] {
  if (typeof text !== 'string' || !text.trim()) return [];
  const words =
    text
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[<>]/g, ' ')
      .match(/[a-z0-9]+/g) ?? [];
  const seen = new Set<string>();
  const stems: string[] = [];
  for (const w of words) {
    if (w.length < 3 || FRENCH_SUPPORT_STOPWORDS.has(w)) continue;
    const stemmed = stemFrenchToken(w);
    if (stemmed.length < 3 || seen.has(stemmed)) continue;
    seen.add(stemmed);
    stems.push(stemmed);
  }
  return stems;
}

export function scoreSoftLexicalSupport(
  query: string,
  passages: readonly LexicalSupportPassage[],
): LexicalSupportScore[] {
  const seenIds = new Set<string>();
  for (const p of passages) {
    if (seenIds.has(p.id)) {
      throw new RetrievalContractError(`duplicate passage id: ${p.id}`);
    }
    seenIds.add(p.id);
  }
  const queryStems = tokenizeFrenchSupport(query);
  if (queryStems.length === 0 || passages.length === 0) return [];

  const docTokenSets = passages.map((p) => ({
    passage: p,
    tokens: new Set(tokenizeFrenchSupport(p.text)),
  }));

  // Compute document frequency at page granularity so chunk count on one page does not skew IDF.
  const pageTokens = new Map<number, Set<string>>();
  for (const { passage, tokens } of docTokenSets) {
    let pageSet = pageTokens.get(passage.page);
    if (!pageSet) {
      pageSet = new Set();
      pageTokens.set(passage.page, pageSet);
    }
    for (const token of tokens) pageSet.add(token);
  }
  const pageCount = pageTokens.size;
  const df = new Map<string, number>();
  for (const pageSet of pageTokens.values()) {
    for (const token of pageSet) {
      df.set(token, (df.get(token) ?? 0) + 1);
    }
  }

  let totalIdf = 0;
  const stemWeight = new Map<string, number>();
  for (const stem of queryStems) {
    const w = Math.log((pageCount + 1) / ((df.get(stem) ?? 0) + 0.5));
    stemWeight.set(stem, w);
    totalIdf += w;
  }

  const scored: LexicalSupportScore[] = docTokenSets.map(({ passage, tokens }) => {
    let matchedStems = 0;
    let matchedIdf = 0;
    for (const stem of queryStems) {
      if (tokens.has(stem)) {
        matchedStems += 1;
        matchedIdf += stemWeight.get(stem) ?? 0;
      }
    }
    return {
      id: passage.id,
      page: passage.page,
      start: passage.start,
      matchedStems,
      queryStemCount: queryStems.length,
      idfCoverage: totalIdf > 0 ? matchedIdf / totalIdf : 0,
    };
  });

  scored.sort((a, b) => {
    const qDiff = quantizeScore(b.idfCoverage) - quantizeScore(a.idfCoverage);
    if (qDiff !== 0) return qDiff;
    if (b.matchedStems !== a.matchedStems) return b.matchedStems - a.matchedStems;
    if (a.page !== b.page) return a.page - b.page;
    if (a.start !== b.start) return a.start - b.start;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  return scored;
}

export function selectHybridWithAbstention(
  query: string,
  passages: readonly LexicalSupportPassage[],
  denseCandidates: readonly RankedCandidate[],
  policy: HybridAbstentionPolicy = {},
): HybridAbstentionDecision {
  const minDenseScore = policy.minDenseScore ?? DEFAULT_HYBRID_ABSTENTION_POLICY.minDenseScore;
  const minMatchedStems = policy.minMatchedStems ?? DEFAULT_HYBRID_ABSTENTION_POLICY.minMatchedStems;
  const minIdfCoverage = policy.minIdfCoverage ?? DEFAULT_HYBRID_ABSTENTION_POLICY.minIdfCoverage;
  const rrfK = policy.rrfK ?? DEFAULT_HYBRID_ABSTENTION_POLICY.rrfK;
  const limit = policy.limit ?? DEFAULT_HYBRID_ABSTENTION_POLICY.limit;

  if (typeof minDenseScore !== 'number' || !Number.isFinite(minDenseScore) || minDenseScore < -1 || minDenseScore > 1) {
    throw new RetrievalContractError('minDenseScore must be a finite number in [-1, 1]');
  }
  if (!Number.isSafeInteger(minMatchedStems) || minMatchedStems < 1) {
    throw new RetrievalContractError('minMatchedStems must be a positive integer');
  }
  if (typeof minIdfCoverage !== 'number' || !Number.isFinite(minIdfCoverage) || minIdfCoverage <= 0 || minIdfCoverage > 1) {
    throw new RetrievalContractError('minIdfCoverage must be a finite number in (0, 1]');
  }
  if (typeof rrfK !== 'number' || !Number.isFinite(rrfK) || rrfK <= 0) {
    throw new RetrievalContractError('rrfK must be a positive finite number');
  }
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new RetrievalContractError('limit must be a positive integer');
  }

  const passageIds = new Set<string>();
  for (const p of passages) {
    if (passageIds.has(p.id)) {
      throw new RetrievalContractError(`duplicate passage id: ${p.id}`);
    }
    passageIds.add(p.id);
  }

  if (passages.length === 0 || denseCandidates.length === 0) {
    return {
      outcome: 'no_evidence',
      candidates: [],
      topDenseScore: 0,
      topMatchedStems: 0,
      topIdfCoverage: 0,
      reason: 'no_candidates',
    };
  }

  const validDense = denseCandidates.filter(
    (c) => passageIds.has(c.id) && typeof c.score === 'number' && Number.isFinite(c.score),
  );
  if (validDense.length === 0) {
    return {
      outcome: 'no_evidence',
      candidates: [],
      topDenseScore: 0,
      topMatchedStems: 0,
      topIdfCoverage: 0,
      reason: 'no_candidates',
    };
  }

  const softScores = scoreSoftLexicalSupport(query, passages);
  if (softScores.length === 0) {
    return {
      outcome: 'no_evidence',
      candidates: [],
      topDenseScore: 0,
      topMatchedStems: 0,
      topIdfCoverage: 0,
      reason: 'empty_query_stems',
    };
  }

  const softById = new Map<string, LexicalSupportScore>();
  for (const s of softScores) {
    if (!softById.has(s.id)) softById.set(s.id, s);
  }
  const denseById = new Map<string, number>();
  for (const c of validDense) {
    const score = c.score!;
    const prev = denseById.get(c.id);
    if (prev === undefined || score > prev) denseById.set(c.id, score);
  }

  const softBranchCandidates: RankedCandidate[] = softScores
    .filter((s) => s.matchedStems >= 1)
    .slice(0, 6)
    .map((s) => ({ id: s.id, page: s.page, start: s.start, score: s.idfCoverage }));

  const fused = fuseFamilyRrf(
    [
      { family: 'dense', variantId: 'e5-dense', candidates: validDense },
      ...(softBranchCandidates.length > 0
        ? [{ family: 'lexical' as const, variantId: 'soft-idf', candidates: softBranchCandidates }]
        : []),
    ],
    { k: rrfK, weights: { dense: 1, lexical: 1 }, limit: Math.max(limit, passages.length) },
  );

  if (fused.length === 0) {
    return {
      outcome: 'no_evidence',
      candidates: [],
      topDenseScore: 0,
      topMatchedStems: 0,
      topIdfCoverage: 0,
      reason: 'no_candidates',
    };
  }

  const top = fused[0];
  const topDenseOpt = denseById.get(top.id);
  const topDenseScore = topDenseOpt ?? 0;
  const topSoft = softById.get(top.id);
  const topMatchedStems = topSoft?.matchedStems ?? 0;
  const topIdfCoverage = topSoft?.idfCoverage ?? 0;

  if (topDenseOpt === undefined || topDenseOpt < minDenseScore) {
    return {
      outcome: 'no_evidence',
      candidates: [],
      topDenseScore,
      topMatchedStems,
      topIdfCoverage,
      reason: 'below_dense_threshold',
    };
  }
  if (topMatchedStems < minMatchedStems) {
    return {
      outcome: 'no_evidence',
      candidates: [],
      topDenseScore,
      topMatchedStems,
      topIdfCoverage,
      reason: 'insufficient_lexical_support',
    };
  }
  if (topIdfCoverage < minIdfCoverage) {
    return {
      outcome: 'no_evidence',
      candidates: [],
      topDenseScore,
      topMatchedStems,
      topIdfCoverage,
      reason: 'below_idf_coverage',
    };
  }

  // Only emit candidates from the full fused shortlist that individually pass the abstention gate.
  const admitted = fused.filter((c) => {
    const d = denseById.get(c.id);
    const s = softById.get(c.id);
    return (
      d !== undefined &&
      d >= minDenseScore &&
      (s?.matchedStems ?? 0) >= minMatchedStems &&
      (s?.idfCoverage ?? 0) >= minIdfCoverage
    );
  });

  return {
    outcome: 'excerpts',
    candidates: admitted.slice(0, limit),
    topDenseScore,
    topMatchedStems,
    topIdfCoverage,
    reason: 'passed',
  };
}
