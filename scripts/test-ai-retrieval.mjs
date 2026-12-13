import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_HYBRID_ABSTENTION_POLICY,
  E5_SMALL_SPACE,
  RetrievalContractError,
  applyRerankContract,
  cosineSimilarity,
  fuseFamilyRrf,
  rankByCosine,
  scoreSoftLexicalSupport,
  selectHybridWithAbstention,
  spacesCompatible,
  tokenizeFrenchSupport,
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

test('tokenizeFrenchSupport normalizes accents, angle-bracket headers, singular/plural stems, and stopwords deterministically (E6-B4)', () => {
  const stems = tokenizeFrenchSupport("Comment utiliser <string.h> pour manipuler les chaînes d'entiers ?");
  assert.ok(stems.includes('string'));
  assert.ok(stems.includes('chaine'));
  assert.deepEqual(tokenizeFrenchSupport('chaîne entier premier'), tokenizeFrenchSupport('chaînes entiers premiers'));
  assert.ok(!stems.includes('comment'));
  assert.ok(!stems.includes('pour'));
  assert.deepEqual(tokenizeFrenchSupport('   ???  '), []);
});

test('selectHybridWithAbstention admits genuine French paraphrases and rejects in-domain near-miss negatives (E6-B4)', () => {
  const passages = [
    {
      id: 'p-eratosthene',
      page: 4,
      start: 0,
      text: "Le crible d'Ératosthène trouve les nombres premiers de 2 à N en rayant tous les multiples de chaque entier premier.",
    },
    {
      id: 'p-cesar',
      page: 5,
      start: 0,
      text: 'Le chiffrement par rotation de César se casse par analyse statistique de la fréquence des lettres.',
    },
    {
      id: 'p-pointeurs',
      page: 6,
      start: 0,
      text: 'Exercice 1 en langage C avec pointeurs et variables globales dans la fonction main.',
    },
  ];

  // Genuine French paraphrase: high dense score + >= 2 rare stems + >= 0.33 IDF coverage -> excerpts on p-eratosthene
  const queryPrime = 'Comment trouver les nombres premiers en rayant les multiples d’un entier ?';
  const paraDecision = selectHybridWithAbstention(
    queryPrime,
    passages,
    [
      { id: 'p-eratosthene', page: 4, start: 0, score: 0.8615 },
      { id: 'p-cesar', page: 5, start: 0, score: 0.78 },
    ],
  );
  assert.equal(paraDecision.outcome, 'excerpts');
  assert.equal(paraDecision.reason, 'passed');
  assert.deepEqual(paraDecision.candidates.map(c => c.id), ['p-eratosthene']);
  assert.ok(paraDecision.topMatchedStems >= DEFAULT_HYBRID_ABSTENTION_POLICY.minMatchedStems);
  assert.ok(paraDecision.topIdfCoverage >= DEFAULT_HYBRID_ABSTENTION_POLICY.minIdfCoverage);

  // Lower-IDF paraphrase (~0.32 on this 3-page fixture) safely abstains under default 0.33 floor
  // unless the caller explicitly configures a looser policy override.
  const lowIdfPara = selectHybridWithAbstention(
    'Comment repérer les entiers premiers en éliminant progressivement les multiples ?',
    passages,
    [
      { id: 'p-eratosthene', page: 4, start: 0, score: 0.8615 },
      { id: 'p-cesar', page: 5, start: 0, score: 0.78 },
    ],
  );
  assert.equal(lowIdfPara.outcome, 'no_evidence');
  assert.equal(lowIdfPara.reason, 'below_idf_coverage');
  const lowIdfParaOverride = selectHybridWithAbstention(
    'Comment repérer les entiers premiers en éliminant progressivement les multiples ?',
    passages,
    [
      { id: 'p-eratosthene', page: 4, start: 0, score: 0.8615 },
      { id: 'p-cesar', page: 5, start: 0, score: 0.78 },
    ],
    { minIdfCoverage: 0.25 },
  );
  assert.equal(lowIdfParaOverride.outcome, 'excerpts');
  assert.deepEqual(lowIdfParaOverride.candidates.map(c => c.id), ['p-eratosthene']);

  // In-domain near-miss negative with high dense score (0.8482) but absent rare stems -> fail closed to no_evidence!
  const negDecision = selectHybridWithAbstention(
    'Comment équilibrer un arbre rouge-noir en langage C ?',
    passages,
    [
      { id: 'p-pointeurs', page: 6, start: 0, score: 0.8482 },
      { id: 'p-eratosthene', page: 4, start: 0, score: 0.79 },
    ],
  );
  assert.equal(negDecision.outcome, 'no_evidence');
  assert.deepEqual(negDecision.candidates, []);
  assert.ok(
    negDecision.reason === 'insufficient_lexical_support' || negDecision.reason === 'below_idf_coverage',
  );

  // Low dense score fails closed even when lexical stems overlap
  const lowDense = selectHybridWithAbstention(
    'Comment repérer les entiers premiers en éliminant progressivement les multiples ?',
    passages,
    [{ id: 'p-eratosthene', page: 4, start: 0, score: 0.72 }],
  );
  assert.equal(lowDense.outcome, 'no_evidence');
  assert.equal(lowDense.reason, 'below_dense_threshold');

  // Out-of-scope dense candidate IDs are ignored (fail closed)
  const foreignDense = selectHybridWithAbstention(
    'Comment repérer les entiers premiers en éliminant progressivement les multiples ?',
    passages,
    [{ id: 'foreign-doc-passage', page: 1, start: 0, score: 0.99 }],
  );
  assert.equal(foreignDense.outcome, 'no_evidence');
  assert.equal(foreignDense.reason, 'no_candidates');

  // Invalid policy thresholds fail closed with RetrievalContractError
  assert.throws(
    () => selectHybridWithAbstention('entiers premiers', passages, [{ id: 'p-eratosthene', page: 4, start: 0, score: 0.9 }], { minDenseScore: 1.5 }),
    RetrievalContractError,
  );
  assert.throws(
    () => selectHybridWithAbstention('entiers premiers', passages, [{ id: 'p-eratosthene', page: 4, start: 0, score: 0.9 }], { minMatchedStems: 0 }),
    RetrievalContractError,
  );
  assert.throws(
    () => selectHybridWithAbstention('entiers premiers', passages, [{ id: 'p-eratosthene', page: 4, start: 0, score: 0.9 }], { minIdfCoverage: 0 }),
    RetrievalContractError,
  );
  assert.equal(scoreSoftLexicalSupport('???', passages).length, 0);

  // Non-finite/missing dense scores on lexically matching passages MUST fail closed (never fail open via NaN < threshold === false)
  for (const badCandidate of [
    { id: 'p-eratosthene', page: 4, start: 0, score: Number.NaN },
    { id: 'p-eratosthene', page: 4, start: 0, score: Number.POSITIVE_INFINITY },
    { id: 'p-eratosthene', page: 4, start: 0 },
  ]) {
    const badDecision = selectHybridWithAbstention(queryPrime, passages, [badCandidate]);
    assert.equal(badDecision.outcome, 'no_evidence');
    assert.equal(badDecision.reason, 'no_candidates');
    assert.deepEqual(badDecision.candidates, []);
  }

  const malformedDense = selectHybridWithAbstention(
    queryPrime,
    passages,
    [
      { id: 'p-pointeurs', page: 6, start: 0, score: Number.NaN },
      { id: 'p-cesar', page: 5, start: 0 },
      { id: 'p-eratosthene', page: 4, start: 0, score: 0.86 },
    ],
  );
  assert.equal(malformedDense.outcome, 'excerpts');
  assert.deepEqual(malformedDense.candidates.map(c => c.id), ['p-eratosthene']);

  // Lexical-only candidates absent from denseCandidates never pass even when minDenseScore <= 0
  const lexOnly = selectHybridWithAbstention(
    queryPrime,
    passages,
    [{ id: 'p-cesar', page: 5, start: 0, score: -0.5 }],
    { minDenseScore: -0.2 },
  );
  assert.equal(lexOnly.outcome, 'no_evidence');
  assert.equal(lexOnly.reason, 'below_dense_threshold');

  // limit > 1 filters the full fused shortlist before slicing, skipping a failing fused rank-2 (1/22 + 1/23 = 0.08893) to admit fused rank-3 (1/24 + 1/22 = 0.08712)
  const multiPassages = [
    ...passages,
    {
      id: 'p-single-stem',
      page: 7,
      start: 0,
      text: 'Remarque générale sur les multiples en arithmétique modulaire.',
    },
    {
      id: 'p-eratosthene-2',
      page: 8,
      start: 0,
      text: 'Complément sur les entiers premiers et la suppression des multiples.',
    },
  ];
  const multiDense = [
    { id: 'p-eratosthene', page: 4, start: 0, score: 0.9 },
    { id: 'p-single-stem', page: 7, start: 0, score: 0.89 },
    { id: 'p-pointeurs', page: 6, start: 0, score: 0.87 },
    { id: 'p-eratosthene-2', page: 8, start: 0, score: 0.85 },
  ];
  const multiSoft = scoreSoftLexicalSupport(queryPrime, multiPassages).filter(s => s.matchedStems > 0);
  assert.deepEqual(
    multiSoft.map(s => s.id),
    ['p-eratosthene', 'p-eratosthene-2', 'p-single-stem'],
  );
  const rawFused = fuseFamilyRrf(
    [
      { family: 'dense', candidates: multiDense },
      {
        family: 'lexical',
        candidates: multiSoft.map(s => ({ id: s.id, page: s.page, start: s.start, score: s.idfCoverage })),
      },
    ],
    { k: 20, limit: 4 },
  );
  assert.deepEqual(rawFused.slice(0, 3).map(c => c.id), ['p-eratosthene', 'p-single-stem', 'p-eratosthene-2']);

  const multiDecision = selectHybridWithAbstention(queryPrime, multiPassages, multiDense, { limit: 2 });
  assert.equal(multiDecision.outcome, 'excerpts');
  assert.deepEqual(multiDecision.candidates.map(c => c.id), ['p-eratosthene', 'p-eratosthene-2']);

  // Duplicate passage IDs fail closed with RetrievalContractError even when denseCandidates is empty
  assert.throws(
    () => scoreSoftLexicalSupport('entiers premiers', [passages[0], passages[0]]),
    RetrievalContractError,
  );
  assert.throws(
    () => selectHybridWithAbstention('entiers premiers', [passages[0], passages[0]], [{ id: 'p-eratosthene', page: 4, start: 0, score: 0.9 }]),
    RetrievalContractError,
  );
  assert.throws(
    () => selectHybridWithAbstention('entiers premiers', [passages[0], passages[0]], []),
    RetrievalContractError,
  );

  // E7 blind-holdout regression: case-insensitive one-third IDF floor (0.33) rejects in-domain near-miss distractors
  // even when 2-3 generic course stems match with high dense similarity (e.g., Weibull asked against a Gaussian-only course).
  assert.equal(DEFAULT_HYBRID_ABSTENTION_POLICY.minIdfCoverage, 0.33);
  const probaPassages = [
    {
      id: 'p-cont',
      page: 1,
      start: 0,
      text: 'Variables aléatoires continues : la fonction fX est la densité de probabilité qui définit la loi de X.',
    },
    {
      id: 'p-usuelles',
      page: 2,
      start: 0,
      text: 'Lois continues usuelles : loi uniforme continue, loi normale de paramètres mu et sigma, loi exponentielle.',
    },
    {
      id: 'p-normale',
      page: 4,
      start: 0,
      text: 'Loi normale centrée réduite : moyenne nulle, écart-type 1, densité de probabilité gaussienne en cloche.',
    },
    {
      id: 'p-table',
      page: 5,
      start: 0,
      text: 'Table de la loi gaussienne : bornes d’un intervalle centré en zéro pour une probabilité connue.',
    },
  ];
  const nearMissLowercase = selectHybridWithAbstention(
    'quelle est la densité de probabilité d’une loi de weibull de paramètre de forme k ?',
    probaPassages,
    [
      { id: 'p-normale', page: 4, start: 0, score: 0.84 },
      { id: 'p-cont', page: 1, start: 0, score: 0.83 },
    ],
  );
  assert.equal(nearMissLowercase.outcome, 'no_evidence');
  assert.equal(nearMissLowercase.reason, 'below_idf_coverage');
  assert.deepEqual(nearMissLowercase.candidates, []);
  assert.ok(nearMissLowercase.topMatchedStems >= 2);
  assert.ok(nearMissLowercase.topIdfCoverage < DEFAULT_HYBRID_ABSTENTION_POLICY.minIdfCoverage);
});
