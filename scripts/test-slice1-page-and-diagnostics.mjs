import test from 'node:test';
import assert from 'node:assert/strict';
import {
  endsMidSentence,
  parsePageReference,
  selectPageBalancedCitations,
} from '../src/lib/ai/page-reference.ts';
import {
  classifyClosedFailureCode,
  sanitizePublicFallbackReason,
} from '../src/lib/ai/live-tutor.ts';
import { retrieveAssistantEvidence } from '../src/lib/workspace/assistant.ts';
import { buildStructuredLogEvent } from '../src/lib/observability.ts';

test('parsePageReference handles FR/EN/AR/Darija + Arabic-Indic numerals and ordinals', () => {
  const cases = [
    ["j'ai pas compris la 1ere page", [1]],
    ['Explique-moi la 1ère page stp', [1]],
    ['resume la premiere page', [1]],
    ['je ne comprends pas la deuxième page', [2]],
    ['explique la 3ème page', [3]],
    ['page 1', [1]],
    ['la page 4 du cours', [4]],
    ['p. 7', [7]],
    ['p.12', [12]],
    ['pg 5', [5]],
    ['pages 2-4', [2, 3, 4]],
    ['pages 2 à 3', [2, 3]],
    ['pages 5 to 7', [5, 6, 7]],
    ['pages 2 and 4', [2, 4]],
    ['pages 3 et 1', [1, 3]],
    ['explain the first page', [1]],
    ['what is on the 2nd page?', [2]],
    ['summarize the third page', [3]],
    ['اشرح صفحة 1', [1]],
    ['ما فهمتش الصفحة ٣', [3]],
    ['اشرح الصفحة الأولى', [1]],
    ['فسرلي الصفحة الثانية', [2]],
    ['الصفحات ٢ إلى ٤', [2, 3, 4]],
    ['صفحة ١٢', [12]],
  ];

  for (const [input, expected] of cases) {
    const res = parsePageReference(input);
    assert.equal(res.kind, 'pages', `Expected pages for "${input}", got ${JSON.stringify(res)}`);
    assert.deepEqual(res.pages, expected, `Mismatch for "${input}"`);
  }
});

test('parsePageReference distinguishes invalid pages and overly wide ranges from topic queries (G4)', () => {
  const invalidZero = parsePageReference('explique la page 0');
  assert.equal(invalidZero.kind, 'invalid_page');
  assert.equal(invalidZero.reason, 'non_positive');

  const invalidNeg = parsePageReference('explain page -2');
  assert.equal(invalidNeg.kind, 'invalid_page');
  assert.equal(invalidNeg.reason, 'non_positive');

  const invalidTooHigh = parsePageReference('page 999');
  assert.equal(invalidTooHigh.kind, 'invalid_page');
  assert.equal(invalidTooHigh.reason, 'exceeds_max');

  const reversed = parsePageReference('pages 5-2');
  assert.equal(reversed.kind, 'invalid_page');
  assert.equal(reversed.reason, 'reversed_range');

  const wide = parsePageReference('résume pages 1 à 20');
  assert.equal(wide.kind, 'range_too_wide');
  assert.equal(wide.requestedCount, 20);
  assert.equal(wide.startPage, 1);
  assert.equal(wide.endPage, 20);

  const wideAr = parsePageReference('الصفحات ١-١٠');
  assert.equal(wideAr.kind, 'range_too_wide');
  assert.equal(wideAr.requestedCount, 10);
});

test('parsePageReference avoids false positives on C pointers, année, partie, chapitre, exercice', () => {
  const negatives = [
    '1re année génie télécommunications',
    'explique la 1ère partie du cours',
    'chapitre 2 les pointeurs',
    'exercice 3 sur les tableaux',
    'int *p = &x; que vaut *p ?',
    'si p = 3 alors p + 1 = 4',
    'comment fonctionne une page web ?',
    'do you know me ?',
    'explique les pointeurs en C',
    'Explique le T.P. 2',
    'Correction du C.P. 2 sur les pointeurs',
    'Voir T.P. 1-3',
  ];

  for (const input of negatives) {
    const res = parsePageReference(input);
    assert.equal(res.kind, 'none', `False positive on "${input}": ${JSON.stringify(res)}`);
  }
});

test('selectPageBalancedCitations distributes capacity fairly across multi-page requests (G2)', () => {
  const passages = [
    ...Array.from({ length: 4 }, (_, i) => ({ page: 1, passageNumber: i + 1, id: `p1-${i + 1}` })),
    ...Array.from({ length: 4 }, (_, i) => ({ page: 2, passageNumber: i + 1, id: `p2-${i + 1}` })),
    ...Array.from({ length: 4 }, (_, i) => ({ page: 3, passageNumber: i + 1, id: `p3-${i + 1}` })),
  ];
  const { selected, omittedCount, coveredPages } = selectPageBalancedCitations(passages, [1, 2, 3], 6);
  assert.equal(selected.length, 6);
  assert.equal(omittedCount, 6);
  assert.deepEqual(coveredPages, [1, 2, 3]);
  assert.deepEqual(
    selected.map((s) => `${s.page}:${s.passageNumber}`),
    ['1:1', '1:2', '2:1', '2:2', '3:1', '3:2'],
  );
});

test('endsMidSentence detects incomplete trailing sentences conservatively', () => {
  assert.equal(endsMidSentence('Short text'), false);
  assert.equal(
    endsMidSentence('Un pointeur est une variable qui contient une adresse mémoire.'),
    false,
  );
  assert.equal(
    endsMidSentence('Un pointeur est une variable qui contient l’adresse mémoire d’une autre variable et permet de'),
    true,
  );
});

test('retrieveAssistantEvidence uses page-direct RPC (0 embeddings) and returns pageOutOfRange metadata (G3)', async () => {
  let embedCalls = 0;
  const docId = '25f89188-e111-4b67-ad91-033ef5ebea97';
  const sha = 'a'.repeat(64);

  const mockClient = {
    from(table) {
      assert.equal(table, 'library_documents');
      return {
        select() {
          return {
            eq() {
              return {
                maybeSingle() {
                  return {
                    throwOnError: async () => ({ data: { id: docId } }),
                  };
                },
              };
            },
          };
        },
      };
    },
    rpc(fn, args) {
      if (fn === 'get_assistant_document_pages') {
        if (args.p_pages[0] === 1) {
          return {
            throwOnError: async () => ({
              data: [
                {
                  document_id: docId,
                  title: 'Chapitre 5 Les pointeurs',
                  page_number: 1,
                  passage_number: 1,
                  passage: 'CHAPITRE 5 / PARTIE 1 : Un pointeur stocke une adresse mémoire.',
                  mime_type: 'application/pdf',
                  extraction_method: 'embedded_text',
                  storage_version: 'v-live-1',
                  page_total_passages: 1,
                  document_max_page: 9,
                },
              ],
            }),
          };
        }
        return { throwOnError: async () => ({ data: [] }) };
      }
      if (fn === 'get_assistant_document_provenance') {
        return Promise.resolve({
          data: [{ document_id: docId, storage_version: 'v-live-1', source_sha256: sha }],
          error: null,
        });
      }
      if (fn === 'get_assistant_index_status') {
        return { throwOnError: async () => ({ data: 'ready' }) };
      }
      if (fn === 'get_assistant_document_page_summary') {
        return {
          throwOnError: async () => ({
            data: [{ document_id: docId, max_page: 9, passage_count: 16 }],
          }),
        };
      }
      throw new Error(`Unexpected RPC call: ${fn}`);
    },
  };

  // 1. Direct Page 1 match (0 embedding calls)
  const hit = await retrieveAssistantEvidence(
    mockClient,
    { question: "j'ai pas compris la 1ere page", documentId: docId, mode: 'auto' },
    async () => {
      embedCalls += 1;
      return '[0]';
    },
  );
  assert.equal(embedCalls, 0);
  assert.equal(hit.status, 'evidence');
  assert.equal(hit.pageDirect, true);
  assert.deepEqual(hit.requestedPages, [1]);
  assert.equal(hit.citations.length, 1);
  assert.equal(hit.citations[0].page, 1);
  assert.equal(hit.citations[0].sourceVersion, 'v-live-1');
  assert.equal(hit.citations[0].sourceSha256, sha);

  // 2. Out-of-range page 75 on 9-page PDF returns pageOutOfRange (never substitutes another page)
  const oob = await retrieveAssistantEvidence(mockClient, {
    question: 'explique la page 75',
    documentId: docId,
    mode: 'auto',
  });
  assert.equal(oob.status, 'no_evidence');
  assert.deepEqual(oob.pageOutOfRange, { requestedPages: [75], maxPhysicalPage: 9 });

  // 3. Invalid page 0 returns invalidPageReference (never falls through to topic search)
  const bad = await retrieveAssistantEvidence(mockClient, {
    question: 'explique la page 0',
    documentId: docId,
    mode: 'auto',
  });
  assert.equal(bad.status, 'no_evidence');
  assert.equal(bad.invalidPageReference, true);

  // 4. Too-wide range returns pageRangeTooWide
  const wide = await retrieveAssistantEvidence(mockClient, {
    question: 'résume pages 1-8',
    documentId: docId,
    mode: 'auto',
  });
  assert.equal(wide.status, 'no_evidence');
  assert.deepEqual(wide.pageRangeTooWide, { requestedCount: 8, maxAllowed: 3 });
});

test('hydrateCitationProvenance fails closed on storage_version mismatch during page-direct retrieval', async () => {
  const docId = '25f89188-e111-4b67-ad91-033ef5ebea97';
  const mockClient = {
    from() {
      return {
        select() {
          return {
            eq() {
              return {
                maybeSingle() {
                  return { throwOnError: async () => ({ data: { id: docId } }) };
                },
              };
            },
          };
        },
      };
    },
    rpc(fn) {
      if (fn === 'get_assistant_document_pages') {
        return {
          throwOnError: async () => ({
            data: [
              {
                document_id: docId,
                title: 'Doc',
                page_number: 1,
                passage_number: 1,
                passage: 'Old passage version.',
                mime_type: 'application/pdf',
                extraction_method: 'embedded_text',
                storage_version: 'v-old',
                page_total_passages: 1,
                document_max_page: 2,
              },
            ],
          }),
        };
      }
      if (fn === 'get_assistant_document_provenance') {
        return Promise.resolve({
          data: [{ document_id: docId, storage_version: 'v-new', source_sha256: 'b'.repeat(64) }],
          error: null,
        });
      }
      throw new Error(`Unexpected RPC: ${fn}`);
    },
  };

  const res = await retrieveAssistantEvidence(mockClient, {
    question: 'page 1',
    documentId: docId,
    mode: 'auto',
  });
  assert.equal(res.status, 'evidence');
  assert.equal(res.citations[0].sourceVersion, 'v-old');
  assert.equal(res.citations[0].sourceSha256, undefined);
});

test('sanitizePublicFallbackReason and classifyClosedFailureCode match actual formatDispatchFailureReason & policy strings', () => {
  // Real bare primary reasons emitted by formatDispatchFailureReason()
  assert.equal(sanitizePublicFallbackReason('all_blocks_rejected'), 'output_format_fallback');
  assert.equal(sanitizePublicFallbackReason('invalid_model_json'), 'output_format_fallback');
  assert.equal(sanitizePublicFallbackReason('invalid_draft_envelope'), 'output_format_fallback');
  assert.equal(sanitizePublicFallbackReason('truncated_output'), 'output_format_fallback');
  assert.equal(sanitizePublicFallbackReason('incomplete_finish_reason:content_filter'), 'output_format_fallback');
  assert.equal(sanitizePublicFallbackReason('remaining_budget_insufficient'), 'budget_limit');

  // Real backup_<reason> prefixes emitted by formatDispatchFailureReason()
  assert.equal(sanitizePublicFallbackReason('backup_all_blocks_rejected'), 'output_format_fallback');
  assert.equal(sanitizePublicFallbackReason('backup_invalid_model_json'), 'output_format_fallback');
  assert.equal(sanitizePublicFallbackReason('backup_truncated_output'), 'output_format_fallback');
  assert.equal(sanitizePublicFallbackReason('backup_ledger_reserve_denied:limit'), 'budget_limit');
  assert.equal(sanitizePublicFallbackReason('primary_rate_limited'), 'rate_limited');
  assert.equal(sanitizePublicFallbackReason('backup_rate_limited'), 'rate_limited');
  assert.equal(sanitizePublicFallbackReason('academic_verification_failed:course_first_ungrounded'), 'verification_fallback');

  // Real classifyClosedFailureCode mappings for primary, backup, HTTP, timeout, envelope & budget codes
  assert.equal(classifyClosedFailureCode('all_blocks_rejected'), 'all_blocks_rejected');
  assert.equal(classifyClosedFailureCode('backup_all_blocks_rejected'), 'all_blocks_rejected');
  assert.equal(classifyClosedFailureCode('invalid_model_json'), 'invalid_model_json');
  assert.equal(classifyClosedFailureCode('backup_invalid_model_json'), 'invalid_model_json');
  assert.equal(classifyClosedFailureCode('invalid_draft_envelope'), 'invalid_draft_envelope');
  assert.equal(classifyClosedFailureCode('truncated_output'), 'truncated_output');
  assert.equal(classifyClosedFailureCode('backup_truncated_output'), 'truncated_output');
  assert.equal(classifyClosedFailureCode('empty_model_content'), 'empty_model_content');
  assert.equal(classifyClosedFailureCode('incomplete_finish_reason:length'), 'incomplete_finish_reason');
  assert.equal(classifyClosedFailureCode('provider_drift_blocked'), 'provider_drift_blocked');
  assert.equal(classifyClosedFailureCode('primary_http_502'), 'provider_http_502');
  assert.equal(classifyClosedFailureCode('backup_http_503'), 'provider_http_503');
  assert.equal(classifyClosedFailureCode('transport_timeout_or_uncertain_outcome'), 'provider_timeout');
  assert.equal(classifyClosedFailureCode('backup_transport_timeout_or_uncertain_outcome'), 'provider_timeout');
  assert.equal(classifyClosedFailureCode('malformed_200_envelope'), 'malformed_200_envelope');
  assert.equal(classifyClosedFailureCode('missing_generation_id_or_usage'), 'missing_generation_id_or_usage');
  assert.equal(classifyClosedFailureCode('oversized_or_unreadable_200_body'), 'oversized_200_body');
  assert.equal(classifyClosedFailureCode('ledger_settle_failed:timeout'), 'ledger_settle_failed');
  assert.equal(classifyClosedFailureCode('backup_ledger_reserve_denied:limit'), 'ledger_reserve_denied');
  assert.equal(classifyClosedFailureCode('remaining_budget_insufficient'), 'budget_limit');
  assert.equal(classifyClosedFailureCode('aborted_before_dispatch'), 'aborted_before_dispatch');
  assert.equal(classifyClosedFailureCode('output_format_fallback'), 'output_format_fallback');
  assert.equal(
    classifyClosedFailureCode('academic_verification_failed:course_first_ungrounded'),
    'academic_verify_course_first_ungrounded',
  );
  // Arbitrary untrusted strings collapse to closed enum 'other_fallback' (never echo raw content)
  assert.equal(classifyClosedFailureCode('secret student prompt text @email.com'), 'other_fallback');
});

test('buildStructuredLogEvent emits closed 4-outcome SSE fields cleanly', () => {
  const rec = buildStructuredLogEvent({
    level: 'warn',
    scope: 'assistant.ask',
    event: 'ask_course_tutor_sse',
    status: 200,
    durationMs: 5845,
    outcome: 'fallback',
    errorCode: 'all_blocks_rejected',
    generationMode: 'fallback_excerpts_only',
    providerOutcome: 'ok',
    financialOutcome: 'settled',
    validationOutcome: 'failed_citations',
    studentOutcome: 'fallback_excerpts',
    pageDirect: true,
    stages: { retrievalMs: 210, settleMs: 45 },
  });
  assert.equal(rec.outcome, 'fallback');
  assert.equal(rec.errorCode, 'all_blocks_rejected');
  assert.equal(rec.providerOutcome, 'ok');
  assert.equal(rec.financialOutcome, 'settled');
  assert.equal(rec.validationOutcome, 'failed_citations');
  assert.equal(rec.studentOutcome, 'fallback_excerpts');
  assert.equal(rec.pageDirect, true);
  assert.equal('verifyMs' in (rec.stages ?? {}), false);
});
