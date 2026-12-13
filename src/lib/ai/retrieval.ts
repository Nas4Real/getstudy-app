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
