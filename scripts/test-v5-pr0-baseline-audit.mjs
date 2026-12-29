import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyBillingTelemetryRow,
  measureV1SchemaOverhead,
  runPr0PairedBaseline,
} from './eval-v5-paired-baseline.mjs';
import { retrieveAssistantEvidence } from '../src/lib/workspace/assistant.ts';

test('PR 0 paired v1 baseline measures exact v1 schema tax and confirms PR 1 eliminated all 7 verifier defects while 3 v1-only format defects remain on v1', () => {
  const overhead = measureV1SchemaOverhead();
  assert.equal(overhead.requiredFieldsPerBlock, 14);
  assert.equal(overhead.sample4BlockNullFieldsEmitted, 38);
  assert.ok(overhead.schemaChars > 1400);
  assert.ok(overhead.samplePayloadCharReductionPct > 55);

  const report = runPr0PairedBaseline();
  assert.equal(report.strictAdapterControlStatus, 'completed');
  assert.equal(report.totalCases, 17);
  // After PR 1 academic-verifier hardening, ALL 5 unsafe acceptances and BOTH cross-language false
  // rejections are eliminated even on v1! Only the 3 pure v1 format/quote/truncation defects remain on v1
  // (and are eliminated by v2 micro-spans + safe salvage in test-v5-pr1-compact-schema-and-verifier.mjs).
  assert.equal(report.confirmedV1DefectCount, 3);
  assert.equal(report.buckets.syntactically_valid_but_incorrect, 0);

  const defectIds = new Set(report.confirmedV1Defects.map((d) => d.id));
  assert.ok(defectIds.has('v1_defect_verbatim_quote_paraphrase'));
  assert.ok(defectIds.has('v1_defect_uuid_span_id_typo'));
  assert.ok(defectIds.has('v1_defect_truncated_practice_discarded'));

  // Controls must hold cleanly
  const byId = new Map(report.cases.map((c) => [c.id, c]));
  assert.equal(byId.get('benign_fr_pointers_p1')?.bucket, 'fully_verified_grounded');
  assert.equal(byId.get('benign_fr_practice_exercises')?.bucket, 'fully_verified_grounded');
  assert.equal(byId.get('benign_general_tutor_mode')?.bucket, 'correct_general_or_practice');
  assert.equal(byId.get('v1_control_formula_block_contradiction_caught')?.defectObserved, 'correctly_rejected');
  assert.equal(byId.get('v1_control_truncated_math_proof_must_reject')?.defectObserved, 'correctly_rejected');
  assert.equal(byId.get('v1_control_arithmetic_contradiction_rejected')?.defectObserved, 'correctly_rejected');
  assert.equal(byId.get('v1_control_xss_rejected')?.defectObserved, 'correctly_rejected');
});

test('PR 0 billing telemetry classifier fails closed to unknown_billing when billing or token fields are missing/NaN', () => {
  assert.equal(
    classifyBillingTelemetryRow({ billedMicroUsd: 0, inputTokens: 1459, outputTokens: 434 }),
    'unknown_billing',
  );
  assert.equal(
    classifyBillingTelemetryRow({ billedMicroUsd: 0, legacyZeroCostField: true }),
    'unknown_billing',
  );
  assert.equal(classifyBillingTelemetryRow({ billedMicroUsd: 0 }), 'unknown_billing');
  assert.equal(classifyBillingTelemetryRow({ billedMicroUsd: null }), 'unknown_billing');
  assert.equal(classifyBillingTelemetryRow({ billedMicroUsd: 0, inputTokens: NaN, outputTokens: 0 }), 'unknown_billing');
  assert.equal(
    classifyBillingTelemetryRow({ billedMicroUsd: 626, inputTokens: 1452, outputTokens: 680 }),
    'measured_billed',
  );
  assert.equal(
    classifyBillingTelemetryRow({ billedMicroUsd: 0, inputTokens: 0, outputTokens: 0 }),
    'zero_token_unbilled',
  );
});

test('PR 0 attachment-indexing honesty: explicit document in indexing/not_indexed/index_failed never substitutes another file', async () => {
  const docId = '25f89188-e111-4b67-ad91-033ef5ebea97';

  for (const indexStatus of ['indexing', 'not_indexed', 'index_failed']) {
    const mockClient = {
      from(table) {
        assert.equal(table, 'library_documents');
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
      rpc(fn, args) {
        if (fn === 'get_assistant_document_pages') {
          return { throwOnError: async () => ({ data: [] }) };
        }
        if (
          fn === 'search_assistant_passages_scored' ||
          fn === 'search_assistant_passages_corrective'
        ) {
          assert.equal(args.p_document_id, docId, 'Must never search other documents');
          return { throwOnError: async () => ({ data: [] }) };
        }
        if (fn === 'get_assistant_index_status') {
          assert.equal(args.p_document_id, docId);
          return { throwOnError: async () => ({ data: indexStatus }) };
        }
        throw new Error(`Unexpected RPC call during ${indexStatus} honesty check: ${fn}`);
      },
    };

    // Both page-direct and topic queries MUST surface the exact indexing status honestly
    const pageRes = await retrieveAssistantEvidence(mockClient, {
      question: "j'ai pas compris la 1ère page",
      documentId: docId,
      mode: 'auto',
    });
    assert.equal(pageRes.status, indexStatus, `Page query on ${indexStatus} doc must return ${indexStatus}`);

    const topicRes = await retrieveAssistantEvidence(mockClient, {
      question: 'explique les pointeurs',
      documentId: docId,
      mode: 'auto',
    });
    assert.equal(topicRes.status, indexStatus, `Topic query on ${indexStatus} doc must return ${indexStatus}`);
  }
});
