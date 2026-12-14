import test from 'node:test';
import assert from 'node:assert/strict';
import {
  attachPassageContinuations,
  buildCorrectiveFoldedTerms,
  filterCorrectivePassages,
  looksIncompletePassage,
  selectExpansionAnchors,
} from '../src/lib/ai/corrective-retrieval.ts';
import { retrieveAssistantEvidence } from '../src/lib/workspace/assistant.ts';

function scoredRow(overrides = {}) {
  return {
    document_id: '11111111-1111-4111-8111-111111111111',
    title: 'Cours EDL',
    page_number: 1,
    passage_number: 1,
    passage: 'Théorème 1 : Résolution d’une équation différentielle linéaire :',
    mime_type: 'application/pdf',
    extraction_method: 'embedded_text',
    lexical_score: 0.25,
    dense_score: null,
    lexical_rank: 1,
    dense_rank: null,
    ...overrides,
  };
}

function citation(overrides = {}) {
  return {
    documentId: '11111111-1111-4111-8111-111111111111',
    title: 'Cours EDL',
    page: 1,
    passageNumber: 1,
    excerpt: 'Exercice 3 : Calculer la série de Fourier de f :',
    mimeType: 'application/pdf',
    extractionMethod: 'embedded_text',
    ...overrides,
  };
}

test('buildCorrectiveFoldedTerms folds French accents, normalizes plurals/suffixes, and drops stopwords', () => {
  assert.deepEqual(
    buildCorrectiveFoldedTerms('Explique les équations différentielles linéaires et intégrales'),
    ['equation', 'differentiel', 'lineaire', 'integral'],
  );
  assert.deepEqual(
    buildCorrectiveFoldedTerms('theoreme de parseval et photosynthese atp'),
    ['theoreme', 'parseval', 'photosynthese', 'atp'],
  );
  assert.deepEqual(buildCorrectiveFoldedTerms('Comment est-ce ?'), []);
});

test('filterCorrectivePassages verifies French stem/IDF support and isolates chapter page-1 buckets', () => {
  const rows = [
    scoredRow({
      document_id: 'doc-1',
      page_number: 1,
      passage: 'Théorème de Parseval appliqué aux séries de Fourier.',
      lexical_score: 0.2,
    }),
    scoredRow({
      document_id: 'doc-2',
      page_number: 1,
      passage: 'Introduction générale aux séries numériques.',
      lexical_score: 0.15,
    }),
    scoredRow({
      document_id: 'doc-3',
      page_number: 1,
      passage: 'Convergence absolue des séries entières.',
      lexical_score: 0.15,
    }),
    scoredRow({
      document_id: 'doc-4',
      page_number: 1,
      passage: 'Critère de Cauchy pour les séries.',
      lexical_score: 0.15,
    }),
  ];

  // Rare stem "parseval" + common stem "series": only doc-1 meets idfCoverage >= 0.30.
  const filtered = filterCorrectivePassages('theoreme parseval series', rows);
  assert.deepEqual(filtered.map((r) => r.document_id), ['doc-1']);
});

test('filterCorrectivePassages preserves 3+ page single-topic matches with unmatched extra words and French folded variants', () => {
  // Regression for v1 [P1] #1: 4 pages mentioning photosynthèse + unmatched conversational/extra word.
  const fourPages = [1, 2, 3, 4].map((pg) =>
    scoredRow({
      page_number: pg,
      passage: `Page ${pg} : La photosynthèse convertit l’énergie solaire.`,
      lexical_score: 0.2,
    }),
  );
  assert.equal(
    filterCorrectivePassages('comment fonctionne la photosynthese chlorophylle ?', fourPages).length,
    4,
  );

  // Regression for v1 [P1] #2: foldPrefixStem rules (ale->al, elle->el, ee->e) survive filtering.
  assert.equal(
    filterCorrectivePassages('integrale', [scoredRow({ passage: 'Calcul intégral sur un segment.' })]).length,
    1,
  );
  assert.equal(
    filterCorrectivePassages('calcul integral', [scoredRow({ passage: 'Théorème sur les intégrales de Riemann.' })]).length,
    1,
  );
  assert.equal(
    filterCorrectivePassages('differentielle', [scoredRow({ passage: 'Calcul différentiel en dimension finie.' })]).length,
    1,
  );
  assert.equal(
    filterCorrectivePassages('derive', [scoredRow({ passage: 'La dérivée d’une fonction continue.' })]).length,
    1,
  );
  // Out-of-domain query still returns 0 rows cleanly.
  assert.equal(
    filterCorrectivePassages('saturne jupiter', [scoredRow({ passage: 'Calcul intégral sur un segment.' })]).length,
    0,
  );
});

test('retrieveAssistantEvidence never invokes corrective RPCs for missing exercises', async () => {
  const unscopedCalls = [];
  const unscopedClient = {
    rpc(name) {
      unscopedCalls.push(name);
      return {
        async throwOnError() {
          if (name === 'discover_assistant_documents') return { data: [] };
          throw new Error(`Unexpected RPC: ${name}`);
        },
      };
    },
  };
  const unscopedRes = await retrieveAssistantEvidence(unscopedClient, {
    question: 'Où est l’exercice 99 ?',
  });
  assert.deepEqual(unscopedRes, { status: 'needs_scope' });
  assert.deepEqual(unscopedCalls, ['discover_assistant_documents']);

  const scopedCalls = [];
  const scopedClient = {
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
    rpc(name) {
      scopedCalls.push(name);
      return {
        async throwOnError() {
          if (name === 'search_assistant_passages_scored') return { data: [] };
          if (name === 'get_assistant_index_status') return { data: 'ready' };
          throw new Error(`Unexpected RPC: ${name}`);
        },
      };
    },
  };
  const scopedRes = await retrieveAssistantEvidence(scopedClient, {
    question: 'Où est l’exercice 99 ?',
    documentId: '11111111-1111-4111-8111-111111111111',
  });
  assert.deepEqual(scopedRes, { status: 'no_evidence' });
  assert.deepEqual(scopedCalls, ['search_assistant_passages_scored', 'get_assistant_index_status']);
});

test('selectExpansionAnchors targets exercise queries, incomplete endings, and mid-sentence starts', () => {
  assert.equal(looksIncompletePassage('Théorème 1 :'), true);
  assert.equal(looksIncompletePassage('Le joule mesure une énergie.'), false);

  const completeShort = citation({ excerpt: 'Le joule mesure une énergie.' });
  assert.equal(selectExpansionAnchors([completeShort], { isExerciseQuery: false }).length, 0);
  assert.equal(selectExpansionAnchors([completeShort], { isExerciseQuery: true }).length, 1);

  const incomplete = citation({ excerpt: 'Théorème 1 : Pour toute fonction continue :' });
  assert.equal(selectExpansionAnchors([incomplete], { isExerciseQuery: false }).length, 1);

  const proofStart = citation({ page: 2, passageNumber: 2, excerpt: 'Preuve : on applique le théorème.' });
  assert.equal(selectExpansionAnchors([proofStart], { isExerciseQuery: false }).length, 1);
});

test('attachPassageContinuations appends split exercise/proof continuations and stops at new exercises or chapters', () => {
  const c1 = citation({
    page: 1,
    passageNumber: 1,
    excerpt: 'Exercice 3 : Calculer les coefficients de Fourier de f :',
  });

  // Same-page continuation attached cleanly; next_page_start ignored when next_same_page exists.
  const withNext = attachPassageContinuations(
    [c1],
    [
      {
        anchor_document_id: c1.documentId,
        anchor_page_number: 1,
        anchor_passage_number: 1,
        relation: 'next_same_page',
        document_id: c1.documentId,
        page_number: 1,
        passage_number: 2,
        passage: 'a) Calculer a_n et b_n. b) En déduire la somme.',
        extraction_method: 'embedded_text',
      },
      {
        anchor_document_id: c1.documentId,
        anchor_page_number: 1,
        anchor_passage_number: 1,
        relation: 'next_page_start',
        document_id: c1.documentId,
        page_number: 2,
        passage_number: 1,
        passage: 'Exercice 4 : Autre problème.',
        extraction_method: 'embedded_text',
      },
    ],
    { isExerciseQuery: true },
  );
  assert.equal(withNext[0].continuations?.length, 1);
  assert.equal(withNext[0].continuations?.[0].position, 'after');
  assert.equal(withNext[0].continuations?.[0].passageNumber, 2);

  // Neighbor starting a DIFFERENT exercise (Exercice 4) must NOT be attached to Exercice 3.
  const blockedNewExercise = attachPassageContinuations(
    [c1],
    [
      {
        anchor_document_id: c1.documentId,
        anchor_page_number: 1,
        anchor_passage_number: 1,
        relation: 'next_page_start',
        document_id: c1.documentId,
        page_number: 2,
        passage_number: 1,
        passage: 'Exercice 4 : Résoudre une autre équation.',
        extraction_method: 'embedded_text',
      },
    ],
    { isExerciseQuery: true },
  );
  assert.equal(blockedNewExercise[0].continuations, undefined);

  // Leading context ('before') attached when primary starts with Proof/Démonstration and prev ends with ':'.
  const proofCitation = citation({
    page: 1,
    passageNumber: 2,
    excerpt: 'Démonstration : par intégration par parties.',
  });
  const withBefore = attachPassageContinuations(
    [proofCitation],
    [
      {
        anchor_document_id: proofCitation.documentId,
        anchor_page_number: 1,
        anchor_passage_number: 2,
        relation: 'prev_same_page',
        document_id: proofCitation.documentId,
        page_number: 1,
        passage_number: 1,
        passage: 'Théorème 2 (Parseval) :',
        extraction_method: 'embedded_text',
      },
    ],
    { isExerciseQuery: false },
  );
  assert.equal(withBefore[0].continuations?.length, 1);
  assert.equal(withBefore[0].continuations?.[0].position, 'before');
  assert.match(withBefore[0].continuations?.[0].excerpt ?? '', /Parseval/);
});

test('retrieveAssistantEvidence triggers corrective discovery + passage search on unaccented miss and expands split passages', async () => {
  const rpcCalls = [];
  const client = {
    rpc(name, args) {
      rpcCalls.push({ name, args });
      return {
        async throwOnError() {
          if (name === 'discover_assistant_documents') return { data: [] };
          if (name === 'discover_assistant_documents_corrective') {
            return {
              data: [
                {
                  document_id: '11111111-1111-4111-8111-111111111111',
                  title: 'Biologie',
                  file_name: 'bio.pdf',
                  subject_name: 'SVT',
                  match_score: 0.3,
                  passage_hits: 1,
                  metadata_match: false,
                  has_passages: true,
                },
              ],
            };
          }
          if (name === 'search_assistant_passages_scored') return { data: [] };
          if (name === 'search_assistant_passages_corrective') {
            return {
              data: [
                scoredRow({
                  title: 'Biologie',
                  passage: 'La photosynthèse transforme l’énergie lumineuse :',
                }),
              ],
            };
          }
          if (name === 'get_assistant_passage_neighbors') {
            return {
              data: [
                {
                  anchor_document_id: '11111111-1111-4111-8111-111111111111',
                  anchor_page_number: 1,
                  anchor_passage_number: 1,
                  relation: 'next_same_page',
                  document_id: '11111111-1111-4111-8111-111111111111',
                  page_number: 1,
                  passage_number: 2,
                  passage: '1. Phase photochimique dans les thylakoïdes.',
                  extraction_method: 'embedded_text',
                },
              ],
            };
          }
          throw new Error(`Unexpected RPC: ${name}`);
        },
      };
    },
  };

  const res = await retrieveAssistantEvidence(client, {
    question: 'comment fonctionne la photosynthese energie',
  });
  assert.equal(res.status, 'evidence');
  assert.equal(res.autoDiscovered, true);
  assert.equal(res.correctiveApplied, true);
  assert.equal(res.citations[0].continuations?.length, 1);
  assert.match(res.citations[0].continuations?.[0].excerpt ?? '', /thylakoïdes/);
  assert.deepEqual(
    rpcCalls.map((c) => c.name),
    [
      'discover_assistant_documents',
      'discover_assistant_documents_corrective',
      'search_assistant_passages_scored',
      'search_assistant_passages_corrective',
      'get_assistant_passage_neighbors',
    ],
  );
});
