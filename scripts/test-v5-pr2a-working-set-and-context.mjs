import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  buildBoundedAskHistory,
  canonicalizeHistoryTurnText,
  createImmutableRetryPayload,
  extractCanonicalHistoryTurnText,
} from '../src/lib/ai/ask-client-contract.ts';
import {
  parseWorkingSetRpcSnapshot,
  resolveStructuredConversationContext,
  toClientWorkingSetSummary,
} from '../src/lib/ai/conversation-context-resolver.ts';
import { parseAskInput, retrieveAssistantEvidence } from '../src/lib/workspace/assistant.ts';

const DOC_A = 'a5400000-0000-4000-8000-000000000001';
const DOC_B = 'a5400000-0000-4000-8000-000000000002';
const CHAP_1 = 'a5300000-0000-4000-8000-000000000001';
const CONV_1 = 'a5600000-0000-4000-8000-000000000001';

function sha256(s) {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

test('PR 2A wire contract & parseAskInput validate conversationId, workingSetAction, and expectedWorkingSetVersion while blocking internal fields', () => {
  const retry = createImmutableRetryPayload({
    question: 'Donne-moi des exercices pour cette page',
    mode: 'auto',
    conversationId: CONV_1,
    workingSetAction: 'inherit',
    expectedWorkingSetVersion: 2,
    idempotencyKey: 'idem-pr2a-0001',
  });
  assert.equal(retry.conversationId, CONV_1);
  assert.equal(retry.workingSetAction, 'inherit');
  assert.equal(retry.expectedWorkingSetVersion, 2);

  const parsed = parseAskInput(JSON.parse(retry.serializedBody));
  assert.ok(parsed);
  assert.equal(parsed.conversationId, CONV_1);
  assert.equal(parsed.workingSetAction, 'inherit');
  assert.equal(parsed.expectedWorkingSetVersion, 2);

  // Reject invalid conversationId, invalid workingSetAction, negative version
  assert.equal(parseAskInput({ question: 'hi', conversationId: 'not-a-uuid' }), null);
  assert.equal(parseAskInput({ question: 'hi', workingSetAction: 'override' }), null);
  assert.equal(parseAskInput({ question: 'hi', expectedWorkingSetVersion: -1 }), null);

  // Client cannot smuggle server-internal workingSetPages or workingSetMultiDocumentIds
  const smuggled = parseAskInput({
    question: 'Explique',
    conversationId: CONV_1,
    workingSetPages: [1, 2],
    workingSetMultiDocumentIds: [DOC_A, DOC_B],
  });
  assert.ok(smuggled);
  assert.equal(smuggled.workingSetPages, undefined);
  assert.equal(smuggled.workingSetMultiDocumentIds, undefined);
});

test('PR 2A structured context resolver covers all 7 multilingual patterns cleanly across FR/EN/AR/Darija', () => {
  const activeWs = parseWorkingSetRpcSnapshot(
    {
      ok: true,
      exists: true,
      conversationId: CONV_1,
      workingSetVersion: 2,
      scopeKind: 'document',
      activeChapterId: null,
      documents: [
        { documentId: DOC_A, title: 'Chapitre 5 Les pointeurs', version: 'v1', sha256: '', pages: [1] },
      ],
      privacyEpoch: 0,
      invalidated: false,
    },
    CONV_1,
  );
  assert.ok(activeWs);

  // 1. Continuation (FR + EN + AR + Darija) inherits doc + page [1]
  for (const q of ['Explique mieux', 'Et pourquoi ?', 'Explain more', 'اشرح أكثر', 'fasserli akther']) {
    const r = resolveStructuredConversationContext({ question: q, workingSet: activeWs });
    assert.equal(r.pattern, 'continuation', `expected continuation for "${q}"`);
    assert.equal(r.effectiveDocumentId, DOC_A);
    assert.deepEqual(r.effectivePages, [1]);
    assert.equal(r.inheritedFromWorkingSet, true);
  }

  // 2. Practice follow-up inherits doc + page [1] + preferPracticeCue (fixes exact user screenshot bug!)
  const prac = resolveStructuredConversationContext({
    question: "donnes moi des exercices d'entrainement pour cette page",
    workingSet: activeWs,
  });
  assert.equal(prac.pattern, 'practice');
  assert.equal(prac.effectiveDocumentId, DOC_A);
  assert.deepEqual(prac.effectivePages, [1]);
  assert.equal(prac.preferPracticeCue, true);

  // 3. Page shift ("Et la page 2 ?") inherits doc and updates page to [2]
  const shift = resolveStructuredConversationContext({
    question: 'Et la page 2 ?',
    workingSet: activeWs,
  });
  assert.equal(shift.pattern, 'page_shift');
  assert.equal(shift.effectiveDocumentId, DOC_A);
  assert.deepEqual(shift.effectivePages, [2]);
  assert.deepEqual(shift.perDocumentPages?.[DOC_A], [2]);

  // 4. Cross-topic comparison retains course context + sets allowGeneralComparison
  const cmp = resolveStructuredConversationContext({
    question: 'Compare ça avec Python',
    workingSet: activeWs,
  });
  assert.equal(cmp.pattern, 'cross_topic_comparison');
  assert.equal(cmp.effectiveDocumentId, DOC_A);
  assert.deepEqual(cmp.effectivePages, [1]);
  assert.equal(cmp.allowGeneralComparison, true);

  // 5. Explicit detach ("Hors cours, explique les réseaux" / "خارج الدرس") -> General Tutor Mode
  for (const q of ['Hors cours, explique les réseaux', 'Without my course, explain TCP', 'خارج الدرس اشرح الشبكات']) {
    const det = resolveStructuredConversationContext({ question: q, workingSet: activeWs });
    assert.equal(det.pattern, 'explicit_detach_general', `expected detach for "${q}"`);
    assert.equal(det.forceGeneralDetach, true);
    assert.equal(det.effectiveDocumentId, undefined);
  }

  // 6. Profile/workspace local intent preserves local path with zero PDF overwrite
  const prof = resolveStructuredConversationContext({
    question: 'Est-ce que tu me connais ?',
    workingSet: activeWs,
    isLocalProfileOrWorkspaceIntent: true,
  });
  assert.equal(prof.pattern, 'profile_or_workspace');
  assert.equal(prof.effectiveDocumentId, undefined);

  // 7. Mixed intent ("Salut, explique la page 2") resolves cleanly to page 2 without dropping course context
  const mix = resolveStructuredConversationContext({
    question: 'Salut, explique la page 2',
    workingSet: activeWs,
  });
  assert.equal(mix.pattern, 'mixed_intent');
  assert.equal(mix.effectiveDocumentId, DOC_A);
  assert.deepEqual(mix.effectivePages, [2]);
});

test('PR 2A F04 multi-document per-document page scopes retrieve independently without global page collision', async () => {
  const multiWs = parseWorkingSetRpcSnapshot(
    {
      ok: true,
      exists: true,
      conversationId: CONV_1,
      workingSetVersion: 3,
      scopeKind: 'multi_document',
      activeChapterId: null,
      documents: [
        { documentId: DOC_A, title: 'Linear Algebra.pdf', version: 'v1', sha256: '', pages: [2] },
        { documentId: DOC_B, title: 'Analysis.pdf', version: 'v3', sha256: '', pages: [7] },
      ],
      privacyEpoch: 0,
      invalidated: false,
    },
    CONV_1,
  );
  assert.ok(multiWs);

  const resolved = resolveStructuredConversationContext({
    question: 'Explique mieux',
    workingSet: multiWs,
  });
  assert.deepEqual(resolved.effectiveMultiDocumentIds, [DOC_A, DOC_B]);
  assert.deepEqual(resolved.perDocumentPages?.[DOC_A], [2]);
  assert.deepEqual(resolved.perDocumentPages?.[DOC_B], [7]);

  // Verify retrieveAssistantEvidence requests page [2] from DOC_A and page [7] from DOC_B!
  const calledRpcArgs = [];
  const mockClient = {
    rpc: (fn, args) => {
      calledRpcArgs.push({ fn, args });
      if (fn === 'get_assistant_document_pages') {
        const docId = args.p_document_id;
        const pg = args.p_pages[0];
        return {
          throwOnError: async () => ({
            data: [
              {
                document_id: docId,
                title: docId === DOC_A ? 'Linear Algebra.pdf' : 'Analysis.pdf',
                page_number: pg,
                passage_number: 1,
                passage: `Content for ${docId} page ${pg}`,
                mime_type: 'application/pdf',
                extraction_method: 'pdf_text',
                storage_version: 'v1',
                page_total_passages: 1,
                document_max_page: 10,
              },
            ],
          }),
        };
      }
      if (fn === 'get_assistant_document_provenance') {
        return { throwOnError: async () => ({ data: [] }) };
      }
      return { throwOnError: async () => ({ data: [] }) };
    },
  };

  const res = await retrieveAssistantEvidence(mockClient, {
    question: 'Explique mieux',
    mode: 'auto',
    documentId: DOC_A,
    workingSetMultiDocumentIds: [DOC_A, DOC_B],
    workingSetPerDocumentPages: resolved.perDocumentPages,
  });
  assert.equal(res.status, 'evidence');
  assert.equal(res.citations.length, 2);
  assert.equal(res.citations[0].documentId, DOC_A);
  assert.equal(res.citations[0].page, 2);
  assert.equal(res.citations[1].documentId, DOC_B);
  assert.equal(res.citations[1].page, 7);

  const pageCalls = calledRpcArgs.filter((c) => c.fn === 'get_assistant_document_pages');
  assert.equal(pageCalls.length, 2);
  assert.deepEqual(pageCalls[0].args.p_pages, [2]);
  assert.deepEqual(pageCalls[1].args.p_pages, [7]);
});

test('PR 2A F05 canonical history snippet hashing matches client buildBoundedAskHistory byte-for-byte', () => {
  const assistantMsg = {
    sender: 'assistant',
    text: '',
    generation: {
      mode: 'generated',
      blocks: [
        { type: 'text_block', text: 'Un pointeur   stocke une adresse mémoire.' },
        { type: 'formula_block', latex: 'p = \\&x' },
      ],
    },
  };
  const userMsg = {
    sender: 'user',
    text: "  J'ai pas compris   la 1ère page  ",
  };

  const clientHistory = buildBoundedAskHistory([userMsg, assistantMsg], {
    question: 'Donne-moi des exercices',
    mode: 'auto',
    conversationId: CONV_1,
  });
  assert.equal(clientHistory.length, 2);

  // Server computes canonical snippet at end of Turn 1 and hashes it -> MUST equal client Turn 2 hash!
  const serverUserHash = sha256(canonicalizeHistoryTurnText(userMsg.text));
  const serverAssistantHash = sha256(extractCanonicalHistoryTurnText(assistantMsg));
  const turn2UserHash = sha256(canonicalizeHistoryTurnText(clientHistory[0].content));
  const turn2AssistantHash = sha256(canonicalizeHistoryTurnText(clientHistory[1].content));

  assert.equal(turn2UserHash, serverUserHash);
  assert.equal(turn2AssistantHash, serverAssistantHash);

  // Client summary preserves invalidated flag cleanly
  const invalidatedSummary = toClientWorkingSetSummary(
    parseWorkingSetRpcSnapshot(
      {
        ok: true,
        exists: true,
        conversationId: CONV_1,
        workingSetVersion: 4,
        scopeKind: 'none',
        activeChapterId: null,
        documents: [],
        privacyEpoch: 1,
        invalidated: true,
      },
      CONV_1,
    ),
  );
  assert.equal(invalidatedSummary.invalidated, true);
  assert.equal(invalidatedSummary.version, 4);
  assert.equal(invalidatedSummary.scopeKind, 'none');

  // Chapter scope resolves cleanly
  const chapWs = parseWorkingSetRpcSnapshot(
    {
      ok: true,
      exists: true,
      conversationId: CONV_1,
      workingSetVersion: 1,
      scopeKind: 'chapter',
      activeChapterId: CHAP_1,
      documents: [{ documentId: DOC_A, title: 'Chap 5', version: 'v1', sha256: '', pages: [1] }],
      privacyEpoch: 0,
      invalidated: false,
    },
    CONV_1,
  );
  const chapRes = resolveStructuredConversationContext({ question: 'Explique mieux', workingSet: chapWs });
  assert.equal(chapRes.effectiveChapterId, CHAP_1);
  assert.equal(chapRes.effectiveDocumentId, DOC_A);
  assert.deepEqual(chapRes.effectivePages, [1]);
});

test('PR 2A review regressions: explicit detach beats stale docId, fresh_turn avoids multi-doc page lock, & multi-doc diagnostics + lazy embed', async () => {
  const multiWs = parseWorkingSetRpcSnapshot(
    {
      ok: true,
      exists: true,
      conversationId: CONV_1,
      workingSetVersion: 3,
      scopeKind: 'multi_document',
      activeChapterId: null,
      documents: [
        { documentId: DOC_A, title: 'Linear Algebra.pdf', version: 'v1', sha256: '', pages: [2] },
        { documentId: DOC_B, title: 'Analysis.pdf', version: 'v3', sha256: '', pages: [7] },
      ],
      privacyEpoch: 0,
      invalidated: false,
    },
    CONV_1,
  );

  // 1. explicitAction='detach' wins even if stale explicitDocumentId is present
  const det = resolveStructuredConversationContext({
    question: 'Explique les réseaux',
    explicitDocumentId: DOC_A,
    explicitAction: 'detach',
    workingSet: multiWs,
  });
  assert.equal(det.pattern, 'explicit_detach_general');
  assert.equal(det.forceGeneralDetach, true);
  assert.equal(det.effectiveDocumentId, undefined);

  // 2. fresh_turn in multi_document omits perDocumentPages so conceptual queries aren't stuck on old pages
  const freshMulti = resolveStructuredConversationContext({
    question: 'Explique le théorème de convergence dominée',
    workingSet: multiWs,
  });
  assert.equal(freshMulti.pattern, 'fresh_turn');
  assert.deepEqual(freshMulti.effectiveMultiDocumentIds, [DOC_A, DOC_B]);
  assert.equal(freshMulti.perDocumentPages, undefined);

  // 3. Multi-doc retrieval preserves invalidPageReference & pageRangeTooWide and skips embed() when page-direct!
  let embedCalls = 0;
  const stubClient = {
    rpc: (fn, args) => {
      if (fn === 'get_assistant_document_pages') {
        return {
          throwOnError: async () => ({
            data: [
              {
                document_id: args.p_document_id,
                title: 'Doc',
                page_number: args.p_pages[0],
                passage_number: 1,
                passage: 'Text',
                mime_type: 'application/pdf',
                extraction_method: 'pdf_text',
                storage_version: 'v1',
                page_total_passages: 1,
                document_max_page: 10,
              },
            ],
          }),
        };
      }
      return { throwOnError: async () => ({ data: [] }) };
    },
  };

  const invalidRes = await retrieveAssistantEvidence(
    stubClient,
    {
      question: 'Explique la page 0',
      mode: 'auto',
      workingSetMultiDocumentIds: [DOC_A, DOC_B],
      workingSetPerDocumentPages: { [DOC_A]: [2], [DOC_B]: [7] },
    },
    async () => {
      embedCalls += 1;
      return '[0.1]';
    },
  );
  assert.equal(invalidRes.status, 'no_evidence');
  assert.equal(invalidRes.invalidPageReference, true);
  assert.equal(embedCalls, 0);

  const wideRes = await retrieveAssistantEvidence(stubClient, {
    question: 'Explique les pages 1 à 8',
    mode: 'auto',
    workingSetMultiDocumentIds: [DOC_A, DOC_B],
  });
  assert.equal(wideRes.status, 'no_evidence');
  assert.equal(wideRes.pageRangeTooWide?.requestedCount, 8);

  const directMulti = await retrieveAssistantEvidence(
    stubClient,
    {
      question: 'Explique mieux',
      mode: 'auto',
      workingSetMultiDocumentIds: [DOC_A, DOC_B],
      workingSetPerDocumentPages: { [DOC_A]: [2], [DOC_B]: [7] },
    },
    async () => {
      embedCalls += 1;
      return '[0.1]';
    },
  );
  assert.equal(directMulti.status, 'evidence');
  assert.equal(embedCalls, 0, 'lazy embed must NOT run when all multi-doc scopes use direct page retrieval');
});
