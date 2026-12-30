import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  reconcileComposerSourceWithWorkingSet,
  resolveComposerWorkingSetAction,
} from '../src/lib/ai/ask-client-contract.ts';
import {
  isDistinctTopicFromAvailableDoc,
  parseWorkingSetRpcSnapshot,
  resolveStructuredConversationContext,
} from '../src/lib/ai/conversation-context-resolver.ts';
import {
  checkStaleWorkingSetPrecondition,
  commitTurnWorkingSetAndFocus,
  resolveTurnPlan,
} from '../src/lib/ai/turn-orchestrator.ts';

const DOC_CHAP5 = 'b6400000-0000-4000-8000-000000000001';
const DOC_CHAP6 = 'b6400000-0000-4000-8000-000000000002';
const CONV_ID = 'b6600000-0000-4000-8000-000000000001';
const TURN_1 = 'b6700000-0000-4000-8000-000000000001';

test('v6 PR 1: resolveComposerWorkingSetAction separates explicit attach, retained inherit, and explicit detach', () => {
  // Explicit attach on turn 1 -> 'attach'
  assert.equal(
    resolveComposerWorkingSetAction({
      isExplicitDetach: false,
      hasScope: true,
      isExplicitAttachOnTurn: true,
      isNewConversationWithScope: false,
    }),
    'attach',
  );
  // Retained composer chip on turn 2 -> 'inherit' (NEVER 'attach'!)
  assert.equal(
    resolveComposerWorkingSetAction({
      isExplicitDetach: false,
      hasScope: true,
      isExplicitAttachOnTurn: false,
      isNewConversationWithScope: false,
    }),
    'inherit',
  );
  // New conversation started with a draft attached source -> 'attach'
  assert.equal(
    resolveComposerWorkingSetAction({
      isExplicitDetach: false,
      hasScope: true,
      isExplicitAttachOnTurn: false,
      isNewConversationWithScope: true,
    }),
    'attach',
  );
  // Explicit detach always wins
  assert.equal(
    resolveComposerWorkingSetAction({
      isExplicitDetach: true,
      hasScope: true,
      isExplicitAttachOnTurn: true,
      isNewConversationWithScope: true,
    }),
    'detach',
  );
});

test('v6 PR 1: resolveTurnPlan routes greetings/profile independent of sticky chip, releases unrelated sticky chip on topic_shift, and clarifies vague follow-up after calendar', () => {
  const chap6Ws = parseWorkingSetRpcSnapshot(
    {
      ok: true,
      exists: true,
      conversationId: CONV_ID,
      workingSetVersion: 2,
      scopeKind: 'document',
      activeChapterId: null,
      documents: [
        {
          documentId: DOC_CHAP6,
          title: 'Chapitre 6 Les chaines de caracteres',
          version: 'v1',
          sha256: '',
          pages: [4],
        },
      ],
      privacyEpoch: 0,
      invalidated: false,
      lastFocusDomain: 'course',
      pendingClarificationKind: null,
      activeTopicRef: 'Chapitre 6 Les chaines de caracteres',
    },
    CONV_ID,
  );
  assert.ok(chap6Ws);

  // 1. Greeting & profile with sticky PDF chip still route locally!
  const hiPlan = resolveTurnPlan({
    question: 'hi',
    explicitDocumentId: DOC_CHAP6,
    explicitDocumentTitle: 'Chapitre 6 Les chaines de caracteres',
    explicitAction: 'inherit',
    workingSet: chap6Ws,
  });
  assert.equal(hiPlan.legacyRouteIntent, 'greeting');
  assert.equal(hiPlan.intent, 'chat');

  const profilePlan = resolveTurnPlan({
    question: 'tu me connais ?',
    explicitDocumentId: DOC_CHAP6,
    explicitDocumentTitle: 'Chapitre 6 Les chaines de caracteres',
    explicitAction: 'inherit',
    workingSet: chap6Ws,
  });
  assert.equal(profilePlan.legacyRouteIntent, 'profile_self_query');
  assert.equal(profilePlan.intent, 'chat');

  // 2. Topic shift on retained chip releases Chapitre 6 lock so auto-discovery can match Chapitre 5!
  assert.equal(
    isDistinctTopicFromAvailableDoc("j'ai pas compris les pointeurs", 'Chapitre 6 Les chaines de caracteres'),
    true,
  );
  assert.equal(
    isDistinctTopicFromAvailableDoc("j'ai pas compris les chaines de caracteres", 'Chapitre 6 Les chaines de caracteres'),
    false,
  );
  const topicShiftPlan = resolveTurnPlan({
    question: "j'ai pas compris les pointeurs",
    explicitDocumentId: DOC_CHAP6,
    explicitDocumentTitle: 'Chapitre 6 Les chaines de caracteres',
    explicitAction: 'inherit',
    workingSet: chap6Ws,
  });
  assert.equal(topicShiftPlan.contextResolution.pattern, 'topic_shift');
  assert.equal(topicShiftPlan.contextResolution.effectiveDocumentId, undefined);
  assert.equal(topicShiftPlan.contextResolution.availableDocumentId, DOC_CHAP6);

  // 3. Explicit user attach on THIS turn STILL binds to Chapitre 6 even if topic differs!
  const explicitAttachPlan = resolveTurnPlan({
    question: "j'ai pas compris les pointeurs",
    explicitDocumentId: DOC_CHAP6,
    explicitDocumentTitle: 'Chapitre 6 Les chaines de caracteres',
    explicitAction: 'attach',
    workingSet: chap6Ws,
  });
  assert.equal(explicitAttachPlan.contextResolution.pattern, 'explicit_attach');
  assert.equal(explicitAttachPlan.contextResolution.effectiveDocumentId, DOC_CHAP6);

  // 4. Vague follow-up ("pas compris") right after calendar focus clarifies concisely instead of jumping to Chapitre 6!
  const afterCalendarWs = parseWorkingSetRpcSnapshot(
    {
      ok: true,
      exists: true,
      conversationId: CONV_ID,
      workingSetVersion: 3,
      scopeKind: 'document',
      activeChapterId: null,
      documents: [
        {
          documentId: DOC_CHAP6,
          title: 'Chapitre 6 Les chaines de caracteres',
          version: 'v1',
          sha256: '',
          pages: [4],
        },
      ],
      privacyEpoch: 0,
      invalidated: false,
      lastFocusDomain: 'calendar',
      pendingClarificationKind: null,
      activeTopicRef: 'Chapitre 6 Les chaines de caracteres',
    },
    CONV_ID,
  );
  const clarifyPlan = resolveTurnPlan({
    question: 'pas compris',
    explicitDocumentId: DOC_CHAP6,
    explicitDocumentTitle: 'Chapitre 6 Les chaines de caracteres',
    explicitAction: 'inherit',
    workingSet: afterCalendarWs,
  });
  assert.equal(clarifyPlan.intent, 'clarify');
  assert.equal(clarifyPlan.clarification, 'ambiguous_reference');
  assert.equal(clarifyPlan.contextResolution.effectiveDocumentId, undefined);
  assert.match(clarifyPlan.clarificationReply ?? '', /emploi du temps/i);
  assert.match(clarifyPlan.clarificationReply ?? '', /Chapitre 6/i);

  // 5. Explicit page ask right after calendar focus STILL opens the requested page cleanly!
  const explicitPageAfterCalendar = resolveTurnPlan({
    question: 'Explique la page 2',
    explicitDocumentId: DOC_CHAP6,
    explicitDocumentTitle: 'Chapitre 6 Les chaines de caracteres',
    explicitAction: 'inherit',
    workingSet: afterCalendarWs,
  });
  assert.equal(explicitPageAfterCalendar.intent, 'teach');
  assert.equal(explicitPageAfterCalendar.contextResolution.effectiveDocumentId, DOC_CHAP6);
  assert.deepEqual(explicitPageAfterCalendar.contextResolution.effectivePages, [2]);
});

test('v6 PR 1: multi-tab CAS stale precondition blocks paid work and commitTurnWorkingSetAndFocus reloads fresh state on version_conflict', async () => {
  const serverWs = parseWorkingSetRpcSnapshot(
    {
      ok: true,
      exists: true,
      conversationId: CONV_ID,
      workingSetVersion: 5,
      scopeKind: 'document',
      activeChapterId: null,
      documents: [{ documentId: DOC_CHAP5, title: 'Chapitre 5 Les pointeurs', version: 'v2', sha256: '', pages: [1] }],
      privacyEpoch: 0,
      invalidated: false,
      lastFocusDomain: 'course',
    },
    CONV_ID,
  );

  // Stale tab with expectedWorkingSetVersion=3 attempting explicit attach -> blocked BEFORE paid work!
  const stale = checkStaleWorkingSetPrecondition({
    conversationId: CONV_ID,
    workingSetAction: 'attach',
    expectedWorkingSetVersion: 3,
    serverWorkingSet: serverWs,
  });
  assert.equal(stale.stale, true);
  assert.equal(stale.currentVersion, 5);
  assert.equal(stale.currentSummary?.documents[0]?.documentId, DOC_CHAP5);

  // Matching version passes
  const fresh = checkStaleWorkingSetPrecondition({
    conversationId: CONV_ID,
    workingSetAction: 'attach',
    expectedWorkingSetVersion: 5,
    serverWorkingSet: serverWs,
  });
  assert.equal(fresh.stale, false);

  // CAS version_conflict during commit MUST reload authoritative server state (NEVER merge new version onto stale fallback!)
  const staleFallback = parseWorkingSetRpcSnapshot(
    {
      ok: true,
      exists: true,
      conversationId: CONV_ID,
      workingSetVersion: 3,
      scopeKind: 'document',
      activeChapterId: null,
      documents: [{ documentId: DOC_CHAP6, title: 'STALE CHAP 6', version: 'v1', sha256: '', pages: [4] }],
      privacyEpoch: 0,
      invalidated: false,
      lastFocusDomain: 'course',
    },
    CONV_ID,
  );
  const rpcCalls = [];
  const conflictClient = {
    rpc: async (fn, args) => {
      rpcCalls.push({ fn, args });
      if (fn === 'upsert_assistant_conversation_working_set_v2') {
        return { data: { ok: false, error: 'version_conflict', currentVersion: 5 }, error: null };
      }
      if (fn === 'get_assistant_conversation_working_set') {
        return {
          data: {
            ok: true,
            exists: true,
            conversationId: CONV_ID,
            workingSetVersion: 5,
            scopeKind: 'document',
            activeChapterId: null,
            documents: [{ documentId: DOC_CHAP5, title: 'Chapitre 5 Les pointeurs', version: 'v2', sha256: '', pages: [1] }],
            privacyEpoch: 0,
            invalidated: false,
            lastFocusDomain: 'calendar',
          },
          error: null,
        };
      }
      return { data: null, error: { message: 'unexpected rpc' } };
    },
  };

  const committed = await commitTurnWorkingSetAndFocus({
    client: conflictClient,
    conversationId: CONV_ID,
    expectedVersion: 3,
    preserveScope: true,
    lastTurnId: TURN_1,
    lastFocusDomain: 'calendar',
    fallbackSnapshot: staleFallback,
  });
  assert.equal(committed.conflicted, true);
  assert.equal(committed.summary?.version, 5);
  assert.equal(
    committed.summary?.documents[0]?.documentId,
    DOC_CHAP5,
    'CAS conflict MUST return reloaded authoritative DOC_CHAP5, NEVER stale fallback DOC_CHAP6!',
  );
  assert.deepEqual(
    rpcCalls.map((c) => c.fn),
    ['upsert_assistant_conversation_working_set_v2', 'get_assistant_conversation_working_set'],
  );

  // Rolling-deploy fallback: when v2 RPC is missing (42883), scope write falls back cleanly to v1!
  const v1Calls = [];
  const rollingClient = {
    rpc: async (fn, args) => {
      v1Calls.push(fn);
      if (fn === 'upsert_assistant_conversation_working_set_v2') {
        return { data: null, error: { code: '42883', message: 'function does not exist' } };
      }
      return {
        data: {
          ok: true,
          exists: true,
          conversationId: CONV_ID,
          workingSetVersion: 4,
          scopeKind: 'none',
          activeChapterId: null,
          documents: [],
          privacyEpoch: 0,
        },
        error: null,
      };
    },
  };
  const fallbackCommit = await commitTurnWorkingSetAndFocus({
    client: rollingClient,
    conversationId: CONV_ID,
    expectedVersion: 3,
    preserveScope: false,
    scopeKind: 'none',
    documents: [],
    lastTurnId: TURN_1,
    lastFocusDomain: 'none',
    fallbackSnapshot: staleFallback,
  });
  assert.equal(fallbackCommit.conflicted, false);
  assert.equal(fallbackCommit.summary?.version, 4);
  assert.deepEqual(v1Calls, [
    'upsert_assistant_conversation_working_set_v2',
    'upsert_assistant_conversation_working_set',
  ]);
});

test('v6 PR 1 security invariants in ask/route.ts: no-conversationId F05 bypass removed, transitive history docs fenced, failed turns preserve focus', () => {
  const routeSrc = readFileSync(new URL('../src/app/api/assistant/ask/route.ts', import.meta.url), 'utf8');
  assert.equal(
    routeSrc.includes('filterTrustedProviderHistory'),
    false,
    'ask/route.ts MUST NOT fall back to client-trusted filterTrustedProviderHistory when conversationId is absent (F05 closure)',
  );
  assert.ok(
    routeSrc.includes('allowedSourceDocuments') && routeSrc.includes('manifestCitationsForFence'),
    'ask/route.ts must bind transitive history allowedSourceDocuments into Fence 1/2 manifest checks',
  );
  assert.ok(
    routeSrc.includes('checkStaleWorkingSetPrecondition') && routeSrc.includes('commitTurnWorkingSetAndFocus'),
    'ask/route.ts must enforce stale CAS precondition and unified working-set/focus commit',
  );
  assert.ok(
    routeSrc.includes('finalizeLocalTurn'),
    'ask/route.ts must route all local turns through unified finalizeLocalTurn lifecycle',
  );

  // Also ensure direct unit behavior for detached general follow-up stays clean
  const det = resolveStructuredConversationContext({
    question: 'Hors cours, explique les réseaux',
    explicitDocumentId: DOC_CHAP6,
    explicitAction: 'inherit',
  });
  assert.equal(det.forceGeneralDetach, true);
  assert.equal(det.effectiveDocumentId, undefined);
});

test('v6 PR 1 review regressions: composer source sync, structural in-doc follow-ups, general/profile focus continuity, and tuple-dedup + <=8 cap', () => {
  const doc6Source = { id: DOC_CHAP6, kind: 'document', name: 'Chapitre 6 Les chaines de caracteres' };

  // P1-2: Explicit text detach ("Hors cours") / "Ask generally" -> server returns scopeKind='none' -> composer clears chip!
  assert.equal(
    reconcileComposerSourceWithWorkingSet(doc6Source, {
      scopeKind: 'none',
      documents: [],
    }),
    undefined,
  );
  // P1-2: Topic shift / stale-tab sync (Doc 6 -> Doc 5) -> composer updates chip to authoritative Doc 5!
  const syncedToDoc5 = reconcileComposerSourceWithWorkingSet(doc6Source, {
    scopeKind: 'document',
    documents: [{ documentId: DOC_CHAP5, title: 'Chapitre 5 Les pointeurs' }],
  });
  assert.deepEqual(syncedToDoc5, {
    id: DOC_CHAP5,
    kind: 'document',
    name: 'Chapitre 5 Les pointeurs',
  });
  // P1-2: Invalidation clears chip immediately
  assert.equal(
    reconcileComposerSourceWithWorkingSet(doc6Source, {
      scopeKind: 'document',
      documents: [{ documentId: DOC_CHAP6, title: 'Chapitre 6' }],
      invalidated: true,
    }),
    undefined,
  );

  // P1-2: On 'inherit', authoritative server working set (Doc 5) beats stale client explicitDocumentId (Doc 6)!
  const wsDoc5 = parseWorkingSetRpcSnapshot(
    {
      ok: true,
      exists: true,
      conversationId: CONV_ID,
      workingSetVersion: 4,
      scopeKind: 'document',
      activeChapterId: null,
      documents: [{ documentId: DOC_CHAP5, title: 'Chapitre 5 Les pointeurs', version: 'v1', sha256: '', pages: [1] }],
      privacyEpoch: 0,
      invalidated: false,
      lastFocusDomain: 'course',
    },
    CONV_ID,
  );
  const inheritAfterShift = resolveStructuredConversationContext({
    question: 'Explique mieux',
    explicitDocumentId: DOC_CHAP6,
    explicitAction: 'inherit',
    workingSet: wsDoc5,
  });
  assert.equal(inheritAfterShift.effectiveDocumentId, DOC_CHAP5, 'authoritative server Doc 5 must override stale client Doc 6 on inherit');

  // P1-3: Structural in-doc follow-ups stay bound to the retained PDF (no false-positive topic_shift!)
  const wsAlgebre = parseWorkingSetRpcSnapshot(
    {
      ok: true,
      exists: true,
      conversationId: CONV_ID,
      workingSetVersion: 2,
      scopeKind: 'document',
      activeChapterId: null,
      documents: [{ documentId: DOC_CHAP6, title: 'Algebre S2', version: 'v1', sha256: '', pages: [3] }],
      privacyEpoch: 0,
      invalidated: false,
      lastFocusDomain: 'course',
    },
    CONV_ID,
  );
  for (const inDocPrompt of [
    'Explique mieux le théorème',
    'Explique la démonstration',
    'Aide-moi avec la question 2',
  ]) {
    const res = resolveStructuredConversationContext({
      question: inDocPrompt,
      explicitDocumentId: DOC_CHAP6,
      explicitDocumentTitle: 'Algebre S2',
      explicitAction: 'inherit',
      workingSet: wsAlgebre,
    });
    assert.notEqual(res.pattern, 'topic_shift', `in-doc prompt "${inDocPrompt}" must not falsely trigger topic_shift`);
    assert.equal(res.effectiveDocumentId, DOC_CHAP6, `in-doc prompt "${inDocPrompt}" must stay bound to active doc`);
  }

  // P2-1: Follow-ups after general focus stay general instead of jumping back to preserved PDF!
  const afterGeneralWs = parseWorkingSetRpcSnapshot(
    {
      ok: true,
      exists: true,
      conversationId: CONV_ID,
      workingSetVersion: 3,
      scopeKind: 'document',
      activeChapterId: null,
      documents: [{ documentId: DOC_CHAP6, title: 'Chapitre 6 Les chaines de caracteres', version: 'v1', sha256: '', pages: [4] }],
      privacyEpoch: 0,
      invalidated: false,
      lastFocusDomain: 'general',
    },
    CONV_ID,
  );
  for (const genFollowUp of ['Explique mieux', 'Donne-moi un exemple', 'pas compris']) {
    const res = resolveTurnPlan({
      question: genFollowUp,
      explicitDocumentId: DOC_CHAP6,
      explicitAction: 'inherit',
      workingSet: afterGeneralWs,
    });
    assert.equal(
      res.contextResolution.effectiveDocumentId,
      undefined,
      `follow-up "${genFollowUp}" after general focus must NOT silently jump back to preserved PDF`,
    );
  }

  // P2-1: Short vague follow-up ("pourquoi ?") after profile focus clarifies instead of jumping to preserved PDF!
  const afterProfileWs = parseWorkingSetRpcSnapshot(
    {
      ok: true,
      exists: true,
      conversationId: CONV_ID,
      workingSetVersion: 3,
      scopeKind: 'document',
      activeChapterId: null,
      documents: [{ documentId: DOC_CHAP6, title: 'Chapitre 6 Les chaines de caracteres', version: 'v1', sha256: '', pages: [4] }],
      privacyEpoch: 0,
      invalidated: false,
      lastFocusDomain: 'profile',
    },
    CONV_ID,
  );
  const profileFollowUp = resolveTurnPlan({
    question: 'pourquoi ?',
    explicitDocumentId: DOC_CHAP6,
    explicitAction: 'inherit',
    workingSet: afterProfileWs,
  });
  assert.equal(profileFollowUp.intent, 'clarify');
  assert.equal(profileFollowUp.contextResolution.effectiveDocumentId, undefined);

  // P2-2: Verify ask/route.ts deduplicates Fence 1/2 by (documentId|version|sha256) tuple and caps provDocs at 8
  const routeSrc = readFileSync(new URL('../src/app/api/assistant/ask/route.ts', import.meta.url), 'utf8');
  assert.ok(routeSrc.includes('seenTuples') && routeSrc.includes('tupleKey'), 'verifyCompleteInputManifest must dedup by (docId, version, sha256) tuple');
  assert.ok(routeSrc.includes('.slice(0, 8)'), 'provDocs must respect SQL <= 8 cap cleanly');
});
