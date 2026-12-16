import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DECISIVE_SCORE_RATIO,
  decideDiscoveryOutcome,
  disambiguateExactParentLabel,
  narrowExercisePassages,
  toDocumentChoice,
} from '../src/lib/ai/document-discovery.ts';
import { retrieveAssistantEvidence } from '../src/lib/workspace/assistant.ts';

function cand(overrides = {}) {
  return {
    documentId: '11111111-1111-4111-8111-111111111111',
    title: 'TD2 Séries',
    fileName: 'TD2_Series_de_Fourier_Final.pdf',
    subjectName: 'Analyse',
    matchScore: 0.4,
    passageHits: 2,
    metadataMatch: true,
    hasPassages: true,
    ...overrides,
  };
}

test('decideDiscoveryOutcome returns needs_scope for empty or invalid candidates', () => {
  assert.deepEqual(decideDiscoveryOutcome([], { isExerciseQuery: false }), { kind: 'needs_scope' });
  assert.deepEqual(
    decideDiscoveryOutcome(
      [
        cand({ matchScore: 0 }),
        cand({ documentId: '  ', matchScore: 0.5 }),
        cand({ documentId: '22222222-2222-4222-8222-222222222222', matchScore: Number.NaN }),
      ],
      { isExerciseQuery: false },
    ),
    { kind: 'needs_scope' },
  );
});

test('decideDiscoveryOutcome handles single indexed and unindexed candidates', () => {
  const indexed = cand();
  const single = decideDiscoveryOutcome([indexed], { isExerciseQuery: false });
  assert.equal(single.kind, 'select_document');
  assert.equal(single.documentId, indexed.documentId);

  const pending = cand({
    documentId: '22222222-2222-4222-8222-222222222222',
    title: 'Ch5 EDL',
    passageHits: 0,
    hasPassages: false,
    matchScore: 0.2,
  });
  const unindexed = decideDiscoveryOutcome([pending], { isExerciseQuery: false });
  assert.equal(unindexed.kind, 'check_unindexed');
  assert.equal(unindexed.documentId, pending.documentId);

  const pending2 = cand({
    documentId: '33333333-3333-4333-8333-333333333333',
    title: 'Ch6 EDL',
    passageHits: 0,
    hasPassages: false,
    matchScore: 0.19,
  });
  const multiUnindexed = decideDiscoveryOutcome([pending, pending2], { isExerciseQuery: false });
  assert.equal(multiUnindexed.kind, 'choose_document');
  assert.deepEqual(
    multiUnindexed.documents.map((d) => d.documentId),
    [pending.documentId, pending2.documentId],
  );
});

test('decideDiscoveryOutcome asks to choose if an unindexed title match outranks 1 or 2+ indexed docs', () => {
  const pending = cand({
    documentId: '22222222-2222-4222-8222-222222222222',
    title: 'Ch5 Équations Différentielles',
    hasPassages: false,
    passageHits: 0,
    metadataMatch: true,
    matchScore: 0.45,
  });
  const olderIndexed = cand({
    documentId: '11111111-1111-4111-8111-111111111111',
    title: 'Ch1 Limites',
    hasPassages: true,
    passageHits: 1,
    metadataMatch: false,
    matchScore: 0.12,
  });
  const olderIndexed2 = cand({
    documentId: '33333333-3333-4333-8333-333333333333',
    title: 'Ch2 Continuité',
    hasPassages: true,
    passageHits: 0,
    metadataMatch: true,
    matchScore: 0.05,
  });

  const decisionOne = decideDiscoveryOutcome([pending, olderIndexed], { isExerciseQuery: false });
  assert.equal(decisionOne.kind, 'choose_document');
  assert.deepEqual(
    decisionOne.documents.map((d) => d.documentId),
    [pending.documentId, olderIndexed.documentId],
  );

  const decisionMulti = decideDiscoveryOutcome([pending, olderIndexed, olderIndexed2], { isExerciseQuery: false });
  assert.equal(decisionMulti.kind, 'choose_document');
  assert.deepEqual(
    decisionMulti.documents.map((d) => d.documentId),
    [pending.documentId, olderIndexed.documentId, olderIndexed2.documentId],
  );
});

test('decideDiscoveryOutcome auto-selects on decisive score ratio or passage-vs-metadata dominance', () => {
  const top = cand({ documentId: 'doc-1', matchScore: 0.4 * DECISIVE_SCORE_RATIO, passageHits: 2 });
  const second = cand({ documentId: 'doc-2', matchScore: 0.4, passageHits: 1 });
  const decisive = decideDiscoveryOutcome([top, second], { isExerciseQuery: false });
  assert.equal(decisive.kind, 'select_document');
  assert.equal(decisive.documentId, 'doc-1');

  const passageHit = cand({ documentId: 'doc-1', matchScore: 0.15, passageHits: 1, metadataMatch: true });
  const subjectOnly = cand({ documentId: 'doc-2', matchScore: 0.14, passageHits: 0, metadataMatch: true });
  const dominance = decideDiscoveryOutcome([passageHit, subjectOnly], { isExerciseQuery: false });
  assert.equal(dominance.kind, 'select_document');
  assert.equal(dominance.documentId, 'doc-1');
});

test('decideDiscoveryOutcome asks choose_document on close multi-document matches and narrows exercises', () => {
  const a = cand({ documentId: 'doc-a', matchScore: 0.3, passageHits: 1 });
  const b = cand({ documentId: 'doc-b', matchScore: 0.25, passageHits: 1, subjectName: 'No subject' });

  const ambiguous = decideDiscoveryOutcome([a, b], { isExerciseQuery: false });
  assert.equal(ambiguous.kind, 'choose_document');
  assert.deepEqual(ambiguous.documents, [
    { documentId: 'doc-a', title: a.title, fileName: a.fileName, subjectName: 'Analyse' },
    { documentId: 'doc-b', title: b.title, fileName: b.fileName },
  ]);

  const exerciseDecision = decideDiscoveryOutcome([a, b], { isExerciseQuery: true });
  assert.equal(exerciseDecision.kind, 'narrow_exercise');
  assert.deepEqual(exerciseDecision.documentIds, ['doc-a', 'doc-b']);
});

test('narrowExercisePassages isolates unique exercise owner or returns only matching docs', () => {
  const cA = cand({ documentId: 'doc-a', title: 'Cours', fileName: 'cours.pdf' });
  const cB = cand({ documentId: 'doc-b', title: 'Examen', fileName: 'examen.pdf' });

  assert.deepEqual(narrowExercisePassages([], [cA, cB]), { kind: 'no_evidence' });

  const single = narrowExercisePassages(
    [{ document_id: 'doc-b', passage: 'Exercice 12.1a' }],
    [cA, cB],
  );
  assert.equal(single.kind, 'evidence');
  assert.equal(single.documentId, 'doc-b');

  const multi = narrowExercisePassages(
    [
      { document_id: 'doc-b', passage: 'Exercice 2' },
      { document_id: 'doc-a', passage: 'Exercice 2' },
    ],
    [cA, cB],
  );
  assert.equal(multi.kind, 'choose_document');
  assert.deepEqual(multi.documents, [toDocumentChoice(cA), toDocumentChoice(cB)]);
});

test('retrieveAssistantEvidence orchestrates unscoped auto-discovery, unindexed status, and exercise narrowing', async () => {
  const calls = [];
  function mockClient(handlers) {
    return {
      rpc(name, args) {
        calls.push({ name, args });
        return {
          async throwOnError() {
            const handler = handlers[name];
            if (!handler) throw new Error(`Unexpected RPC: ${name}`);
            return { data: handler(args) };
          },
        };
      },
    };
  }

  // 1. Stopword-only unscoped query -> needs_scope without hitting DB.
  const stopwordResult = await retrieveAssistantEvidence(mockClient({}), { question: 'Comment est-ce ?' });
  assert.deepEqual(stopwordResult, { status: 'needs_scope' });
  assert.equal(calls.length, 0);

  // 2. Unique discovered indexed doc -> evidence with autoDiscovered: true.
  const discoveredClient = mockClient({
    discover_assistant_documents: () => [
      {
        document_id: '11111111-1111-4111-8111-111111111111',
        title: 'TD2 Séries',
        file_name: 'TD2_Fourier.pdf',
        subject_name: 'Analyse',
        match_score: 0.42,
        passage_hits: 2,
        metadata_match: true,
        has_passages: true,
      },
    ],
    search_assistant_passages_scored: () => [
      {
        document_id: '11111111-1111-4111-8111-111111111111',
        title: 'TD2 Séries',
        page_number: 2,
        passage_number: 1,
        passage: 'Identité de Parseval.',
        mime_type: 'application/pdf',
        extraction_method: 'embedded_text',
        lexical_score: 0.25,
        dense_score: null,
        lexical_rank: 1,
        dense_rank: null,
      },
    ],
  });
  const found = await retrieveAssistantEvidence(discoveredClient, { question: 'Explique Parseval' });
  assert.equal(found.status, 'evidence');
  assert.equal(found.autoDiscovered, true);
  assert.equal(found.discoveredDocuments?.[0].title, 'TD2 Séries');
  assert.equal(found.citations[0].excerpt, 'Identité de Parseval.');

  // 3. Unindexed metadata match -> reports live index status ('indexing').
  const indexingClient = mockClient({
    discover_assistant_documents: () => [
      {
        document_id: '22222222-2222-4222-8222-222222222222',
        title: 'Ch5 EDL',
        file_name: 'Ch5.pdf',
        subject_name: 'Analyse',
        match_score: 0.25,
        passage_hits: 0,
        metadata_match: true,
        has_passages: false,
      },
    ],
    get_assistant_index_status: () => 'indexing',
  });
  const pending = await retrieveAssistantEvidence(indexingClient, { question: 'Ch5 EDL' });
  assert.deepEqual(pending, { status: 'indexing' });

  // 4. Unscoped exercise query across 2 docs narrowed by exact exercise label to 1 doc.
  const exerciseClient = mockClient({
    discover_assistant_documents: () => [
      {
        document_id: 'doc-12',
        title: 'Exercices',
        file_name: 'ex.pdf',
        subject_name: 'Physique',
        match_score: 0.2,
        passage_hits: 1,
        metadata_match: false,
        has_passages: true,
      },
      {
        document_id: 'doc-12a',
        title: 'Sous-exercices',
        file_name: 'sub.pdf',
        subject_name: 'Physique',
        match_score: 0.2,
        passage_hits: 1,
        metadata_match: false,
        has_passages: true,
      },
    ],
    search_assistant_library: () => [
      {
        document_id: 'doc-12',
        title: 'Exercices',
        page_number: 3,
        passage_number: 1,
        passage: 'Exercice 12. Calculer une vitesse.',
        mime_type: 'application/pdf',
        extraction_method: 'embedded_text',
      },
      {
        document_id: 'doc-12a',
        title: 'Sous-exercices',
        page_number: 4,
        passage_number: 1,
        passage: 'Exercice 12a : calculer la masse.',
        mime_type: 'application/pdf',
        extraction_method: 'embedded_text',
      },
    ],
    get_assistant_passage_neighbors: () => [],
  });
  const ex = await retrieveAssistantEvidence(exerciseClient, { question: 'Où se trouve l’exercice 12a ?' });
  assert.equal(ex.status, 'evidence');
  assert.equal(ex.autoDiscovered, true);
  assert.deepEqual(ex.citations.map((c) => c.documentId), ['doc-12a']);

  // 5. Regression: 11 matching passages in Doc A + 1 in Doc B must NOT falsely auto-select Doc A.
  const manyInDocA = Array.from({ length: 11 }, (_, idx) => ({
    document_id: 'doc-a',
    title: 'TD A',
    page_number: idx + 1,
    passage_number: 1,
    passage: `Exercice 3 partie ${idx + 1}.`,
    mime_type: 'application/pdf',
    extraction_method: 'embedded_text',
  }));
  const oneInDocB = {
    document_id: 'doc-b',
    title: 'TD B',
    page_number: 1,
    passage_number: 1,
    passage: 'Exercice 3 autre énoncé.',
    mime_type: 'application/pdf',
    extraction_method: 'embedded_text',
  };
  const noTruncateClient = mockClient({
    discover_assistant_documents: () => [
      {
        document_id: 'doc-a',
        title: 'TD A',
        file_name: 'tda.pdf',
        subject_name: 'Maths',
        match_score: 0.3,
        passage_hits: 11,
        metadata_match: false,
        has_passages: true,
      },
      {
        document_id: 'doc-b',
        title: 'TD B',
        file_name: 'tdb.pdf',
        subject_name: 'Maths',
        match_score: 0.25,
        passage_hits: 1,
        metadata_match: false,
        has_passages: true,
      },
    ],
    search_assistant_library: () => [...manyInDocA, oneInDocB],
  });
  const ambiguousMany = await retrieveAssistantEvidence(noTruncateClient, { question: 'Où est l’exercice 3 ?' });
  assert.equal(ambiguousMany.status, 'choose_document');
  assert.deepEqual(ambiguousMany.documents.map((d) => d.documentId), ['doc-a', 'doc-b']);

  // 6. Two-step exercise topic disambiguation: primary discovery stays strictly exercise-scoped
  // (preventing topic-only docs from evicting the TD), and topic tie-break runs only over surviving docs.
  const discoveryCalls = [];
  const topicExerciseClient = mockClient({
    discover_assistant_documents: (args) => {
      discoveryCalls.push(args);
      if (discoveryCalls.length === 1) {
        return [
          {
            document_id: 'doc-fourier',
            title: 'TD2 Séries',
            file_name: 'TD2_Fourier.pdf',
            subject_name: 'Analyse',
            match_score: 0.2,
            passage_hits: 1,
            metadata_match: false,
            has_passages: true,
          },
          {
            document_id: 'doc-energie',
            title: 'Énergie',
            file_name: 'energie.pdf',
            subject_name: 'Physique',
            match_score: 0.2,
            passage_hits: 1,
            metadata_match: false,
            has_passages: true,
          },
        ];
      }
      // Second call: topic-only scoring strictly matches Fourier TD, not Energie.
      return [
        {
          document_id: 'doc-fourier',
          title: 'TD2 Séries',
          file_name: 'TD2_Fourier.pdf',
          subject_name: 'Analyse',
          match_score: 0.55,
          passage_hits: 1,
          metadata_match: true,
          has_passages: true,
        },
      ];
    },
    search_assistant_library: () => [
      {
        document_id: 'doc-fourier',
        title: 'TD2 Séries',
        page_number: 1,
        passage_number: 1,
        passage: 'Exercice 3. Appliquer Parseval.',
        mime_type: 'application/pdf',
        extraction_method: 'embedded_text',
      },
      {
        document_id: 'doc-energie',
        title: 'Énergie',
        page_number: 1,
        passage_number: 1,
        passage: 'Exercice 3. Le joule.',
        mime_type: 'application/pdf',
        extraction_method: 'embedded_text',
      },
    ],
    get_assistant_passage_neighbors: () => [],
  });
  const topicEx = await retrieveAssistantEvidence(topicExerciseClient, {
    question: 'Explique l’exercice 3 sur Fourier',
  });
  assert.equal(discoveryCalls.length, 2);
  assert.doesNotMatch(discoveryCalls[0].p_query, /"fourier"/);
  assert.equal(discoveryCalls[0].p_document_ids, undefined);
  assert.match(discoveryCalls[1].p_query, /"fourier"/);
  assert.deepEqual(discoveryCalls[1].p_document_ids, ['doc-fourier', 'doc-energie']);
  assert.equal(topicEx.status, 'evidence');
  assert.equal(topicEx.autoDiscovered, true);
  assert.deepEqual(topicEx.citations.map((c) => c.documentId), ['doc-fourier']);

  // 7. Regression: filler verb ("Corrige l'exercice 3") with unequal exercise scores must NOT falsely auto-select
  // when the extra verb matches zero surviving documents.
  let fillerCall = 0;
  const fillerVerbClient = mockClient({
    discover_assistant_documents: () => {
      fillerCall += 1;
      if (fillerCall === 1) {
        return [
          {
            document_id: 'doc-a',
            title: 'TD A',
            file_name: 'tda.pdf',
            subject_name: 'Maths',
            match_score: 0.22,
            passage_hits: 2,
            metadata_match: false,
            has_passages: true,
          },
          {
            document_id: 'doc-b',
            title: 'TD B',
            file_name: 'tdb.pdf',
            subject_name: 'Maths',
            match_score: 0.12,
            passage_hits: 1,
            metadata_match: false,
            has_passages: true,
          },
        ];
      }
      // Topic-only lookup for "corrige" matches nothing.
      return [];
    },
    search_assistant_library: () => [
      {
        document_id: 'doc-a',
        title: 'TD A',
        page_number: 1,
        passage_number: 1,
        passage: 'Exercice 3 partie 1. Exercice 3 partie 2.',
        mime_type: 'application/pdf',
        extraction_method: 'embedded_text',
      },
      {
        document_id: 'doc-b',
        title: 'TD B',
        page_number: 1,
        passage_number: 1,
        passage: 'Exercice 3 autre énoncé.',
        mime_type: 'application/pdf',
        extraction_method: 'embedded_text',
      },
    ],
  });
  const fillerResult = await retrieveAssistantEvidence(fillerVerbClient, {
    question: 'Corrige l’exercice 3',
  });
  assert.equal(fillerResult.status, 'choose_document');
  assert.deepEqual(fillerResult.documents.map((d) => d.documentId), ['doc-a', 'doc-b']);
});

test('T3.5 (F17): disambiguateExactParentLabel matches exact parent/part with 0 embeddings and never guesses on duplicates or substrings', () => {
  const candidates = [
    cand({ documentId: 'd1', title: 'TD4 Distributions', fileName: 'TD4_Distributions_Final.pdf' }),
    cand({ documentId: 'd2', title: 'TD4 Distributions Avancées', fileName: 'TD4_Distributions_Avancees.pdf' }),
  ];

  // Exact match wins with 0 embedding calls
  const exact = disambiguateExactParentLabel(candidates, 'TD4 Distributions');
  assert.equal(exact.kind, 'exact_match');
  assert.equal(exact.documentId, 'd1');
  assert.equal(exact.embeddingCalls, 0);

  // Partial substring ('TD4') NEVER silently guesses longest-substring match
  const partial = disambiguateExactParentLabel(candidates, 'TD4');
  assert.equal(partial.kind, 'no_exact_match');
  assert.equal(partial.embeddingCalls, 0);

  // Duplicate exact labels return choose_document instead of silently picking first
  const dupes = [
    cand({ documentId: 'd-dup-1', title: 'TD4', fileName: 'td4_a.pdf' }),
    cand({ documentId: 'd-dup-2', title: 'TD4', fileName: 'td4_b.pdf' }),
  ];
  const dupRes = disambiguateExactParentLabel(dupes, 'TD4');
  assert.equal(dupRes.kind, 'choose_document');
  assert.deepEqual(dupRes.documents.map((d) => d.documentId), ['d-dup-1', 'd-dup-2']);
  assert.equal(dupRes.embeddingCalls, 0);
});
