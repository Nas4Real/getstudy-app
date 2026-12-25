import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import {
  DEFAULT_LIVE_HYBRID_POLICY,
  assertEmbeddingSpaceCompatible,
  fuseScopeFilteredHandwrittenPages,
  rankAndFilterHybridPassages,
  resolveRetrievedEvidenceTargets,
} from '../src/lib/ai/hybrid-retrieval.ts';
import {
  inspectLocalPgvectorVersion,
  runSyntheticFilteredRecallBenchmark,
} from './benchmark-pgvector-filtered.mjs';
import {
  getLocalAssistantEmbedding,
  parseLocalEmbeddingConfig,
} from '../src/lib/ai/local-embeddings.ts';
import { E5_SMALL_SPACE } from '../src/lib/ai/retrieval.ts';
import { retrieveAssistantEvidence } from '../src/lib/workspace/assistant.ts';

function row(overrides = {}) {
  return {
    document_id: '11111111-1111-4111-8111-111111111111',
    title: 'Physique',
    page_number: 1,
    passage_number: 1,
    passage: 'La vaporisation transforme le liquide en gaz.',
    mime_type: 'application/pdf',
    extraction_method: 'embedded_text',
    lexical_score: 0,
    dense_score: null,
    lexical_rank: null,
    dense_rank: null,
    ...overrides,
  };
}

function unitVector(axis = 0) {
  const vec = Array(384).fill(0);
  vec[axis] = 1;
  return vec;
}

test('rankAndFilterHybridPassages admits high-confidence zero-overlap semantic paraphrases and rejects near-miss negatives', () => {
  // Empirical E5-small paraphrase: "Comment obtient-on de la vapeur ?" vs "La vaporisation transforme le liquide en gaz." (cos=0.8384)
  const paraphrase = row({ dense_score: 0.8384, dense_rank: 1 });
  const admitted = rankAndFilterHybridPassages('Comment obtient-on de la vapeur ?', [paraphrase]);
  assert.equal(admitted.retrievalMode, 'hybrid');
  assert.equal(admitted.abstainedDenseCount, 0);
  assert.equal(admitted.passages.length, 1);

  // Empirical E5-small near-miss negative: cos=0.8015 < 0.82 -> abstains cleanly
  const nearMiss = row({
    passage: 'Exercice 2. Le joule est une unité d’énergie.',
    dense_score: 0.8015,
    dense_rank: 1,
  });
  const rejectedNearMiss = rankAndFilterHybridPassages(
    'Quelle est la formule de la puissance mécanique ?',
    [nearMiss],
  );
  assert.equal(rejectedNearMiss.retrievalMode, 'hybrid');
  assert.equal(rejectedNearMiss.passages.length, 0);
  assert.equal(rejectedNearMiss.abstainedDenseCount, 1);

  // Empirical E5-small out-of-domain negative: Saturne cos=0.7759 -> abstains cleanly
  const outOfDomain = row({ dense_score: 0.7759, dense_rank: 1 });
  const rejectedOod = rankAndFilterHybridPassages('Quel rayon pour Saturne ?', [outOfDomain]);
  assert.equal(rejectedOod.passages.length, 0);
  assert.equal(rejectedOod.abstainedDenseCount, 1);
});

test('rankAndFilterHybridPassages admits 0.82-0.834 dense hits only when soft French stem support is present', () => {
  const withStemSupport = row({
    passage: 'Les équations différentielles linéaires admettent une solution homogène.',
    dense_score: 0.825,
    dense_rank: 1,
  });
  const pass = rankAndFilterHybridPassages(
    'Comment résoudre une équation différentielle ?',
    [withStemSupport],
  );
  assert.equal(pass.passages.length, 1);
  assert.equal(pass.retrievalMode, 'hybrid');

  const withoutStemSupport = row({
    passage: 'Les intégrales de Lebesgue généralisent la mesure de Riemann.',
    dense_score: 0.825,
    dense_rank: 1,
  });
  const fail = rankAndFilterHybridPassages(
    'Comment résoudre une équation différentielle ?',
    [withoutStemSupport],
  );
  assert.equal(fail.passages.length, 0);
  assert.equal(fail.abstainedDenseCount, 1);
});

test('rankAndFilterHybridPassages boosts dual lexical+dense agreement via RRF and bypasses dense for exercise queries', () => {
  const lexicalOnly = row({
    page_number: 1,
    passage: 'Introduction générale sur les séries.',
    lexical_score: 0.25,
    lexical_rank: 1,
    dense_score: null,
    dense_rank: null,
  });
  const dualAgreement = row({
    page_number: 2,
    passage: 'Identité de Parseval pour les séries de Fourier.',
    lexical_score: 0.2,
    lexical_rank: 2,
    dense_score: 0.89,
    dense_rank: 1,
  });

  const fused = rankAndFilterHybridPassages('Identité de Parseval séries de Fourier', [
    lexicalOnly,
    dualAgreement,
  ]);
  assert.equal(fused.retrievalMode, 'hybrid');
  assert.equal(fused.passages[0].page_number, 2);

  // Exercise query must ignore semantic-only rows even with dense_score=0.99.
  const semanticNoise = row({ page_number: 5, lexical_score: 0, dense_score: 0.99, dense_rank: 1 });
  const exactExercise = row({
    page_number: 3,
    passage: 'Exercice 12. Calculer une vitesse.',
    lexical_score: 0.1,
    lexical_rank: 1,
    dense_score: null,
    dense_rank: null,
  });
  const exResult = rankAndFilterHybridPassages(
    'Où est l’exercice 12 ?',
    [semanticNoise, exactExercise],
    { isExerciseQuery: true },
  );
  assert.equal(exResult.retrievalMode, 'lexical');
  assert.deepEqual(exResult.passages.map((p) => p.page_number), [3]);
});

test('rankAndFilterHybridPassages blocks sub-threshold dense scores from boosting weak lexical matches', () => {
  const strongLexical = row({
    page_number: 1,
    passage: 'Identité de Parseval pour les séries de Fourier.',
    lexical_score: 0.45,
    lexical_rank: 1,
    dense_score: null,
    dense_rank: null,
  });
  const weakLexicalWithNoiseDense = row({
    page_number: 2,
    passage: 'Remarque sur les séries.',
    lexical_score: 0.05,
    lexical_rank: 2,
    dense_score: 0.77, // Below minDenseScore (0.82) — must NOT enter dense RRF branch
    dense_rank: 1,
  });

  const ranked = rankAndFilterHybridPassages(
    'Identité de Parseval séries de Fourier',
    [strongLexical, weakLexicalWithNoiseDense],
  );
  assert.equal(ranked.retrievalMode, 'hybrid');
  assert.equal(ranked.passages[0].page_number, 1);
});

test('rankAndFilterHybridPassages isolates page-1 IDF buckets across multiple documents in a chapter', () => {
  // 4 distinct documents in the same chapter, all on page 1:
  // Only doc-1 has the rare stem "parseval"; all 4 share the common stem "seri".
  // Without synthetic (document_id, page_number) IDF keys, page 1 collapses to pageCount=1
  // giving doc-2..doc-4 idfCoverage=0.50 and falsely admitting borderline dense=0.825 rows.
  const rows = [
    row({
      document_id: 'doc-1',
      page_number: 1,
      passage: 'Théorème de Parseval pour les séries.',
      lexical_score: 0,
      dense_score: 0.825,
      dense_rank: 1,
    }),
    row({
      document_id: 'doc-2',
      page_number: 1,
      passage: 'Introduction aux séries numériques.',
      lexical_score: 0,
      dense_score: 0.825,
      dense_rank: 2,
    }),
    row({
      document_id: 'doc-3',
      page_number: 1,
      passage: 'Convergence des séries entières.',
      lexical_score: 0,
      dense_score: 0.825,
      dense_rank: 3,
    }),
    row({
      document_id: 'doc-4',
      page_number: 1,
      passage: 'Critère de Cauchy pour les séries.',
      lexical_score: 0,
      dense_score: 0.825,
      dense_rank: 4,
    }),
  ];

  const ranked = rankAndFilterHybridPassages('Parseval séries', rows);
  assert.equal(ranked.retrievalMode, 'hybrid');
  assert.deepEqual(ranked.passages.map((p) => p.document_id), ['doc-1']);
  assert.equal(ranked.abstainedDenseCount, 3);
});

test('parseLocalEmbeddingConfig enforces strict loopback-only HTTP and valid token', () => {
  const validToken = 'a'.repeat(24);
  assert.equal(parseLocalEmbeddingConfig({}), null);
  assert.equal(
    parseLocalEmbeddingConfig({
      GETSTUDY_LOCAL_EMBEDDINGS_URL: 'https://external.example.com',
      GETSTUDY_LOCAL_EMBEDDINGS_TOKEN: validToken,
    }),
    null,
  );
  assert.equal(
    parseLocalEmbeddingConfig({
      GETSTUDY_LOCAL_EMBEDDINGS_URL: 'http://10.0.0.5:8090',
      GETSTUDY_LOCAL_EMBEDDINGS_TOKEN: validToken,
    }),
    null,
  );
  assert.equal(
    parseLocalEmbeddingConfig({
      GETSTUDY_LOCAL_EMBEDDINGS_URL: 'http://user:pass@127.0.0.1:8090',
      GETSTUDY_LOCAL_EMBEDDINGS_TOKEN: validToken,
    }),
    null,
  );
  assert.equal(
    parseLocalEmbeddingConfig({
      GETSTUDY_LOCAL_EMBEDDINGS_URL: 'http://127.0.0.1:8090',
      GETSTUDY_LOCAL_EMBEDDINGS_TOKEN: 'too-short',
    }),
    null,
  );
  const ok = parseLocalEmbeddingConfig({
    GETSTUDY_LOCAL_EMBEDDINGS_URL: 'http://127.0.0.1:8090',
    GETSTUDY_LOCAL_EMBEDDINGS_TOKEN: validToken,
  });
  assert.ok(ok);
  assert.equal(ok.endpoint.href, 'http://127.0.0.1:8090/embed');
});

test('getLocalAssistantEmbedding validates pinned E5 space against loopback server and falls back safely on error', async (t) => {
  const token = 'local-test-token-1234567890';
  let mode = 'ok';
  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    res.writeHead(mode === 'busy' ? 503 : 200, { 'Content-Type': 'application/json' });
    if (mode === 'busy') {
      res.end(JSON.stringify({ error: 'busy' }));
    } else if (mode === 'wrong_revision') {
      res.end(JSON.stringify({ model: E5_SMALL_SPACE.model, revision: 'wrong', embedding: unitVector(0) }));
    } else if (mode === 'non_unit') {
      res.end(JSON.stringify({ model: E5_SMALL_SPACE.model, revision: E5_SMALL_SPACE.revision, embedding: Array(384).fill(0) }));
    } else if (mode === 'expanded_ok') {
      res.end(
        JSON.stringify({
          model: E5_SMALL_SPACE.model,
          revision: E5_SMALL_SPACE.revision,
          space: 'multilingual-e5-small:v1:384',
          embedding: unitVector(0),
          truncated: true,
        }),
      );
    } else if (mode === 'wrong_space') {
      res.end(
        JSON.stringify({
          model: E5_SMALL_SPACE.model,
          revision: E5_SMALL_SPACE.revision,
          space: 'arbitrary-foreign-space:v2:768',
          embedding: unitVector(0),
          truncated: false,
        }),
      );
    } else if (mode === 'invalid_truncated') {
      res.end(
        JSON.stringify({
          model: E5_SMALL_SPACE.model,
          revision: E5_SMALL_SPACE.revision,
          space: 'multilingual-e5-small:v1:384',
          embedding: unitVector(0),
          truncated: 'yes',
        }),
      );
    } else {
      res.end(JSON.stringify({ model: E5_SMALL_SPACE.model, revision: E5_SMALL_SPACE.revision, embedding: unitVector(0) }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const env = {
    GETSTUDY_LOCAL_EMBEDDINGS_URL: `http://127.0.0.1:${port}`,
    GETSTUDY_LOCAL_EMBEDDINGS_TOKEN: token,
  };

  const vecJson = await getLocalAssistantEmbedding('Comment obtient-on de la vapeur ?', AbortSignal.timeout(2000), { env });
  assert.ok(vecJson);
  assert.equal(JSON.parse(vecJson).length, 384);

  mode = 'expanded_ok';
  const expandedJson = await getLocalAssistantEmbedding('vapeur', AbortSignal.timeout(2000), { env });
  assert.ok(expandedJson);
  assert.equal(JSON.parse(expandedJson).length, 384);

  mode = 'wrong_space';
  assert.equal(await getLocalAssistantEmbedding('vapeur', AbortSignal.timeout(2000), { env }), undefined);

  mode = 'invalid_truncated';
  assert.equal(await getLocalAssistantEmbedding('vapeur', AbortSignal.timeout(2000), { env }), undefined);

  mode = 'wrong_revision';
  assert.equal(await getLocalAssistantEmbedding('vapeur', AbortSignal.timeout(2000), { env }), undefined);

  mode = 'non_unit';
  assert.equal(await getLocalAssistantEmbedding('vapeur', AbortSignal.timeout(2000), { env }), undefined);

  mode = 'busy';
  assert.equal(await getLocalAssistantEmbedding('vapeur', AbortSignal.timeout(2000), { env }), undefined);
});

test('retrieveAssistantEvidence uses hybrid scoring, abstains on weak dense neighbors, and falls back to lexical', async () => {
  function mockClient(handlers) {
    return {
      from() {
        return {
          select() {
            return {
              eq() {
                return {
                  maybeSingle() {
                    return {
                      async throwOnError() {
                        return { data: { id: '11111111-1111-4111-8111-111111111111' }, error: null };
                      },
                    };
                  },
                };
              },
            };
          },
        };
      },
      rpc(name, args) {
        return {
          async throwOnError() {
            const fn = handlers[name];
            if (!fn) throw new Error(`Unexpected RPC: ${name}`);
            return { data: fn(args) };
          },
        };
      },
    };
  }

  const fakeEmbed = async () => JSON.stringify(unitVector(0));

  // 1. Paraphrase admitted in hybrid mode.
  const hybridRes = await retrieveAssistantEvidence(
    mockClient({
      search_assistant_passages_scored: (args) => {
        assert.ok(args.p_embedding);
        return [row({ dense_score: DEFAULT_LIVE_HYBRID_POLICY.highConfidenceDenseScore + 0.01, dense_rank: 1 })];
      },
    }),
    { question: 'Comment obtient-on de la vapeur ?', documentId: '11111111-1111-4111-8111-111111111111' },
    fakeEmbed,
  );
  assert.equal(hybridRes.status, 'evidence');
  assert.equal(hybridRes.retrievalMode, 'hybrid');

  // 2. Weak dense neighbor rejected -> abstains as no_evidence when document is ready.
  const abstainedRes = await retrieveAssistantEvidence(
    mockClient({
      search_assistant_passages_scored: () => [row({ dense_score: 0.77, dense_rank: 1 })],
      search_assistant_passages_corrective: () => [],
      get_assistant_index_status: () => 'ready',
    }),
    { question: 'Quel rayon pour Saturne ?', documentId: '11111111-1111-4111-8111-111111111111' },
    fakeEmbed,
  );
  assert.deepEqual(abstainedRes, { status: 'no_evidence' });

  // 3. When embed returns undefined, lexical retrieval still succeeds cleanly.
  const lexicalRes = await retrieveAssistantEvidence(
    mockClient({
      search_assistant_passages_scored: (args) => {
        assert.equal(args.p_embedding, undefined);
        return [row({ lexical_score: 0.3, lexical_rank: 1, dense_score: null, dense_rank: null })];
      },
    }),
    { question: 'vaporisation', documentId: '11111111-1111-4111-8111-111111111111' },
    async () => undefined,
  );
  assert.equal(lexicalRes.status, 'evidence');
  assert.equal(lexicalRes.retrievalMode, 'lexical');
});

test('T3.5: scope-first filtering, exact lookup 0-embedding flag, Vision Page-Index non-authoritative boundary, and space compatibility', () => {
  const allowed = new Set(['doc-allowed']);
  const rows = [
    row({
      document_id: 'doc-forbidden',
      title: 'Out of scope',
      page_number: 1,
      passage_number: 1,
      passage: 'Exercice 3 exact match out of scope',
      lexical_score: 0.99,
      lexical_rank: 1,
    }),
    row({
      document_id: 'doc-allowed',
      title: 'Filtres Passifs',
      page_number: 10,
      passage_number: 1,
      passage: 'f_c = 150 Hz, u_e(t) = 10 cos(2*pi*900t + pi/3), U_sm = 0.82 V',
      extraction_method: 'vision_page_index',
      index_only_non_authoritative: true,
      lexical_score: 0.65,
      lexical_rank: 2,
    }),
  ];

  // 1. Scope-first excludes doc-forbidden BEFORE ranking; exact exercise query requires 0 embedding calls
  const scoped = rankAndFilterHybridPassages('Exercice 3 f_c 150 Hz', rows, {
    isExerciseQuery: true,
    allowedDocumentIds: allowed,
  });
  assert.equal(scoped.passages.length, 1);
  assert.equal(scoped.passages[0].document_id, 'doc-allowed');
  assert.equal(scoped.embeddingCallsRequired, false);

  // 2. Vision Page-Index passage resolves strictly to original_page_image (NEVER leaks synthetic text as authoritative truth!)
  const targets = resolveRetrievedEvidenceTargets(scoped.passages);
  assert.equal(targets.length, 1);
  assert.equal(targets[0].kind, 'original_page_image');
  assert.equal(targets[0].requiresUprightVision, true);
  assert.equal(targets[0].locatedVia, 'vision_page_index');
  assert.equal(targets[0].authoritativeText, undefined);

  // 3. Separate visual embedding space (nemotron 2048d) vs text space (e5-small 384d) incompatibility is hard-rejected
  assert.equal(assertEmbeddingSpaceCompatible('e5-small-v1', 'e5-small-v1').ok, true);
  assert.equal(assertEmbeddingSpaceCompatible('nemotron-3.5-embed-1b-v1', 'nemotron-3.5-embed-1b-v1').ok, true);
  assert.equal(assertEmbeddingSpaceCompatible('e5-small-v1', 'nemotron-3.5-embed-1b-v1').ok, false);
  assert.equal(assertEmbeddingSpaceCompatible('unknown-v99', 'e5-small-v1').ok, false);

  // 4. Phase 0B-2 scope-first independent-channel RRF preserves independent multi-channel evidence (C07/C11 non-grouped)
  const fused = fuseScopeFilteredHandwrittenPages(
    [
      { documentId: 'doc-out', pageNumber: 1, visionIndexRank: 1, visualEmbeddingRank: 1, embeddingSpaceId: 'nemotron-3.5-embed-1b-v1' },
      { documentId: 'doc-allowed', pageNumber: 10, visionIndexRank: 1, visualEmbeddingRank: 1, embeddingSpaceId: 'nemotron-3.5-embed-1b-v1' },
      { documentId: 'doc-allowed', pageNumber: 4, visionIndexRank: 2, visualEmbeddingRank: null, embeddingSpaceId: 'nemotron-3.5-embed-1b-v1' },
      { documentId: 'doc-allowed', pageNumber: 8, visionIndexRank: null, visualEmbeddingRank: 1, embeddingSpaceId: 'e5-small-v1' }, // wrong space -> ignored!
    ],
    { allowedDocumentIds: allowed },
  );
  assert.equal(fused.length, 2);
  assert.equal(fused[0].documentId, 'doc-allowed');
  assert.equal(fused[0].pageNumber, 10);
  assert.ok(fused[0].rrfScore > fused[1].rrfScore);

  // 5. Read-only pgvector benchmark explicitly reports RLS-filtered ANN does not guarantee complete recall
  const bench = runSyntheticFilteredRecallBenchmark({ corpusSize: 400, selectivity: 0.05, annProbePool: 20, topK: 5 });
  assert.equal(bench.rlsFilteredAnnGuaranteesCompleteRecall, false);
  assert.ok(bench.recallAtK < 1, 'Low-selectivity post-filtered ANN must demonstrate recall degradation');
  assert.equal(typeof inspectLocalPgvectorVersion, 'function');

  // 6. S3-F6: Prototype keys cannot bypass assertEmbeddingSpaceCompatible, and untagged dense rows cannot bypass expectedEmbeddingSpaceId
  assert.equal(assertEmbeddingSpaceCompatible('toString', 'toString').ok, false);
  assert.equal(assertEmbeddingSpaceCompatible('constructor', 'constructor').ok, false);
  const untaggedDense = rankAndFilterHybridPassages(
    'Comment obtient-on de la vapeur ?',
    [
      row({
        document_id: 'doc-allowed',
        page_number: 2,
        passage_number: 1,
        passage: 'Vaporisation thermique',
        lexical_score: 0,
        lexical_rank: null,
        dense_score: 0.95,
        dense_rank: 1,
        embedding_space_id: undefined,
      }),
    ],
    { expectedEmbeddingSpaceId: 'e5-small-v1' },
  );
  assert.equal(untaggedDense.passages.length, 0, 'Untagged dense row must not bypass expectedEmbeddingSpaceId');
});

test('F2 rankAndFilterHybridPassages prunes trailing dense-only sibling noise and preserves exact lexical dominance', () => {
  // 1. Dense-only mode: strong top match (0.878) prunes trailing sibling (0.836, drop 0.042 > 0.025)
  //    while keeping a genuinely close co-relevant page (0.865, drop 0.013 <= 0.025).
  const denseOnlyRows = [
    row({ page_number: 3, passage: 'Toute famille libre se complète en une base.', lexical_score: 0, dense_score: 0.8783, dense_rank: 1 }),
    row({ page_number: 2, passage: 'Base canonique et famille génératrice libre.', lexical_score: 0, dense_score: 0.865, dense_rank: 2 }),
    row({ page_number: 1, passage: 'Espace vectoriel sur un corps K.', lexical_score: 0, dense_score: 0.8361, dense_rank: 3 }),
  ];
  const pruned = rankAndFilterHybridPassages(
    'Étendre des vecteurs linéairement indépendants pour générer tout l espace',
    denseOnlyRows,
  );
  assert.equal(pruned.retrievalMode, 'hybrid');
  assert.deepEqual(pruned.passages.map((p) => p.page_number), [3, 2]);
  assert.equal(pruned.abstainedDenseCount, 1);

  // 2. Dense-confirmed lexical dominance: when SQL lexical search matched Page 1 WITH high-confidence
  //    dense agreement (0.88), do not append weaker dense-only sibling Page 2 (0.865) as noise.
  const mixedRows = [
    row({ page_number: 1, passage: 'Calculer la dérivée du produit (u*v)\' = u\'*v + u*v\'.', lexical_score: 0.32, lexical_rank: 1, dense_score: 0.88, dense_rank: 1 }),
    row({ page_number: 2, passage: 'La dérivée mesure le taux de variation instantané.', lexical_score: 0, lexical_rank: null, dense_score: 0.865, dense_rank: 2 }),
  ];
  const lexicalDominant = rankAndFilterHybridPassages(
    'Quelle est la formule de la dérivée du produit ?',
    mixedRows,
  );
  assert.equal(lexicalDominant.retrievalMode, 'hybrid');
  assert.deepEqual(lexicalDominant.passages.map((p) => p.page_number), [1]);
  assert.equal(lexicalDominant.abstainedDenseCount, 1);

  // 3. Disjunctive OR lexical noise (live assistant.ts path): a weak incidental lexical match on Doc A
  //    (dense=0.72 < 0.835) MUST NOT suppress a high-confidence semantic paraphrase on Doc B (dense=0.89).
  const liveOrRows = [
    row({ document_id: 'doc-a', page_number: 1, passage: 'Explique la règle du chapitre 1.', lexical_score: 0.01, lexical_rank: 1, dense_score: 0.72, dense_rank: 2 }),
    row({ document_id: 'doc-b', page_number: 4, passage: 'La vaporisation transforme le liquide en gaz.', lexical_score: 0, lexical_rank: null, dense_score: 0.89, dense_rank: 1 }),
  ];
  const liveOrResult = rankAndFilterHybridPassages('Explique comment on obtient de la vapeur ?', liveOrRows);
  assert.equal(liveOrResult.retrievalMode, 'hybrid');
  assert.equal(liveOrResult.passages.some((p) => p.document_id === 'doc-b' && p.page_number === 4), true);
  assert.equal(liveOrResult.abstainedDenseCount, 0);
});
