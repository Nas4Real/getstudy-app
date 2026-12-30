import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WorkspaceReadError,
  loadWorkspaceReadSnapshot,
  parseWorkspaceReadQuery,
} from '../src/lib/ai/workspace-context.ts';
import { resolveStructuredConversationContext } from '../src/lib/ai/conversation-context-resolver.ts';
import { retrieveAssistantEvidence } from '../src/lib/workspace/assistant.ts';
import { compileTutorPrompt } from '../src/lib/ai/tutor-context.ts';
import { decideDiscoveryOutcome } from '../src/lib/ai/document-discovery.ts';
import {
  SYNTHETIC_CLOCK_ISO,
  SYNTHETIC_TIMEZONE,
  SYNTHETIC_DOC_IDS,
  SYNTHETIC_DOCUMENTS,
} from './eval-v6-pr0-conversation-fixtures.mjs';
import { makeSyntheticWorkspaceClient } from './eval-v6-pr0-conversation-baseline.mjs';

test('v6 PR 3: parseWorkspaceReadQuery distinguishes class vs exam vs revision, singular next limit=1, overdue, and DST-safe local bounds', () => {
  const fixedNow = new Date(SYNTHETIC_CLOCK_ISO);

  // 1. Singular next class (FR / EN / AR / Darija) -> kind='university', limit=1
  for (const q of [
    'quand ma seance suivante en classe ?',
    'What is my next class?',
    'متى حصتي القادمة؟',
    'waqtech el 7essa el jeya ?',
  ]) {
    const parsed = parseWorkspaceReadQuery(q, { readKind: 'schedule', timeZone: SYNTHETIC_TIMEZONE, now: fixedNow });
    assert.equal(parsed.domain, 'schedule');
    assert.equal(parsed.eventKindFilter, 'university', `"${q}" must filter kind=university`);
    assert.equal(parsed.isSingularNext, true, `"${q}" must be singular next`);
    assert.equal(parsed.resultLimit, 1, `"${q}" must cap resultLimit to 1`);
  }

  // 2. Singular next exam -> kind='exam', limit=1
  const nextExam = parseWorkspaceReadQuery('Quand est mon prochain examen ?', {
    readKind: 'exams',
    timeZone: SYNTHETIC_TIMEZONE,
    now: fixedNow,
  });
  assert.equal(nextExam.eventKindFilter, 'exam');
  assert.equal(nextExam.isSingularNext, true);
  assert.equal(nextExam.resultLimit, 1);

  // 3. Plural upcoming exams -> kind='exam', limit=8
  const examsList = parseWorkspaceReadQuery('Quels sont mes prochains examens ?', {
    readKind: 'exams',
    timeZone: SYNTHETIC_TIMEZONE,
    now: fixedNow,
  });
  assert.equal(examsList.eventKindFilter, 'exam');
  assert.equal(examsList.isSingularNext, false);
  assert.equal(examsList.resultLimit, 8);

  // 4. Tomorrow schedule in DST timezone (Europe/Paris spring-forward eve 2026-03-28 -> 2026-03-29)
  const dstEve = new Date('2026-03-28T10:00:00.000Z');
  const dstTomorrow = parseWorkspaceReadQuery("Qu'est-ce que j'ai demain ?", {
    readKind: 'schedule',
    timeZone: 'Europe/Paris',
    now: dstEve,
  });
  assert.equal(dstTomorrow.temporalWindow, 'tomorrow');
  assert.equal(dstTomorrow.eventsStartIso, '2026-03-28T23:00:00Z'); // 2026-03-29 00:00 CET (+01:00)
  // End of 2026-03-29 in Paris is 2026-03-30 00:00 CEST (+02:00) minus 1 ms = 2026-03-29T21:59:59.999Z (23h DST day!)
  assert.equal(dstTomorrow.eventsEndIso, '2026-03-29T21:59:59.999Z');

  // 5. Overdue tasks query
  const overdue = parseWorkspaceReadQuery('Quels devoirs sont en retard ?', {
    readKind: 'tasks',
    timeZone: SYNTHETIC_TIMEZONE,
    now: fixedNow,
  });
  assert.equal(overdue.domain, 'tasks');
  assert.equal(overdue.overdueOnly, true);
});

test('v6 PR 3: loadWorkspaceReadSnapshot fixes replay-06 (class vs exam), replay-07 (DB error never masked), overdue & subject filters before limit', async () => {
  const fixedNow = new Date(SYNTHETIC_CLOCK_ISO);
  const client = makeSyntheticWorkspaceClient({ referenceNowMs: fixedNow.getTime() });

  // 1. replay-06: next class returns ONLY ev-class-dec30 (14:30), NOT ev-exam-dec30 (09:00)
  const nextClass = await loadWorkspaceReadSnapshot(client, 'quand ma seance suivante en classe ?', 'fr', {
    readKind: 'schedule',
    timeZone: SYNTHETIC_TIMEZONE,
    now: fixedNow,
  });
  assert.equal(nextClass.items.length, 1);
  assert.equal(nextClass.items[0]?.id, 'event:ev-class-dec30');
  assert.equal(nextClass.items[0]?.badge, 'Class');
  assert.match(nextClass.summary, /Fermi-Dirac/i);

  // 2. Subject filter applied BEFORE limit: asking for next Probabilités class returns ev-td-dec31
  const probaClass = await loadWorkspaceReadSnapshot(
    client,
    'Quand est mon prochain cours de probabilités ?',
    'fr',
    { readKind: 'schedule', timeZone: SYNTHETIC_TIMEZONE, now: fixedNow },
  );
  assert.equal(probaClass.items.length, 1);
  assert.equal(probaClass.items[0]?.id, 'event:ev-td-dec31');

  // 3. Overdue tasks filter applied BEFORE limit: returns only task-1 (due 2026-12-28 < 2026-12-29), excludes task-2 (due 2026-12-31)
  const overdueTasks = await loadWorkspaceReadSnapshot(client, 'Quels devoirs sont en retard ?', 'fr', {
    readKind: 'tasks',
    timeZone: SYNTHETIC_TIMEZONE,
    now: fixedNow,
  });
  assert.equal(overdueTasks.items.length, 1);
  assert.equal(overdueTasks.items[0]?.id, 'task:task-1');
  assert.match(overdueTasks.title, /en retard/i);

  // 4. replay-07: Calendar DB error throws WorkspaceReadError (NEVER masked as "Aucune séance prévue"!)
  const brokenCalendarClient = makeSyntheticWorkspaceClient({
    referenceNowMs: fixedNow.getTime(),
    injectCalendarDbError: true,
  });
  await assert.rejects(
    () =>
      loadWorkspaceReadSnapshot(brokenCalendarClient, 'quand ma seance suivante en classe ?', 'fr', {
        readKind: 'schedule',
        timeZone: SYNTHETIC_TIMEZONE,
        now: fixedNow,
      }),
    (err) => err instanceof WorkspaceReadError && err.code === 'workspace_read_failed',
  );

  // 5. Subjects DB error ALSO throws WorkspaceReadError
  const brokenSubjectsClient = {
    from: () => ({
      select: () => Promise.resolve({ data: null, error: { code: '57014', message: 'timeout' } }),
    }),
  };
  await assert.rejects(
    () => loadWorkspaceReadSnapshot(brokenSubjectsClient, 'mes tâches', 'fr', { readKind: 'tasks', now: fixedNow }),
    (err) => err instanceof WorkspaceReadError && err.code === 'workspace_read_failed',
  );
});

test('v6 PR 3: vague attached-document orientation ("pas compris") uses Page 1 + honest disclosure, preserves indexing status, and never substitutes wrong chapter', async () => {
  // 1. smoke-10: explicit attach + "pas compris" -> effectivePages=[1] + isDocumentOrientationOverview=true
  const docId = SYNTHETIC_DOC_IDS.chap6Strings;
  const ctx = resolveStructuredConversationContext({
    question: 'pas compris',
    explicitDocumentId: docId,
    explicitDocumentTitle: SYNTHETIC_DOCUMENTS[docId].title,
    explicitAction: 'attach',
    workingSet: null,
  });
  assert.equal(ctx.effectiveDocumentId, docId);
  assert.deepEqual(ctx.effectivePages, [1]);
  assert.equal(ctx.isDocumentOrientationOverview, true);

  // 2. Prompt compiler injects explicit Page 1 orientation disclosure cue (never pretends Page 1 is the whole PDF)
  const compiled = compileTutorPrompt({
    question: 'pas compris',
    skillId: 'course_explainer_v1',
    groundingMode: 'course_grounded',
    preferences: { language: 'fr', depth: 'standard', courseFirst: true },
    evidence: [],
    turnIntentCue: 'document_overview_page1',
    maxTotalChars: 12_000,
  });
  assert.ok(
    compiled.sections.some((s) => s.content.includes('Page 1 rather than the entire document')),
    'document_overview_page1 cue must instruct model to disclose Page 1 overview scope',
  );

  const makeDocFrom = () => ({
    select: () => ({
      eq: () => ({
        maybeSingle: () => ({
          throwOnError: async () => ({ data: { id: docId } }),
        }),
      }),
    }),
  });

  // 3. retrieveAssistantEvidence with empty search terms on explicitly attached READY PDF fetches Page 1 with orientationOverview=true
  const rpcCalls = [];
  const readyDocClient = {
    from: makeDocFrom,
    rpc: (fn, args) => {
      rpcCalls.push({ fn, args });
      if (fn === 'get_assistant_document_pages') {
        return {
          throwOnError: async () => ({
            data: [
              {
                document_id: docId,
                title: SYNTHETIC_DOCUMENTS[docId].title,
                page_number: 1,
                passage_number: 1,
                passage: SYNTHETIC_DOCUMENTS[docId].pages[1],
                mime_type: 'application/pdf',
                extraction_method: 'pdfium',
                storage_version: 'v1',
                page_total_passages: 1,
              },
            ],
          }),
        };
      }
      throw new Error(`Unexpected RPC: ${fn}`);
    },
  };
  const overviewRes = await retrieveAssistantEvidence(readyDocClient, {
    question: 'explique',
    documentId: docId,
  });
  assert.equal(overviewRes.status, 'evidence');
  assert.equal(overviewRes.pageDirect, true);
  assert.equal(overviewRes.orientationOverview, true);
  assert.equal(overviewRes.citations[0]?.page, 1);
  assert.equal(rpcCalls[0]?.fn, 'get_assistant_document_pages');
  assert.deepEqual(rpcCalls[0]?.args?.p_pages, [1]);

  // 4. Same vague prompt on an INDEXING document preserves honest `indexing` status (NEVER substitutes or invents!)
  const indexingDocClient = {
    from: makeDocFrom,
    rpc: (fn) => {
      if (fn === 'get_assistant_document_pages') {
        return { throwOnError: async () => ({ data: [] }) };
      }
      if (fn === 'get_assistant_index_status') {
        return { throwOnError: async () => ({ data: 'indexing' }) };
      }
      throw new Error(`Unexpected RPC: ${fn}`);
    },
  };
  const indexingRes = await retrieveAssistantEvidence(indexingDocClient, {
    question: 'explique',
    documentId: docId,
  });
  assert.equal(indexingRes.status, 'indexing');

  // 5. Multiple closely-scored discovery candidates return choose_document instead of silently picking one
  const ambiguous = decideDiscoveryOutcome(
    [
      {
        documentId: SYNTHETIC_DOC_IDS.chap5Pointers,
        title: 'Chapitre 5 Les pointeurs',
        fileName: 'chap5.pdf',
        subjectName: 'Programmation C',
        matchScore: 0.82,
        passageHits: 3,
        metadataMatch: false,
        hasPassages: true,
      },
      {
        documentId: SYNTHETIC_DOC_IDS.chap6Strings,
        title: 'Chapitre 6 Les chaines de caracteres',
        fileName: 'chap6.pdf',
        subjectName: 'Programmation C',
        matchScore: 0.78,
        passageHits: 2,
        metadataMatch: false,
        hasPassages: true,
      },
    ],
    { isExerciseQuery: false },
  );
  assert.equal(ambiguous.kind, 'choose_document');
  assert.equal(ambiguous.documents.length, 2);
});

test('v6 PR 3 review regressions: DST midnight gaps/repeats, invalid timeZone, subject false positives, temporal precedence, Darija jey/jeyin, cover-only PDF', async () => {
  // P1-1: America/Havana spring-forward midnight gap (2026-03-08 00:00 jumps to 01:00 -> 05:00Z, NOT 00:00Z!)
  const havanaToday = parseWorkspaceReadQuery("Qu'est-ce que j'ai aujourd'hui ?", {
    readKind: 'schedule',
    timeZone: 'America/Havana',
    now: new Date('2026-03-07T15:00:00.000Z'),
  });
  assert.equal(havanaToday.eventsStartIso, '2026-03-07T05:00:00Z');
  assert.equal(havanaToday.eventsEndIso, '2026-03-08T04:59:59.999Z');

  const havanaTomorrow = parseWorkspaceReadQuery("Qu'est-ce que j'ai demain ?", {
    readKind: 'schedule',
    timeZone: 'America/Havana',
    now: new Date('2026-03-07T15:00:00.000Z'),
  });
  assert.equal(havanaTomorrow.eventsStartIso, '2026-03-08T05:00:00Z');

  // P1-1: Africa/Cairo spring-forward midnight gap (2026-04-24 00:00 jumps to 01:00 -> 2026-04-23T22:00:00Z!)
  const cairoTomorrow = parseWorkspaceReadQuery("Qu'est-ce que j'ai demain ?", {
    readKind: 'schedule',
    timeZone: 'Africa/Cairo',
    now: new Date('2026-04-23T12:00:00.000Z'),
  });
  assert.equal(cairoTomorrow.eventsStartIso, '2026-04-23T22:00:00Z');

  // P1-1: America/Havana fall-back midnight overlap (2026-11-01)
  const havanaFallback = parseWorkspaceReadQuery("Qu'est-ce que j'ai demain ?", {
    readKind: 'schedule',
    timeZone: 'America/Havana',
    now: new Date('2026-10-31T15:00:00.000Z'),
  });
  assert.equal(havanaFallback.eventsStartIso, '2026-11-01T04:00:00Z');

  // P1-4: Invalid timeZone falls back cleanly to 'UTC' without throwing
  for (const badTz of ['Invalid/Zone', 'GMT+1', 'Not_A_TZ']) {
    const q = parseWorkspaceReadQuery('What is my next class?', {
      readKind: 'schedule',
      timeZone: badTz,
      now: new Date(SYNTHETIC_CLOCK_ISO),
    });
    assert.equal(q.timeZone, 'UTC');
    assert.equal(q.todayIso, '2026-12-29');
  }

  // P1-2: Subject matcher NEVER hijacks generic schedule/class prompts via substrings or schedule stopwords
  let capturedSubjectFilter = null;
  const falsePositiveClient = {
    from(table) {
      if (table === 'subjects') {
        return {
          select: () =>
            Promise.resolve({
              data: [
                { id: 'subj-str', name: 'Systèmes Temps Réel' },
                { id: 'subj-ang', name: "Cours d'Anglais" },
                { id: 'subj-pro', name: 'Pro' },
                { id: 'subj-art', name: 'Art' },
              ],
              error: null,
            }),
        };
      }
      const chain = {
        select: () => chain,
        gte: () => chain,
        lte: () => chain,
        lt: () => chain,
        eq: (col, val) => {
          if (col === 'subject_id') capturedSubjectFilter = val;
          return chain;
        },
        order: () => chain,
        limit: () => chain,
        then: (resolve) => resolve({ data: [], error: null }),
      };
      return chain;
    },
  };
  for (const genericPrompt of [
    'Quel est mon emploi du temps ?',
    'Quand est mon prochain cours ?',
    'What classes am I starting tomorrow?',
  ]) {
    capturedSubjectFilter = null;
    await loadWorkspaceReadSnapshot(falsePositiveClient, genericPrompt, 'fr', {
      readKind: 'schedule',
      timeZone: 'UTC',
      now: new Date(SYNTHETIC_CLOCK_ISO),
    });
    assert.equal(
      capturedSubjectFilter,
      null,
      `generic prompt "${genericPrompt}" must NOT false-match a subject filter (got ${String(capturedSubjectFilter)})`,
    );
  }

  // P2-5: Combined temporal windows (`next + tomorrow`, `today + tomorrow`)
  const fixedNow = new Date(SYNTHETIC_CLOCK_ISO); // 2026-12-29T22:27:00Z = 23:27 Africa/Tunis
  const nextTomorrow = parseWorkspaceReadQuery('Quel est mon prochain cours demain ?', {
    readKind: 'schedule',
    timeZone: SYNTHETIC_TIMEZONE,
    now: fixedNow,
  });
  assert.equal(nextTomorrow.temporalWindow, 'tomorrow');
  assert.equal(nextTomorrow.isSingularNext, true);
  assert.equal(nextTomorrow.resultLimit, 1);
  assert.equal(nextTomorrow.eventsStartIso, '2026-12-29T23:00:00Z'); // 2026-12-30 00:00 Africa/Tunis

  const upcomingTomorrow = parseWorkspaceReadQuery('What are my upcoming classes tomorrow?', {
    readKind: 'schedule',
    timeZone: SYNTHETIC_TIMEZONE,
    now: fixedNow,
  });
  assert.equal(upcomingTomorrow.temporalWindow, 'tomorrow');
  assert.equal(upcomingTomorrow.isSingularNext, false);
  assert.equal(upcomingTomorrow.resultLimit, 8);

  const todayAndTomorrow = parseWorkspaceReadQuery("Quels sont mes cours aujourd'hui et demain ?", {
    readKind: 'schedule',
    timeZone: SYNTHETIC_TIMEZONE,
    now: fixedNow,
  });
  assert.equal(todayAndTomorrow.eventsStartIso, '2026-12-28T23:00:00Z'); // 2026-12-29 00:00 Africa/Tunis
  assert.equal(todayAndTomorrow.eventsEndIso, '2026-12-30T22:59:59.999Z'); // 2026-12-30 23:59:59.999 Africa/Tunis

  // P2-6: Masculine Darija `jey` (singular) and plural `jeyin` (list)
  const darijaMasc = parseWorkspaceReadQuery('waqtech el cours el jey ?', {
    readKind: 'schedule',
    timeZone: SYNTHETIC_TIMEZONE,
    now: fixedNow,
  });
  assert.equal(darijaMasc.eventKindFilter, 'university');
  assert.equal(darijaMasc.isSingularNext, true);
  assert.equal(darijaMasc.temporalWindow, 'next');
  assert.equal(darijaMasc.resultLimit, 1);

  const darijaPlural = parseWorkspaceReadQuery('chnouwa el cours el jeyin ?', {
    readKind: 'schedule',
    timeZone: SYNTHETIC_TIMEZONE,
    now: fixedNow,
  });
  assert.equal(darijaPlural.isSingularNext, false);
  assert.equal(darijaPlural.resultLimit, 8);

  // P2-7: Cover-only ready PDF (Page 1 has 0 extracted passages, max_page=20) suppresses contradictory pageOutOfRange
  const docId = SYNTHETIC_DOC_IDS.chap6Strings;
  const coverOnlyClient = {
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: () => ({ throwOnError: async () => ({ data: { id: docId } }) }),
        }),
      }),
    }),
    rpc: (fn) => {
      if (fn === 'get_assistant_document_pages') return { throwOnError: async () => ({ data: [] }) };
      if (fn === 'get_assistant_index_status') return { throwOnError: async () => ({ data: 'ready' }) };
      if (fn === 'get_assistant_document_page_summary') {
        return { throwOnError: async () => ({ data: [{ max_page: 20 }] }) };
      }
      throw new Error(`Unexpected RPC: ${fn}`);
    },
  };
  const coverRes = await retrieveAssistantEvidence(coverOnlyClient, {
    question: 'pas compris',
    documentId: docId,
    workingSetPages: [1],
    workingSetOrientationOverview: true,
  });
  assert.equal(coverRes.status, 'no_evidence');
  assert.equal('pageOutOfRange' in coverRes ? coverRes.pageOutOfRange : undefined, undefined);

  // P1-3: Vague new-attachment prompts in AR/Darija/FR ("لم أفهم", "ma fhemtch", "toujours pas compris")
  // set isDocumentOrientationOverview=true so ask/route.ts selects document_overview_page1 over reexplain_different_strategy
  for (const vaguePrompt of ['لم أفهم', 'ma fhemtch', 'toujours pas compris']) {
    const ctx = resolveStructuredConversationContext({
      question: vaguePrompt,
      explicitDocumentId: docId,
      explicitDocumentTitle: SYNTHETIC_DOCUMENTS[docId].title,
      explicitAction: 'attach',
      workingSet: null,
    });
    assert.equal(ctx.isDocumentOrientationOverview, true, `"${vaguePrompt}" must trigger Page 1 orientation`);
    assert.deepEqual(ctx.effectivePages, [1]);
  }
});

test('v6 PR 3 library documents workspace_read: lists owner-RLS library_documents with index badges, subject filter, empty state, and DB error propagation', async () => {
  let capturedSubjectId = null;
  let capturedRpcIds = null;
  const mockDocsClient = {
    from(table) {
      if (table === 'subjects') {
        return {
          select: () =>
            Promise.resolve({
              data: [
                { id: 'subj-c', name: 'Programmation C' },
                { id: 'subj-alg', name: 'Algèbre' },
              ],
              error: null,
            }),
        };
      }
      if (table === 'library_documents') {
        const chain = {
          select: () => chain,
          eq: (col, val) => {
            if (col === 'subject_id') capturedSubjectId = val;
            return chain;
          },
          order: () => chain,
          limit: () => chain,
          then: (resolve) =>
            resolve({
              data: [
                {
                  id: 'doc-1',
                  title: 'Chapitre 5 Les pointeurs',
                  file_name: 'chap5.pdf',
                  category: 'course',
                  subject_name: 'Programmation C',
                  subject_id: 'subj-c',
                  created_at: '2026-12-29T10:00:00Z',
                },
                {
                  id: 'doc-2',
                  title: 'Chapitre 6 Les chaines de caracteres',
                  file_name: 'chap6.pdf',
                  category: 'course',
                  subject_name: 'Programmation C',
                  subject_id: 'subj-c',
                  created_at: '2026-12-28T10:00:00Z',
                },
              ],
              error: null,
            }),
        };
        return chain;
      }
      throw new Error(`Unexpected table: ${table}`);
    },
    rpc(fn, args) {
      if (fn === 'get_documents_index_status') {
        capturedRpcIds = args.p_document_ids;
        return Promise.resolve({
          data: [
            { document_id: 'doc-1', status: 'ready' },
            { document_id: 'doc-2', status: 'indexing' },
          ],
          error: null,
        });
      }
      throw new Error(`Unexpected RPC: ${fn}`);
    },
  };

  const snap = await loadWorkspaceReadSnapshot(mockDocsClient, 'can you see my available documents ?', 'en', {
    readKind: 'documents',
    timeZone: 'Africa/Tunis',
    now: new Date(SYNTHETIC_CLOCK_ISO),
  });
  assert.equal(snap.status, 'workspace_snapshot');
  assert.equal(snap.kind, 'documents');
  assert.equal(snap.items.length, 2);
  assert.equal(snap.items[0].title, 'Chapitre 5 Les pointeurs');
  assert.equal(snap.items[0].badge, 'Ready');
  assert.equal(snap.items[0].meta, 'PDF');
  assert.equal(snap.items[1].badge, 'Indexing');
  assert.deepEqual(capturedRpcIds, ['doc-1', 'doc-2']);
  assert.equal(capturedSubjectId, null);

  // Subject filter applied BEFORE .limit(...)
  await loadWorkspaceReadSnapshot(mockDocsClient, 'quels sont mes documents en Algèbre ?', 'fr', {
    readKind: 'documents',
    timeZone: 'Africa/Tunis',
    now: new Date(SYNTHETIC_CLOCK_ISO),
  });
  assert.equal(capturedSubjectId, 'subj-alg');

  // DB failure propagates WorkspaceReadError (never disguised as empty library!)
  const failingDocsClient = {
    from(table) {
      if (table === 'subjects') return { select: () => Promise.resolve({ data: [], error: null }) };
      const chain = {
        select: () => chain,
        eq: () => chain,
        order: () => chain,
        limit: () => chain,
        then: (resolve) => resolve({ data: null, error: { message: 'db down' } }),
      };
      return chain;
    },
  };
  await assert.rejects(
    () =>
      loadWorkspaceReadSnapshot(failingDocsClient, 'list my documents', 'en', {
        readKind: 'documents',
        timeZone: 'UTC',
      }),
    WorkspaceReadError,
  );
});
