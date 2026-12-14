import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import {
  DEFAULT_LIVE_HYBRID_POLICY,
  rankAndFilterHybridPassages,
} from '../src/lib/ai/hybrid-retrieval.ts';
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
