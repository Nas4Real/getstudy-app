import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  buildRollbackEvalSql,
  buildRollbackLexicalFeaturesSql,
  buildStudioEvalDigest,
  chunkTextByCodepoints,
  corpusSha256,
  runHybridEvalFromFeatures,
  scoreRetrievalRun,
  validateCorpus,
} from './ai-l2-eval.mjs';

function makeMiniCorpus() {
  return {
    schemaVersion: 'getstudy-l2-dev-corpus-v1',
    provenance: 'synthetic_dev_only_not_release_certification',
    split: 'dev_synthetic',
    locked_holdout: false,
    courses: [
      {
        id: 'math',
        title: 'Analyse réelle',
        pages: [
          { page: 1, label: 'Exercice 12', text: 'Exercice 12. Calculer la dérivée de f(x) = x^2.' },
          { page: 2, label: 'Exercice 12a', text: 'Exercice 12a. Étudier la limite en zéro.' },
        ],
      },
      {
        id: 'phys',
        title: 'Électricité',
        pages: [
          { page: 1, label: 'Formule 1.2', text: "Formule 1.2. La loi d'Ohm s'écrit U = R * I." },
        ],
      },
    ],
    queries: [
      {
        id: 'q-exact-ok',
        courseId: 'math',
        category: 'identifier_exact',
        question: "Explique-moi l'exercice 12",
        expectedOutcome: 'excerpts',
        expectedPages: [1],
      },
      {
        id: 'q-exact-bad',
        courseId: 'math',
        category: 'identifier_exact',
        question: "Explique-moi l'exercice 12a",
        expectedOutcome: 'excerpts',
        expectedPages: [2],
      },
      {
        id: 'q-ambig',
        courseId: 'math',
        category: 'identifier_ambiguous',
        question: 'Compare les exercices 12 et 13',
        expectedOutcome: 'clarify',
        expectedPages: [],
      },
      {
        id: 'q-lex',
        courseId: 'phys',
        category: 'french_lexical',
        question: "loi d'Ohm",
        expectedOutcome: 'excerpts',
        expectedPages: [1],
      },
      {
        id: 'q-neg',
        courseId: 'phys',
        category: 'negative_distractor',
        question: 'physique quantique relativiste',
        expectedOutcome: 'no_evidence',
        expectedPages: [],
      },
    ],
  };
}

test('validateCorpus rejects locked holdout, duplicate IDs, and broken page references', () => {
  const valid = makeMiniCorpus();
  assert.doesNotThrow(() => validateCorpus(valid));

  const locked = { ...makeMiniCorpus(), locked_holdout: true };
  assert.throws(() => validateCorpus(locked), /locked_holdout/);

  const badProvenance = { ...makeMiniCorpus(), provenance: 'production_certified' };
  assert.throws(() => validateCorpus(badProvenance), /provenance/);

  const badPage = makeMiniCorpus();
  badPage.queries[0].expectedPages = [99];
  assert.throws(() => validateCorpus(badPage), /page/i);

  const dupQuery = makeMiniCorpus();
  dupQuery.queries.push({ ...dupQuery.queries[0] });
  assert.throws(() => validateCorpus(dupQuery), /duplicate/i);

  const negWithPages = makeMiniCorpus();
  negWithPages.queries[4].expectedPages = [1];
  assert.throws(() => validateCorpus(negWithPages), /expectedPages/);

  const dupExpectedPages = makeMiniCorpus();
  dupExpectedPages.queries[0].expectedPages = [1, 1];
  assert.throws(() => validateCorpus(dupExpectedPages), /duplicate.*expectedPages/i);

  const nonSeqPages = makeMiniCorpus();
  nonSeqPages.courses[0].pages[1].page = 3;
  assert.throws(() => validateCorpus(nonSeqPages), /sequential/i);

  const badNegOutcome = makeMiniCorpus();
  badNegOutcome.queries[4].expectedOutcome = 'excerpts';
  badNegOutcome.queries[4].expectedPages = [1];
  assert.throws(() => validateCorpus(badNegOutcome), /negative_distractor.*no_evidence/i);

  const badAmbigOutcome = makeMiniCorpus();
  badAmbigOutcome.queries[2].expectedOutcome = 'no_evidence';
  assert.throws(() => validateCorpus(badAmbigOutcome), /identifier_ambiguous.*clarify/i);

  const badExactOutcome = makeMiniCorpus();
  badExactOutcome.queries[0].expectedOutcome = 'no_evidence';
  badExactOutcome.queries[0].expectedPages = [];
  assert.throws(() => validateCorpus(badExactOutcome), /identifier_exact.*excerpts/i);
});

test('scoreRetrievalRun computes course-grouped macro metrics and exact fault counters', () => {
  const corpus = makeMiniCorpus();
  const report = scoreRetrievalRun(corpus, [
    // math: q-exact-ok hits page 1 at rank 1 (RR=1, Recall=1, nDCG=1)
    { id: 'q-exact-ok', outcome: 'excerpts', pages: [1] },
    // math: q-exact-bad confuses 12a with page 1 instead of 2 (RR=0, Recall=0, exactIdentifierConfusion!)
    { id: 'q-exact-bad', outcome: 'excerpts', pages: [1] },
    // math: q-ambig properly returns clarify
    { id: 'q-ambig', outcome: 'clarify', pages: [] },
    // phys: q-lex misses completely (no_evidence -> missingEvidence!)
    { id: 'q-lex', outcome: 'no_evidence', pages: [] },
    // phys: q-neg falsely cites page 1 (negativeFalsePositive!)
    { id: 'q-neg', outcome: 'excerpts', pages: [1] },
  ]);

  assert.equal(report.provenance, 'synthetic_dev_only_not_release_certification');
  assert.match(report.corpusSha256, /^[a-f0-9]{64}$/);
  assert.equal(report.corpusSha256, corpusSha256(corpus));

  // Course-level macro average: math answerable recall = 0.5 (1/2), phys answerable recall = 0.0 (0/1) => macro = 0.25
  assert.equal(report.summary.macroRecallAt6, 0.25);
  assert.equal(report.summary.macroMrr, 0.25);
  assert.equal(report.summary.macroNdcgAt6, 0.25);

  // Fault counters
  assert.equal(report.summary.exactIdentifierConfusions, 1);
  assert.equal(report.summary.wrongPageCount, 1);
  assert.equal(report.summary.missingEvidenceCount, 1);
  assert.equal(report.summary.negativeFalsePositiveCount, 1);
  assert.equal(report.summary.negativeRejectionRate, 0);
  assert.equal(report.summary.ambiguousClarifyAccuracy, 1);

  // Failure list captures exact failing query IDs
  const failedIds = report.failures.map(f => f.id).sort();
  assert.deepEqual(failedIds, ['q-exact-bad', 'q-lex', 'q-neg']);
});

test('scoreRetrievalRun computes partial rank MRR and nDCG accurately when relevant page is at rank 2', () => {
  const corpus = makeMiniCorpus();
  const report = scoreRetrievalRun(corpus, [
    { id: 'q-exact-ok', outcome: 'excerpts', pages: [2, 1] }, // rank 2 -> RR=0.5, nDCG=1/log2(3)
    { id: 'q-exact-bad', outcome: 'excerpts', pages: [2] },   // rank 1 -> RR=1.0, nDCG=1.0
    { id: 'q-ambig', outcome: 'clarify', pages: [] },
    { id: 'q-lex', outcome: 'excerpts', pages: [1] },         // rank 1 -> RR=1.0, nDCG=1.0
    { id: 'q-neg', outcome: 'no_evidence', pages: [] },
  ]);

  // math MRR = (0.5 + 1.0)/2 = 0.75; phys MRR = 1.0 -> macro MRR = 0.875
  assert.equal(report.summary.macroMrr, 0.875);
  assert.equal(report.summary.macroRecallAt6, 1);
  assert.equal(report.summary.exactIdentifierConfusions, 1); // wrong top page 2 on exact identifier 12!
  assert.equal(report.summary.negativeFalsePositiveCount, 0);
  assert.equal(report.summary.negativeRejectionRate, 1);
});

test('buildRollbackEvalSql wraps evaluation in BEGIN/ROLLBACK with base64 payload and zero persistent writes', () => {
  const corpus = makeMiniCorpus();
  // Inject SQL metacharacters into a query to verify safe base64 transport
  corpus.queries[0].question = "Explique '; DROP TABLE course_ai.sources; --";
  const sql = buildRollbackEvalSql(corpus);

  assert.match(sql, /^\s*begin;/i);
  assert.match(sql, /rollback;\s*\n\\echo __L2_ROLLED_BACK__\s*$/i);
  assert.doesNotMatch(sql, /\bcommit\b/i);
  assert.doesNotMatch(sql, /DROP TABLE/i);
  assert.match(sql, /set local statement_timeout/i);
  assert.match(sql, /inet_server_addr\(\) IS NOT NULL/i);
  assert.match(sql, /generate_series\(0,\s*greatest\(length\(p->>'text'\)\s*-\s*1,\s*0\),\s*1000\)/i);
  assert.match(sql, /create temp table/i);
  assert.match(sql, /course_ai\.identifier\(/);
  assert.match(sql, /course_ai\.passage_identifiers\(/);
  assert.match(sql, /course_ai\.compute_sheet_labels\(/);
  assert.match(sql, /course_ai\.lexical_text\(/);
  assert.match(sql, /course_ai\.french_query\(/);
});

test('scoreRetrievalRun gives zero recall/MRR/nDCG when an answerable query returns a non-excerpts outcome with pages', () => {
  const corpus = makeMiniCorpus();
  const report = scoreRetrievalRun(corpus, [
    // Even if candidate pages were attached to a clarify/no_evidence outcome, metrics must stay 0
    { id: 'q-exact-ok', outcome: 'clarify', pages: [1] },
    { id: 'q-exact-bad', outcome: 'no_evidence', pages: [1] },
    { id: 'q-ambig', outcome: 'clarify', pages: [] },
    { id: 'q-lex', outcome: 'excerpts', pages: [1] },
    { id: 'q-neg', outcome: 'no_evidence', pages: [] },
  ]);

  // math has 0/2 valid excerpts -> 0; phys has 1/1 -> 1.0 => macro = 0.5
  assert.equal(report.summary.macroRecallAt6, 0.5);
  assert.equal(report.summary.macroMrr, 0.5);
  assert.equal(report.summary.macroNdcgAt6, 0.5);
  assert.equal(report.summary.missingEvidenceCount, 2);
  assert.equal(report.summary.exactIdentifierConfusions, 0);
});

test('scoreRetrievalRun handles multi-page expectedSets, passage-level page dedup, and clarify/negative edge failures', () => {
  const corpus = makeMiniCorpus();
  corpus.queries.push({
    id: 'q-multi',
    courseId: 'math',
    category: 'french_lexical',
    question: 'dérivée et limite',
    expectedOutcome: 'excerpts',
    expectedPages: [1, 2],
  });

  const report = scoreRetrievalRun(corpus, [
    // Duplicate hits on same page [1, 1] collapse to [1]
    { id: 'q-exact-ok', outcome: 'excerpts', pages: [1, 1] },
    // Duplicate non-relevant page before relevant page [1, 1, 2] collapses to [1, 2] (rank 2 -> RR=0.5)
    { id: 'q-exact-bad', outcome: 'excerpts', pages: [1, 1, 2] },
    // Multi-page query returns only [2] (1 of 2 expected pages -> recall=0.5, RR=1.0, nDCG=1/(1+1/log2(3)))
    { id: 'q-multi', outcome: 'excerpts', pages: [2, 2] },
    // Ambiguous query fails to clarify (returns no_evidence)
    { id: 'q-ambig', outcome: 'no_evidence', pages: [] },
    // phys lexical hits rank 1
    { id: 'q-lex', outcome: 'excerpts', pages: [1] },
    // Negative query wrongly returns clarify instead of no_evidence
    { id: 'q-neg', outcome: 'clarify', pages: [] },
  ]);

  const expectedMultiNdcg = 1 / (1 + 1 / Math.log2(3));
  const expectedExactBadNdcg = (1 / Math.log2(3)) / 1;
  const expectedMathNdcg = (1 + expectedExactBadNdcg + expectedMultiNdcg) / 3;
  const expectedMacroNdcg = Math.round(((expectedMathNdcg + 1) / 2) * 10000) / 10000;

  // math recall = (1 + 1 + 0.5)/3 = 0.8333...; phys = 1 => macro = 0.9167
  assert.equal(report.summary.macroRecallAt6, 0.9167);
  // math MRR = (1 + 0.5 + 1)/3 = 0.8333...; phys = 1 => macro = 0.9167
  assert.equal(report.summary.macroMrr, 0.9167);
  assert.equal(report.summary.macroNdcgAt6, expectedMacroNdcg);
  assert.equal(report.summary.missingEvidenceCount, 1); // q-multi incomplete_pages
  assert.equal(report.summary.exactIdentifierConfusions, 1); // q-exact-bad returned page 1 ahead of 2
  assert.equal(report.summary.ambiguousClarifyAccuracy, 0);
  assert.equal(report.summary.negativeFalsePositiveCount, 1);

  const multiFail = report.failures.find(f => f.id === 'q-multi');
  assert.ok(multiFail && multiFail.reasons.some(r => r.startsWith('incomplete_pages')));
  const ambigFail = report.failures.find(f => f.id === 'q-ambig');
  assert.ok(ambigFail && ambigFail.reasons.some(r => r.startsWith('ambiguous_not_clarified')));
});

test('scoreRetrievalRun rejects missing or duplicate rawResults entries', () => {
  const corpus = makeMiniCorpus();
  assert.throws(
    () => scoreRetrievalRun(corpus, [{ id: 'q-exact-ok', outcome: 'excerpts', pages: [1] }]),
    /missing result/i,
  );
  assert.throws(
    () =>
      scoreRetrievalRun(corpus, [
        { id: 'q-exact-ok', outcome: 'excerpts', pages: [1] },
        { id: 'q-exact-ok', outcome: 'excerpts', pages: [1] },
      ]),
    /duplicate result id/i,
  );
});

test('frozen synthetic dev corpus file satisfies schema and covers all L2 categories', () => {
  const corpus = JSON.parse(readFileSync('scripts/ai-l2-dev-corpus.json', 'utf8'));
  validateCorpus(corpus);
  assert.ok(corpus.courses.length >= 5, 'expected at least 5 independent synthetic courses');
  const totalPages = corpus.courses.reduce((n, c) => n + c.pages.length, 0);
  assert.ok(totalPages >= 15, 'expected at least 15 synthetic pages');
  assert.ok(corpus.queries.length >= 30, 'expected at least 30 dev queries');
  const cats = new Set(corpus.queries.map(q => q.category));
  for (const required of [
    'identifier_exact',
    'identifier_ambiguous',
    'french_lexical',
    'natural_phrasing',
    'formula_unit',
    'negative_distractor',
  ]) {
    assert.ok(cats.has(required), 'missing required L2 category: ' + required);
  }
});

test('buildStudioEvalDigest emits deterministic digests for passing and failing reports and fails closed on invalid inputs', () => {
  const corpus = makeMiniCorpus();
  const passingReport = scoreRetrievalRun(corpus, [
    { id: 'q-exact-ok', outcome: 'excerpts', pages: [1] },
    { id: 'q-exact-bad', outcome: 'excerpts', pages: [2] },
    { id: 'q-ambig', outcome: 'clarify', pages: [] },
    { id: 'q-lex', outcome: 'excerpts', pages: [1] },
    { id: 'q-neg', outcome: 'no_evidence', pages: [] },
  ]);
  const digestA = buildStudioEvalDigest(passingReport, 'mini-dev-5');
  const digestB = buildStudioEvalDigest(passingReport, 'mini-dev-5');
  assert.deepEqual(digestA, digestB);
  assert.equal(digestA.schemaVersion, 'getstudy-studio-eval-digest-v1');
  assert.equal(digestA.provenance, 'synthetic_dev_only_not_release_certification');
  assert.equal(digestA.split, 'dev_synthetic');
  assert.equal(digestA.lockedHoldout, false);
  assert.equal(digestA.scorerVersion, 'strict-pages-v2');
  assert.equal(digestA.passed, true);
  assert.match(digestA.reportDigest, /^[0-9a-f]{64}$/);
  assert.deepEqual(digestA.metrics, {
    totalCases: 5,
    passedCases: 5,
    wrongTopPages: 0,
    extraPages: 0,
    falseRefusals: 0,
    negativeTotal: 1,
    negativeRejected: 1,
  });

  const failingReport = scoreRetrievalRun(corpus, [
    { id: 'q-exact-ok', outcome: 'excerpts', pages: [1] },
    { id: 'q-exact-bad', outcome: 'excerpts', pages: [1] },
    { id: 'q-ambig', outcome: 'clarify', pages: [] },
    { id: 'q-lex', outcome: 'no_evidence', pages: [] },
    { id: 'q-neg', outcome: 'excerpts', pages: [1] },
  ]);
  const failDigest = buildStudioEvalDigest(failingReport, 'mini-dev-5');
  assert.equal(failDigest.passed, false);
  assert.equal(failDigest.metrics.passedCases, 2);
  assert.equal(failDigest.metrics.wrongTopPages, 1);
  assert.equal(failDigest.metrics.falseRefusals, 1);
  assert.equal(failDigest.metrics.negativeTotal, 1);
  assert.equal(failDigest.metrics.negativeRejected, 0);

  // Fail closed on legacy/partial/malformed reports and invalid corpusId
  const missingCounter = structuredClone(passingReport);
  delete missingCounter.summary.wrongTopPageCount;
  assert.throws(() => buildStudioEvalDigest(missingCounter), /summary\.wrongTopPageCount/i);

  const badSchema = { ...passingReport, schemaVersion: 'legacy-v0' };
  assert.throws(() => buildStudioEvalDigest(badSchema), /schemaVersion/i);

  const badScorer = { ...passingReport, scoringVersion: 'strict-pages-v1' };
  assert.throws(() => buildStudioEvalDigest(badScorer), /scoringVersion/i);

  const badProvenance = { ...passingReport, provenance: 'production' };
  assert.throws(() => buildStudioEvalDigest(badProvenance), /provenance/i);

  const badHoldout = { ...passingReport, locked_holdout: 'false' };
  assert.throws(() => buildStudioEvalDigest(badHoldout), /locked_holdout/i);

  const badHash = { ...passingReport, corpusSha256: 'not-a-sha256' };
  assert.throws(() => buildStudioEvalDigest(badHash), /corpusSha256/i);

  const badNeg = structuredClone(passingReport);
  badNeg.summary.negativeFalsePositiveCount = badNeg.summary.negativeTotal + 1;
  assert.throws(() => buildStudioEvalDigest(badNeg), /negativeFalsePositiveCount/i);

  const badFailures = structuredClone(passingReport);
  badFailures.failures = Array.from({ length: passingReport.summary.totalQueries + 1 }, (_, i) => ({ id: `f-${i}` }));
  assert.throws(() => buildStudioEvalDigest(badFailures), /failures length/i);

  assert.throws(() => buildStudioEvalDigest(passingReport, '../bad'), /corpusId/i);
});

test('F1 runHybridEvalFromFeatures reports tested hybrid vs untested missing encoder with verified model and corpus digests', () => {
  const corpus = makeMiniCorpus();
  const lexicalById = new Map([
    ['q-exact-ok', { id: 'q-exact-ok', outcome: 'excerpts', pages: [1] }],
    ['q-exact-bad', { id: 'q-exact-bad', outcome: 'excerpts', pages: [2] }],
    ['q-ambig', { id: 'q-ambig', outcome: 'clarify', pages: [] }],
    ['q-lex', { id: 'q-lex', outcome: 'no_evidence', pages: [] }],
    ['q-neg', { id: 'q-neg', outcome: 'no_evidence', pages: [] }],
  ]);
  const features = [
    { id: 'q-exact-ok', courseId: 'math', isIdentifier: true, candidates: [] },
    { id: 'q-exact-bad', courseId: 'math', isIdentifier: true, candidates: [] },
    { id: 'q-ambig', courseId: 'math', isIdentifier: true, candidates: [] },
    {
      id: 'q-lex',
      courseId: 'phys',
      isIdentifier: false,
      candidates: [{ page: 1, lo: 0, text: 'La loi d Ohm relie U, R et I.', lexicalScore: 0 }],
    },
    {
      id: 'q-neg',
      courseId: 'phys',
      isIdentifier: false,
      candidates: [{ page: 1, lo: 0, text: 'La loi d Ohm relie U, R et I.', lexicalScore: 0 }],
    },
  ];

  // Missing encoder MUST appear as untested with report=null (never silently pass hybrid)
  const untested = runHybridEvalFromFeatures(corpus, lexicalById, features, {
    available: false,
    reason: 'encoder_unavailable',
    model: 'intfloat/multilingual-e5-small',
    revision: '614241f622f53c4eeff9890bdc4f31cfecc418b3',
    latencyMs: 0,
  });
  assert.equal(untested.status, 'untested');
  assert.equal(untested.encoderAvailable, false);
  assert.equal(untested.report, null);
  assert.equal(untested.corpusSha256, corpusSha256(corpus));

  // Synthetic unit vectors matching phys page 1 for q-lex (cos=0.95) and orthogonal for q-neg (cos=0)
  const vMatch = [1, ...Array(383).fill(0)];
  const vNeg = [0, 1, ...Array(382).fill(0)];
  const tested = runHybridEvalFromFeatures(corpus, lexicalById, features, {
    available: true,
    model: 'intfloat/multilingual-e5-small',
    revision: '614241f622f53c4eeff9890bdc4f31cfecc418b3',
    passages: [vNeg, vNeg, vMatch],
    queries: [vNeg, vNeg, vNeg, vMatch, vNeg],
    latencyMs: 12.5,
  });
  assert.equal(tested.status, 'tested');
  assert.equal(tested.encoderAvailable, true);
  assert.equal(tested.model, 'intfloat/multilingual-e5-small');
  assert.equal(tested.revision, '614241f622f53c4eeff9890bdc4f31cfecc418b3');
  assert.equal(tested.corpusSha256, corpusSha256(corpus));
  assert.ok(tested.latencyMs >= 12.5);
  assert.equal(tested.report.summary.answerablePassed, 3);
  assert.equal(tested.report.summary.negativeFalsePositiveCount, 0);

  // Hybrid feature extraction SQL is strictly rolled back and local-only
  const featSql = buildRollbackLexicalFeaturesSql(corpus);
  assert.match(featSql, /^BEGIN;/i);
  assert.match(featSql, /ROLLBACK;\s*\n\\echo __L2_ROLLED_BACK__\s*$/i);
  assert.doesNotMatch(featSql, /\bCOMMIT\b/i);

  // Codepoint chunking preserves astral math symbols intact and mismatched embedding counts fail closed
  const astral = '𝑥'.repeat(1002); // 1002 codepoints, 2004 UTF-16 code units
  const chunks = chunkTextByCodepoints(astral, 1000);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].lo, 0);
  assert.equal(Array.from(chunks[0].text).length, 1000);
  assert.equal(chunks[1].lo, 1000);
  assert.equal(Array.from(chunks[1].text).length, 2);

  const mismatched = runHybridEvalFromFeatures(corpus, lexicalById, features, {
    available: true,
    model: 'intfloat/multilingual-e5-small',
    revision: '614241f622f53c4eeff9890bdc4f31cfecc418b3',
    passages: [vNeg], // too short!
    queries: [vNeg],
    latencyMs: 1,
  });
  assert.equal(mismatched.status, 'untested');
  assert.equal(mismatched.reason, 'embedding_count_mismatch');
  assert.equal(mismatched.report, null);
});
