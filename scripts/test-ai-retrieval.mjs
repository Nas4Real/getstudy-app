import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  E5_SMALL_SPACE,
  RetrievalContractError,
  applyRerankContract,
  cosineSimilarity,
  fuseFamilyRrf,
  rankByCosine,
  spacesCompatible,
  validateUnitVector,
} from '../src/lib/ai/retrieval.ts';

function unitVec(dims, activeIndices) {
  const vec = new Array(dims).fill(0);
  const v = 1 / Math.sqrt(activeIndices.length);
  for (const idx of activeIndices) vec[idx] = v;
  return vec;
}

test('spacesCompatible rejects identical-dimension spaces with different model, revision, prefix, or pooling', () => {
  assert.equal(spacesCompatible(E5_SMALL_SPACE, { ...E5_SMALL_SPACE }), true);
  assert.equal(spacesCompatible(E5_SMALL_SPACE, { ...E5_SMALL_SPACE, id: 'other-id' }), false);
  assert.equal(spacesCompatible(E5_SMALL_SPACE, { ...E5_SMALL_SPACE, model: 'other/model' }), false);
  assert.equal(spacesCompatible(E5_SMALL_SPACE, { ...E5_SMALL_SPACE, revision: 'deadbeef' }), false);
  assert.equal(spacesCompatible(E5_SMALL_SPACE, { ...E5_SMALL_SPACE, queryPrefix: '' }), false);
  assert.equal(spacesCompatible(E5_SMALL_SPACE, { ...E5_SMALL_SPACE, passagePrefix: 'query: ' }), false);
  assert.equal(spacesCompatible(E5_SMALL_SPACE, { ...E5_SMALL_SPACE, pooling: 'cls' }), false);
});

test('validateUnitVector enforces exact dims, finite bounds, and L2 unit norm', () => {
  const smallSpace = { ...E5_SMALL_SPACE, dims: 4 };
  const ok = validateUnitVector(unitVec(4, [0, 1]), smallSpace);
  assert.equal(ok.length, 4);

  assert.throws(() => validateUnitVector([1, 0, 0], smallSpace), RetrievalContractError);
  assert.throws(() => validateUnitVector([0, 0, 0, 0], smallSpace), RetrievalContractError);
  assert.throws(() => validateUnitVector([1, 1, 0, 0], smallSpace), RetrievalContractError);
  assert.throws(() => validateUnitVector([Number.NaN, 0, 0, 1], smallSpace), RetrievalContractError);
  assert.throws(() => validateUnitVector([Number.POSITIVE_INFINITY, 0, 0, 0], smallSpace), RetrievalContractError);
  assert.throws(() => validateUnitVector('not-an-array', smallSpace), RetrievalContractError);
});

test('rankByCosine fails closed on incompatible space, ranks deterministically, and honors minScore abstention', () => {
  const space = { ...E5_SMALL_SPACE, dims: 4 };
  const q = unitVec(4, [0]);
  const passages = [
    { id: 'p-low', page: 1, start: 0, space, vector: unitVec(4, [3]) },       // cos = 0
    { id: 'p-mid', page: 2, start: 0, space, vector: unitVec(4, [0, 1]) },    // cos = 0.7071
    { id: 'p-hi', page: 3, start: 0, space, vector: unitVec(4, [0]) },        // cos = 1.0
  ];

  const ranked = rankByCosine(q, space, passages, { limit: 6, minScore: 0.5 });
  assert.deepEqual(ranked.map(r => r.id), ['p-hi', 'p-mid']);
  assert.equal(Math.round(ranked[0].score * 10000) / 10000, 1);

  // Cosine similarity helper matches
  assert.equal(
    Math.round(cosineSimilarity(validateUnitVector(q, space), validateUnitVector(passages[1].vector, space), space) * 10000) / 10000,
    0.7071,
  );

  // Mixed space must fail closed!
  const foreignSpace = { ...space, revision: 'incompatible-rev' };
  assert.throws(
    () => rankByCosine(q, space, [{ id: 'p-bad', page: 1, start: 0, space: foreignSpace, vector: unitVec(4, [0]) }]),
    RetrievalContractError,
  );
});

test('fuseFamilyRrf is duplicate-variant invariant and preserves exact-identifier bypass', () => {
  const c1 = { id: 'p1', page: 1, start: 0 };
  const c2 = { id: 'p2', page: 2, start: 0 };
  const c3 = { id: 'p3', page: 3, start: 0 };

  const singleLex = fuseFamilyRrf(
    [
      { family: 'lexical', variantId: 'lex-orig', candidates: [c1, c2] },
      { family: 'dense', variantId: 'e5-query', candidates: [c2, c3] },
    ],
    { k: 60, weights: { lexical: 1, dense: 1 }, limit: 6 },
  );

  // Adding 3 duplicate lexical variants MUST yield identical scores and order (duplicate-invariant!)
  const dupLex = fuseFamilyRrf(
    [
      { family: 'lexical', variantId: 'lex-orig', candidates: [c1, c2] },
      { family: 'lexical', variantId: 'lex-dup-1', candidates: [c1, c2] },
      { family: 'lexical', variantId: 'lex-dup-2', candidates: [c1, c2] },
      { family: 'dense', variantId: 'e5-query', candidates: [c2, c3] },
    ],
    { k: 60, weights: { lexical: 1, dense: 1 }, limit: 6 },
  );

  assert.deepEqual(dupLex, singleLex);
  // c2 appears at rank 2 in lexical (1/62) + rank 1 in dense (1/61) => highest fused score!
  assert.equal(singleLex[0].id, 'p2');
  const expectedC2 = 1 / 62 + 1 / 61;
  assert.ok(Math.abs(singleLex[0].score - expectedC2) < 1e-12);

  // Exact-identifier bypass: dense cannot override an exact identifier match
  const bypassed = fuseFamilyRrf(
    [
      { family: 'dense', variantId: 'e5-query', candidates: [c2, c3] },
    ],
    { exactIdentifierHits: [c1], limit: 6 },
  );
  assert.deepEqual(bypassed.map(x => x.id), ['p1']);
});

test('applyRerankContract validates unique indices, finite scores, and exact cardinality, bypassing safely on invalid output', () => {
  const candidates = [
    { id: 'p1', page: 1, start: 0, score: 0.5 },
    { id: 'p2', page: 2, start: 0, score: 0.4 },
    { id: 'p3', page: 3, start: 0, score: 0.3 },
  ];

  // Valid rerank
  const ok = applyRerankContract(
    candidates,
    [
      { index: 2, score: 0.95 },
      { index: 0, score: 0.8 },
    ],
    2,
  );
  assert.equal(ok.applied, true);
  assert.deepEqual(ok.candidates.map(c => c.id), ['p3', 'p1']);

  // Duplicate index -> bypass
  const dup = applyRerankContract(
    candidates,
    [
      { index: 1, score: 0.9 },
      { index: 1, score: 0.8 },
    ],
    2,
  );
  assert.equal(dup.applied, false);
  assert.deepEqual(dup.candidates.map(c => c.id), ['p1', 'p2']);

  // Non-finite score -> bypass
  const nan = applyRerankContract(
    candidates,
    [
      { index: 1, score: Number.NaN },
      { index: 0, score: 0.5 },
    ],
    2,
  );
  assert.equal(nan.applied, false);
  assert.deepEqual(nan.candidates.map(c => c.id), ['p1', 'p2']);

  // Wrong cardinality -> bypass
  const short = applyRerankContract(candidates, [{ index: 2, score: 0.9 }], 2);
  assert.equal(short.applied, false);
  assert.deepEqual(short.candidates.map(c => c.id), ['p1', 'p2']);

  // Out-of-bounds index -> bypass
  const oob = applyRerankContract(
    candidates,
    [
      { index: 99, score: 0.9 },
      { index: 0, score: 0.5 },
    ],
    2,
  );
  assert.equal(oob.applied, false);

  // Invalid limit fails closed with RetrievalContractError (E4-RET-003)
  assert.throws(() => applyRerankContract(candidates, [{ index: 0, score: 0.9 }], Number.NaN), RetrievalContractError);
  assert.throws(() => applyRerankContract(candidates, [{ index: 0, score: 0.9 }], 1.5), RetrievalContractError);
  assert.throws(() => applyRerankContract(candidates, [{ index: 0, score: 0.9 }], 0), RetrievalContractError);
});

test('spacesCompatible rejects empty or malformed descriptors (E4-RET-004)', () => {
  assert.equal(spacesCompatible({}, {}), false);
  assert.equal(spacesCompatible({ ...E5_SMALL_SPACE, id: '' }, { ...E5_SMALL_SPACE, id: '' }), false);
  assert.equal(spacesCompatible({ ...E5_SMALL_SPACE, dims: 0 }, { ...E5_SMALL_SPACE, dims: 0 }), false);
  assert.equal(spacesCompatible({ ...E5_SMALL_SPACE, pooling: 'max' }, { ...E5_SMALL_SPACE, pooling: 'max' }), false);
});

test('rankByCosine preserves antiparallel unit vectors under default minScore and accepts float32-normalized axis vectors (E4-RET-001)', () => {
  const space3 = { ...E5_SMALL_SPACE, dims: 3 };
  const q = [1 / Math.sqrt(3), 1 / Math.sqrt(3), 1 / Math.sqrt(3)];
  const anti = [-1 / Math.sqrt(3), -1 / Math.sqrt(3), -1 / Math.sqrt(3)];
  const ranked = rankByCosine(q, space3, [{ id: 'anti', page: 1, start: 0, space: space3, vector: anti }]);
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].id, 'anti');
  assert.equal(ranked[0].score, -1);

  // Float32-rounded single-axis unit vector within L2 tolerance
  const axis = validateUnitVector([1.0000001, 0, 0], space3);
  assert.equal(axis.length, 3);
  assert.ok(cosineSimilarity(axis, axis, space3) <= 1);
});

test('fuseFamilyRrf skips zero-weighted families and rejects unknown runtime family names (E4-RET-002)', () => {
  const c1 = { id: 'p1', page: 1, start: 0 };
  const c2 = { id: 'p2', page: 2, start: 0 };

  const fused = fuseFamilyRrf(
    [
      { family: 'lexical', variantId: 'lex', candidates: [c1] },
      { family: 'dense', variantId: 'e5', candidates: [c2] },
    ],
    { weights: { lexical: 1, dense: 0 }, limit: 6 },
  );
  assert.deepEqual(fused.map(c => c.id), ['p1']);

  assert.throws(
    () => fuseFamilyRrf([{ family: 'unknown', variantId: 'bad', candidates: [c1] }]),
    RetrievalContractError,
  );
});

test('rankByCosine tie-breaking is transitive on closely spaced scores (E4-RET-005)', () => {
  // Three items separated by 0.75e-12 should not cycle; quantized scores keep strict weak order
  const space2 = { ...E5_SMALL_SPACE, dims: 2 };
  const q = [1, 0];
  const pA = { id: 'a', page: 3, start: 0, space: space2, vector: [1, 0] };
  const pB = { id: 'b', page: 2, start: 0, space: space2, vector: [Math.cos(1e-6), Math.sin(1e-6)] };
  const pC = { id: 'c', page: 1, start: 0, space: space2, vector: [Math.cos(1.4e-6), Math.sin(1.4e-6)] };
  const r1 = rankByCosine(q, space2, [pA, pB, pC]);
  const r2 = rankByCosine(q, space2, [pC, pB, pA]);
  assert.deepEqual(r1.map(x => x.id), r2.map(x => x.id));
});
