import { test } from 'node:test';
import assert from 'node:assert/strict';
import { daySegments, positionSessions } from '../src/components/calendar/calendarEvents.ts';
import { mapDeckSummary, summarizeDecks } from '../src/lib/workspace/summarizeDecks.ts';
import { reviewInterval } from '../src/components/flashcards/review.ts';
import { AccountScopedCache } from '../src/lib/workspace/cache.ts';
import { buildSafeSignedDownloadUrl } from '../src/lib/workspace/downloadUrl.ts';
import { normalizeSessionNotes } from '../src/lib/workspace/sessionNotes.ts';
import {
  applyAttachmentDetach,
  applyAttachmentDirectAttach,
  mergeExamAttachedFiles,
} from '../src/lib/workspace/attachedFiles.ts';
import { buildCompleteFolderPathOptions } from '../src/lib/workspace/folderPaths.ts';
import {
  formatClockHHMM,
  formatRelativeDueDate,
  formatSessionDuration,
  formatSessionKindLabel,
  formatStartsIn,
  printClockTime,
  printTime,
} from '../src/lib/workspace/dates.ts';
import {
  mapDocumentIndexStatusRows,
  normalizeDocumentIdBatch,
  parseDocumentIndexStatus,
  parseRetryDocumentIndexResult,
} from '../src/lib/workspace/documentIndexStatus.ts';

const date = '2026-12-12';
const event = (id, startTime, endTime) => ({ id, startTime, endTime, date, endDate: date });

test('a chain of overlapping classes reuses free columns without hiding a class', () => {
  const positioned = positionSessions([
    event('third', '10:30', '11:30'), event('second', '09:30', '11:00'),
    event('first', '09:00', '10:00'), event('separate', '11:30', '12:30'),
  ]);
  assert.deepEqual(positioned.map(({ session, lane, columns }) => [session.id, lane, columns]), [
    ['first', 0, 2], ['second', 1, 2], ['third', 0, 2], ['separate', 0, 1],
  ]);
});

test('cross-midnight classes are clipped for each day and retain their original id', () => {
  const events = [{ ...event('late', '23:00', '00:30'), endDate: '2026-12-13' }];
  const [first] = daySegments(events, date);
  const [next] = daySegments(events, '2026-12-13');
  assert.deepEqual([first.startTime, first.endTime, next.startTime, next.endTime], ['23:00', '24:00', '00:00', '00:30']);
  assert.equal(first.id, next.id);
  assert.deepEqual(daySegments(events, '2026-12-14'), []);
});

test('the review forecast and stored dates use the same capped schedule', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 50].map(reviewInterval), [0, 1, 3, 7, 14, 30, 30, 30]);
});

test('deck counts preserve display order and reflect due and mastered cards independently', () => {
  const cards = [
    { deckId: 'b', subject: 'Maths', due: true, mastery: 'mastered' },
    { deckId: 'a', subject: 'General', due: false, mastery: 'review' },
    { deckId: 'b', subject: 'Maths', due: false, mastery: 'learning' },
    { deckId: 'b', subject: 'Maths', due: true, mastery: 'new' },
  ];
  const { decks, totalDueCount } = summarizeDecks(cards);
  assert.equal(totalDueCount, 2);
  assert.deepEqual(decks.map(d => [d.id, d.totalCards, d.dueCards, d.masteredPercentage]),
    [['b', 3, 2, 33], ['a', 1, 0, 0]]);
  assert.deepEqual(summarizeDecks([]), { decks: [], totalDueCount: 0 });
});

test('mapDeckSummary maps server-side deck aggregates, merges null/orphaned subjects into General, and handles empty input', () => {
  const subjects = new Map([
    ['s1', { id: 's1', name: 'Maths', color: '#38bdf8' }],
  ]);
  const mapped = mapDeckSummary(
    {
      totalCards: 10,
      totalDueCount: 5,
      decks: [
        { subjectId: 's1', totalCards: 6, dueCards: 3, masteredCards: 2 },
        { subjectId: null, totalCards: 3, dueCards: 1, masteredCards: 1 },
        { subjectId: 'deleted-id', totalCards: 1, dueCards: 1, masteredCards: 1 },
      ],
    },
    subjects,
  );
  assert.equal(mapped.totalCards, 10);
  assert.equal(mapped.totalDueCount, 5);
  assert.deepEqual(
    mapped.decks.map((d) => [d.id, d.subject, d.totalCards, d.dueCards, d.masteredPercentage]),
    [
      ['s1', 'Maths', 6, 3, 33],
      ['general', 'General', 4, 2, 50],
    ],
  );
  assert.deepEqual(mapDeckSummary(null, subjects), { totalCards: 0, totalDueCount: 0, decks: [] });
});

test('AccountScopedCache deduplicates concurrent fetches, isolates accounts, and blocks stale post-invalidation writes', async () => {
  const cache = new AccountScopedCache(3);
  let callsA = 0;
  let releaseA;
  const deferredA = new Promise((resolve) => { releaseA = resolve; });

  const p1 = cache.fetch('user-a', 'dashboard:UTC', async () => {
    callsA += 1;
    return deferredA;
  }, { staleTimeMs: 30_000, now: 1_000 });
  const p2 = cache.fetch('user-a', 'dashboard:UTC', async () => {
    callsA += 1;
    return 'should-not-run';
  }, { staleTimeMs: 30_000, now: 1_000 });

  // Concurrent callers share one in-flight promise
  assert.equal(p1, p2);
  assert.equal(callsA, 1);
  assert.equal(cache.inflightCount('user-a'), 1);

  // Account B is completely isolated from Account A
  let callsB = 0;
  const valB = await cache.fetch('user-b', 'dashboard:UTC', async () => {
    callsB += 1;
    return { owner: 'b' };
  }, { staleTimeMs: 30_000, now: 1_000 });
  assert.deepEqual(valB, { owner: 'b' });
  assert.equal(callsB, 1);
  assert.equal(cache.peek('user-a', 'dashboard:UTC', 1_000), undefined);

  releaseA({ owner: 'a', v: 1 });
  assert.deepEqual(await p1, { owner: 'a', v: 1 });
  assert.equal(cache.inflightCount('user-a'), 0);

  // Fresh hit skips loader
  const hit = await cache.fetch('user-a', 'dashboard:UTC', async () => {
    callsA += 1;
    return { owner: 'a', v: 99 };
  }, { staleTimeMs: 30_000, now: 20_000 });
  assert.deepEqual(hit, { owner: 'a', v: 1 });
  assert.equal(callsA, 1);

  // Stale-while-revalidate: peek returns stale=false, fetch revalidates
  const stalePeek = cache.peek('user-a', 'dashboard:UTC', 40_000);
  assert.deepEqual(stalePeek, { value: { owner: 'a', v: 1 }, fresh: false });
  const refreshed = await cache.fetch('user-a', 'dashboard:UTC', async () => {
    callsA += 1;
    return { owner: 'a', v: 2 };
  }, { staleTimeMs: 30_000, now: 40_000 });
  assert.deepEqual(refreshed, { owner: 'a', v: 2 });
  assert.equal(callsA, 2);

  // Generation guard: invalidating while a fetch is in flight prevents stale write-back
  let releaseStale;
  const stalePromise = cache.fetch('user-a', 'tasks:page:pending', () => new Promise((r) => { releaseStale = r; }), {
    staleTimeMs: 30_000,
    now: 50_000,
  });
  cache.invalidatePrefix('user-a', 'tasks:');
  releaseStale(['stale-row']);
  assert.deepEqual(await stalePromise, ['stale-row']);
  assert.equal(cache.peek('user-a', 'tasks:page:pending', 50_000), undefined);

  // Epoch guard: clearAccount prevents pre-sign-out promises from repopulating cache
  let releasePreSignOut;
  const preSignOut = cache.fetch('user-a', 'workspace:subjects', () => new Promise((r) => { releasePreSignOut = r; }), {
    staleTimeMs: 30_000,
    now: 60_000,
  });
  cache.clearAccount('user-a');
  releasePreSignOut(['secret-subject']);
  await preSignOut;
  assert.equal(cache.size('user-a'), 0);
  assert.equal(cache.size('user-b'), 1);

  // Rejections are never cached and empty ownerId bypasses cache completely
  let failOnce = 0;
  await assert.rejects(
    () => cache.fetch('user-b', 'fail:key', async () => { failOnce += 1; throw new Error('boom'); }),
    /boom/,
  );
  assert.equal(cache.peek('user-b', 'fail:key'), undefined);
  assert.equal(await cache.fetch('user-b', 'fail:key', async () => { failOnce += 1; return 'ok'; }), 'ok');
  assert.equal(failOnce, 2);

  let blankCalls = 0;
  await cache.fetch('', 'shared', async () => { blankCalls += 1; return 1; });
  await cache.fetch('   ', 'shared', async () => { blankCalls += 1; return 2; });
  assert.equal(blankCalls, 2);

  // LRU eviction caps entries per account at maxEntriesPerAccount (3)
  cache.set('user-c', 'k1', 1, { now: 1 });
  cache.set('user-c', 'k2', 2, { now: 2 });
  cache.set('user-c', 'k3', 3, { now: 3 });
  cache.peek('user-c', 'k1', 4); // touch k1 so k2 is oldest
  cache.set('user-c', 'k4', 4, { now: 5 });
  assert.equal(cache.size('user-c'), 3);
  assert.equal(cache.peek('user-c', 'k2', 6), undefined);
  assert.equal(cache.peek('user-c', 'k1', 6)?.value, 1);
});

test('AccountScopedCache.captureGuard/setIfFresh blocks secondary writes after invalidation or sign-out', () => {
  const cache = new AccountScopedCache();

  // 1. Secondary key not yet populated, guarded before invalidatePrefix -> blocked
  const guardBeforeMutation = cache.captureGuard('user-a', ['notifications:count']);
  cache.invalidatePrefix('user-a', 'notifications:');
  assert.equal(cache.setIfFresh('user-a', 'notifications:count', { count: 5 }, guardBeforeMutation, { now: 1_000 }), false);
  assert.equal(cache.peek('user-a', 'notifications:count', 1_000), undefined);

  // 2. Fresh guard succeeds when no invalidation occurred
  const freshGuard = cache.captureGuard('user-a', ['notifications:count']);
  assert.equal(cache.setIfFresh('user-a', 'notifications:count', { count: 2 }, freshGuard, { now: 2_000 }), true);
  assert.deepEqual(cache.peek('user-a', 'notifications:count', 2_000)?.value, { count: 2 });

  // 3. Sign-out (clearAccount) blocks post-sign-out secondary write and does not recreate bucket
  const guardBeforeSignOut = cache.captureGuard('user-a', ['flashcards:dueCount:2026-12-14']);
  cache.clearAccount('user-a');
  assert.equal(
    cache.setIfFresh('user-a', 'flashcards:dueCount:2026-12-14', 9, guardBeforeSignOut, { now: 3_000 }),
    false,
  );
  assert.equal(cache.size('user-a'), 0);
});

test('buildSafeSignedDownloadUrl single-encodes UTF-8/special filenames and rejects invalid origins or paths', () => {
  const origin = 'http://127.0.0.1:55421';
  const baseSigned = `${origin}/storage/v1/object/sign/study-documents/owner/doc.pdf?token=abc.def.ghi`;

  for (const name of ['Résumé de cours.pdf', 'TD 1 (Algèbre).pdf', 'notes_#2.pdf']) {
    const result = buildSafeSignedDownloadUrl(baseSigned, name, origin);
    assert.ok(result, `expected valid URL for ${name}`);
    const parsed = new URL(result);
    // Must decode back to the exact original filename without double-encoding (%25)
    assert.equal(parsed.searchParams.get('download'), name);
    assert.equal(parsed.searchParams.get('token'), 'abc.def.ghi');
    assert.equal(result.includes('%25'), false, `double-encoded %25 detected in ${result}`);
  }

  // Reject cross-origin, non-sign path, non-http protocol, or missing config
  assert.equal(
    buildSafeSignedDownloadUrl('https://evil.example/storage/v1/object/sign/study-documents/x?token=1', 'a.pdf', origin),
    null,
  );
  assert.equal(
    buildSafeSignedDownloadUrl(`${origin}/rest/v1/documents`, 'a.pdf', origin),
    null,
  );
  assert.equal(
    buildSafeSignedDownloadUrl('javascript:alert(1)', 'a.pdf', origin),
    null,
  );
  assert.equal(buildSafeSignedDownloadUrl(baseSigned, 'a.pdf', undefined), null);
});

test('document index status helpers normalize batches, parse states, and map retry responses safely', () => {
  assert.deepEqual(normalizeDocumentIdBatch(['a', '', 'b', 'a', 'c'], 2), ['a', 'b']);
  assert.equal(parseDocumentIndexStatus('ready'), 'ready');
  assert.equal(parseDocumentIndexStatus('queued'), 'queued');
  assert.equal(parseDocumentIndexStatus('indexing'), 'indexing');
  assert.equal(parseDocumentIndexStatus('failed'), 'failed');
  assert.equal(parseDocumentIndexStatus('unsupported'), 'unsupported');
  assert.equal(parseDocumentIndexStatus('unexpected_value'), 'not_indexed');
  assert.equal(parseDocumentIndexStatus(null), 'not_indexed');

  const mapped = mapDocumentIndexStatusRows([
    { document_id: 'doc-1', status: 'failed', attempt_count: 3, can_retry: true, retries_remaining: 2 },
    { document_id: 'doc-2', status: 'bogus', attempt_count: -1, can_retry: false, retries_remaining: -4 },
    { document_id: null, status: 'ready' },
  ]);
  assert.deepEqual(mapped, {
    'doc-1': { status: 'failed', attemptCount: 3, canRetry: true, retriesRemaining: 2 },
    'doc-2': { status: 'not_indexed', attemptCount: 0, canRetry: false, retriesRemaining: 0 },
  });

  assert.deepEqual(parseRetryDocumentIndexResult({ status: 'queued', retries_remaining: 2 }), {
    ok: true,
    status: 'queued',
    retriesRemaining: 2,
  });
  assert.deepEqual(parseRetryDocumentIndexResult({ error: 'retry_limit_reached' }), {
    ok: false,
    error: 'retry_limit_reached',
  });
  assert.deepEqual(parseRetryDocumentIndexResult(null), { ok: false, error: 'unknown_error' });
});

test('clock formatting preserves 24h printTime while formatting 12h AM/PM, duration, countdowns, and kind labels', () => {
  // 24h form/math helper remains strictly h23
  assert.equal(printTime('2026-12-17T07:30:00Z', 'Africa/Tunis'), '08:30');
  assert.equal(printTime('2026-12-17T13:15:00Z', 'Africa/Tunis'), '14:15');
  assert.equal(printTime('2026-12-17T23:00:00Z', 'Africa/Tunis'), '00:00');

  // 12h AM/PM display helper across midnight, noon, morning, afternoon, and zones
  assert.equal(printClockTime('2026-12-17T23:00:00Z', 'Africa/Tunis'), '12:00 AM');
  assert.equal(printClockTime('2026-12-17T07:30:00Z', 'Africa/Tunis'), '08:30 AM');
  assert.equal(printClockTime('2026-12-17T11:00:00Z', 'Africa/Tunis'), '12:00 PM');
  assert.equal(printClockTime('2026-12-17T13:15:00Z', 'Africa/Tunis'), '02:15 PM');
  assert.equal(printClockTime('2026-12-17T13:15:00Z', 'Europe/Paris'), '02:15 PM');

  // HH:MM conversion including clipped 24:00 midnight
  assert.equal(formatClockHHMM('00:00'), '12:00 AM');
  assert.equal(formatClockHHMM('08:30'), '08:30 AM');
  assert.equal(formatClockHHMM('12:00'), '12:00 PM');
  assert.equal(formatClockHHMM('14:45'), '02:45 PM');
  assert.equal(formatClockHHMM('24:00'), '12:00 AM');

  // Session duration formatting
  assert.equal(formatSessionDuration('2026-12-17T08:00:00Z', '2026-12-17T08:45:00Z'), '45m');
  assert.equal(formatSessionDuration('2026-12-17T08:00:00Z', '2026-12-17T09:00:00Z'), '1h');
  assert.equal(formatSessionDuration('2026-12-17T08:00:00Z', '2026-12-17T09:30:00Z'), '1h 30m');
  assert.equal(formatSessionDuration('2026-12-17T08:00:00Z', '2026-12-17T10:00:00Z'), '2h');
  assert.equal(formatSessionDuration('2026-12-17T10:00:00Z', '2026-12-17T08:00:00Z'), undefined);

  // Live countdown formatting
  const base = Date.parse('2026-12-17T10:00:00Z');
  assert.equal(formatStartsIn('2026-12-17T09:55:00Z', base), undefined);
  assert.equal(formatStartsIn('2026-12-17T10:00:30Z', base), 'STARTING NOW');
  assert.equal(formatStartsIn('2026-12-17T10:25:00Z', base), 'STARTS IN 25M');
  assert.equal(formatStartsIn('2026-12-17T11:00:00Z', base), 'STARTS IN 1H');
  assert.equal(formatStartsIn('2026-12-17T11:30:00Z', base), 'STARTS IN 1H 30M');

  // Human session kind labels
  assert.equal(formatSessionKindLabel('university'), 'Class');
  assert.equal(formatSessionKindLabel('revision'), 'Revision');
  assert.equal(formatSessionKindLabel('exam'), 'Exam');

  // Relative due date labels (Overdue / Due today / Tomorrow / weekday / short date)
  assert.equal(formatRelativeDueDate('2026-12-16', '2026-12-17'), 'Overdue');
  assert.equal(formatRelativeDueDate('2026-12-17', '2026-12-17'), 'Due today');
  assert.equal(formatRelativeDueDate('2026-12-18', '2026-12-17'), 'Tomorrow');
  assert.equal(formatRelativeDueDate('2026-12-19', '2026-12-17'), 'Saturday');
  assert.equal(formatRelativeDueDate('2026-12-28', '2026-12-17'), 'Dec 28');
});

test('normalizeSessionNotes trims, strips control chars, drops blanks, and enforces max count and length', () => {
  assert.deepEqual(
    normalizeSessionNotes(['  Exercice 7  ', '   ', 'Review\u0000 Theorem\u0007 3']),
    ['Exercice 7', 'Review Theorem 3'],
  );
  assert.throws(
    () => normalizeSessionNotes(['a'.repeat(1001)]),
    /1,000 characters or fewer/,
  );
  assert.throws(
    () => normalizeSessionNotes(Array.from({ length: 51 }, (_, i) => `Note ${i + 1}`)),
    /at most 50 notes/,
  );
  assert.throws(
    () => normalizeSessionNotes(Array.from({ length: 20 }, () => 'x'.repeat(900))),
    /16 KB limit/,
  );
});

test('mergeExamAttachedFiles and applyAttachmentDetach preserve all direct and chapter sources', () => {
  const baseRow = {
    document_id: 'doc-1',
    title: 'Series Summary',
    file_name: 'series.pdf',
    storage_path: 'u/doc-1',
    mime_type: 'application/pdf',
    size_bytes: 2048,
  };
  const merged = mergeExamAttachedFiles(
    [baseRow],
    [
      { ...baseRow, chapter_id: 'ch-1' },
      { ...baseRow, chapter_id: 'ch-2' },
    ],
    new Map([
      ['ch-1', 'Chapter 1'],
      ['ch-2', 'Chapter 2'],
    ]),
  );

  assert.equal(merged.length, 1);
  assert.equal(merged[0].directAttached, true);
  assert.deepEqual(merged[0].chapterLinks, [
    { chapterId: 'ch-1', chapterTitle: 'Chapter 1' },
    { chapterId: 'ch-2', chapterTitle: 'Chapter 2' },
  ]);

  // Removing direct link keeps both chapter links visible
  const afterDirect = applyAttachmentDetach(merged, 'doc-1', { kind: 'direct' });
  assert.equal(afterDirect.length, 1);
  assert.equal(afterDirect[0].directAttached, false);
  assert.equal(afterDirect[0].source, 'chapter');
  assert.equal(afterDirect[0].chapterLinks?.length, 2);

  // Removing first chapter link keeps second chapter link visible
  const afterCh1 = applyAttachmentDetach(afterDirect, 'doc-1', { kind: 'chapter', chapterId: 'ch-1' });
  assert.equal(afterCh1.length, 1);
  assert.deepEqual(afterCh1[0].chapterLinks, [{ chapterId: 'ch-2', chapterTitle: 'Chapter 2' }]);

  // Re-attaching directly restores directAttached without duplicating row
  const reattached = applyAttachmentDirectAttach(afterCh1, afterCh1[0]);
  assert.equal(reattached.length, 1);
  assert.equal(reattached[0].directAttached, true);
  assert.equal(reattached[0].chapterLinks?.length, 1);

  // Removing remaining links removes file completely
  const afterDirect2 = applyAttachmentDetach(reattached, 'doc-1', { kind: 'direct' });
  const afterFinal = applyAttachmentDetach(afterDirect2, 'doc-1', { kind: 'chapter', chapterId: 'ch-2' });
  assert.equal(afterFinal.length, 0);
});

test('buildCompleteFolderPathOptions resolves nested paths and fails closed on incomplete or cyclic ancestry', () => {
  const options = buildCompleteFolderPathOptions([
    { id: 'c', name: 'TD 1', parent_id: 'b' },
    { id: 'a', name: 'Math', parent_id: null },
    { id: 'b', name: 'Analyse', parent_id: 'a' },
  ]);
  assert.deepEqual(
    options.map((o) => o.path),
    ['Documents', 'Documents / Math', 'Documents / Math / Analyse', 'Documents / Math / Analyse / TD 1'],
  );

  // Incomplete ancestry (parent missing from fetched rows) must throw rather than silently truncate
  assert.throws(
    () => buildCompleteFolderPathOptions([{ id: 'orphan', name: 'Orphan', parent_id: 'missing-parent' }]),
    /Incomplete folder ancestry/,
  );

  // Cyclic ancestry must throw cleanly without infinite loop
  assert.throws(
    () =>
      buildCompleteFolderPathOptions([
        { id: 'x', name: 'X', parent_id: 'y' },
        { id: 'y', name: 'Y', parent_id: 'x' },
      ]),
    /Cyclic folder ancestry/,
  );

  // Depth overflow beyond maxDepth must fail closed
  const deepRows = Array.from({ length: 66 }, (_, index) => ({
    id: `d-${index}`,
    name: `Level ${index}`,
    parent_id: index === 0 ? null : `d-${index - 1}`,
  }));
  assert.throws(
    () => buildCompleteFolderPathOptions(deepRows),
    /Folder nesting depth exceeded maximum supported limit/,
  );
});

test('src/ uses lucide-react exclusively with zero legacy <iconify-icon> usages', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');

  const leftovers = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(fullPath);
      else if (/\.(tsx?|jsx?)$/.test(entry.name)) {
        const text = fs.readFileSync(fullPath, 'utf8');
        if (/<iconify-icon\b|from\s+['"]iconify-icon['"]|lucideIconSubset/.test(text)) {
          leftovers.push(fullPath);
        }
      }
    }
  }
  walk('src');
  assert.deepEqual(leftovers, [], `Legacy Iconify references remain in src/: ${leftovers.join(', ')}`);
});

test('dates.ts native Intl helpers match calendar, leap-year, and strict DST reject semantics without client Temporal', async () => {
  const fs = await import('node:fs');
  const {
    calendarRange,
    eventInstants,
    formatRelativeDueDate,
    instantDate,
    isValidIsoDate,
    shiftDate,
    zonedDateTimeToIso,
  } = await import('../src/lib/workspace/dates.ts');

  // Verify client workspace modules no longer import @js-temporal/polyfill
  for (const file of [
    'src/lib/workspace/dates.ts',
    'src/components/workspace/CalendarPanel.tsx',
    'src/components/ai/proposalDisplay.tsx',
    'src/components/ai/InlineProposalGroup.tsx',
    'src/components/ai/AiAssistantView.tsx',
  ]) {
    const content = fs.readFileSync(file, 'utf8');
    assert.equal(content.includes('@js-temporal/polyfill'), false, `${file} must not import @js-temporal/polyfill`);
  }

  assert.equal(isValidIsoDate('2026-12-22'), true);
  assert.equal(isValidIsoDate('2028-02-29'), true);
  assert.equal(isValidIsoDate('2026-02-29'), false);
  assert.equal(isValidIsoDate('2026-13-01'), false);

  assert.deepEqual(calendarRange('2026-12-22', 'day'), { from: '2026-12-22', through: '2026-12-22' });
  assert.deepEqual(calendarRange('2026-12-22', 'week'), { from: '2026-12-21', through: '2026-12-27' });
  assert.deepEqual(calendarRange('2026-12-27', 'week'), { from: '2026-12-21', through: '2026-12-27' });
  assert.deepEqual(calendarRange('2026-12-22', 'month'), { from: '2026-11-30', through: '2027-01-10' });

  assert.equal(shiftDate('2026-01-31', 'month', 1), '2026-02-28');
  assert.equal(shiftDate('2028-01-31', 'month', 1), '2028-02-29');
  assert.equal(shiftDate('2026-12-22', 'week', 1), '2026-12-29');
  assert.equal(shiftDate('2026-01-01', 'day', -1), '2025-12-31');

  assert.equal(instantDate('2026-12-21T23:30:00Z', 'Africa/Tunis'), '2026-12-22');
  assert.deepEqual(eventInstants('2026-12-22', '09:00', '90', 'Africa/Tunis'), {
    starts_at: '2026-12-22T08:00:00Z',
    ends_at: '2026-12-22T09:30:00Z',
  });

  // Europe/Paris spring-forward gap (2026-03-29 02:30 does not exist) must reject
  assert.throws(() => zonedDateTimeToIso('2026-03-29', '02:30', 'Europe/Paris'), RangeError);
  // Europe/Paris fall-back overlap (2026-10-25 02:30 occurs twice) must reject
  assert.throws(() => zonedDateTimeToIso('2026-10-25', '02:30', 'Europe/Paris'), RangeError);
  // Multi-timezone DST fall-back overlaps (|UTC offset| >= 3h) must also reject
  assert.throws(() => zonedDateTimeToIso('2026-11-01', '01:30', 'America/New_York'), RangeError);
  assert.throws(() => zonedDateTimeToIso('2026-11-01', '01:30', 'America/Los_Angeles'), RangeError);
  assert.throws(() => zonedDateTimeToIso('2026-04-05', '02:30', 'Australia/Sydney'), RangeError);
  assert.throws(() => zonedDateTimeToIso('2026-04-05', '02:30', 'Pacific/Auckland'), RangeError);
  assert.throws(() => zonedDateTimeToIso('2026-04-05', '03:15', 'Pacific/Chatham'), RangeError);
  // Standard unambiguous Europe/Paris summer time (UTC+2) and America/New_York EDT (UTC-4)
  assert.equal(zonedDateTimeToIso('2026-07-15', '14:30:00', 'Europe/Paris'), '2026-07-15T12:30:00Z');
  assert.equal(zonedDateTimeToIso('2026-07-15', '14:30:00', 'America/New_York'), '2026-07-15T18:30:00Z');

  assert.equal(formatRelativeDueDate('2026-12-21', '2026-12-22'), 'Overdue');
  assert.equal(formatRelativeDueDate('2026-12-22', '2026-12-22'), 'Due today');
  assert.equal(formatRelativeDueDate('2026-12-23', '2026-12-22'), 'Tomorrow');
});

test('getQuizForCard wraps bare LaTeX formulas for RichMathText without double-wrapping', async () => {
  const { getQuizForCard } = await import('../src/components/flashcards/quizBank.ts');
  const bareFormula = '\\nabla \\times \\mathbf{E} = -\\frac{\\partial \\mathbf{B}}{\\partial t}, \\; \\mathcal{E} = -\\frac{d\\Phi_B}{dt}';
  const card = {
    id: 'c1',
    subject: 'Electromagnetism',
    subjectColor: '#38bdf8',
    front: "State Faraday's law",
    back: "A time-varying magnetic field induces a circulating electric field (Lenz's law).",
    formula: bareFormula,
    tags: ['maxwell', 'induction'],
    mastery: 'learning',
    streak: 0,
    reviewCount: 0,
    correctCount: 0,
    nextReviewDate: '2026-12-22',
  };
  const selfQuiz = getQuizForCard(card, [card]);
  assert.equal(selfQuiz.hints[2], `$${bareFormula}$`);
  assert.equal(selfQuiz.options[0].explanation, `${card.back}\n$$${bareFormula}$$`);

  const alreadyDelimited = getQuizForCard({ ...card, formula: `$${bareFormula}$` }, [card]);
  assert.equal(alreadyDelimited.hints[2], `$${bareFormula}$`);
  assert.equal(alreadyDelimited.options[0].explanation, `${card.back}\n$${bareFormula}$`);
});

test('Fault #1 (C39): pre-deletion RSC payload cannot resurrect deleted data even after multiple keys in family refresh', async () => {
  const cache = new AccountScopedCache(50);
  cache.seed('user-a', 'tasks:page:pending', ['T1', 'T2'], { now: 1_000 });
  assert.deepEqual(cache.peek('user-a', 'tasks:page:pending', 1_000)?.value, ['T1', 'T2']);

  // User deletes T2 -> invalidate tasks family
  cache.invalidatePrefix('user-a', 'tasks:');

  // Two task-list keys refresh cleanly via client fetches
  await cache.fetch('user-a', 'tasks:page:pending', async () => ['T1'], { now: 2_000 });
  await cache.fetch('user-a', 'tasks:page:all', async () => ['T1'], { now: 2_000 });

  // Delayed/prefetched pre-deletion RSC payload (brand-new object) arrives for another key in tasks: family
  assert.equal(cache.hasBeenInvalidated('user-a', 'tasks:page:completed'), true);
  assert.equal(cache.canAcceptInitialData('user-a', 'tasks:page:completed'), false);
  cache.seed('user-a', 'tasks:page:completed', ['T1', 'T2'], { now: 3_000 });
  assert.equal(cache.peek('user-a', 'tasks:page:completed', 3_000), undefined);
  assert.deepEqual(cache.peek('user-a', 'tasks:page:pending', 3_000)?.value, ['T1']);
});

test('Fault #2 (C48): same-user logout and re-login fences unversioned RSC payloads and late pre-logout responses', async () => {
  const cache = new AccountScopedCache(50);
  let releaseOldFetch;
  const oldFetch = cache.fetch(
    'user-a',
    'tasks:page:pending',
    () => new Promise((resolve) => { releaseOldFetch = resolve; }),
    { now: 1_000 },
  );

  // User A logs out
  cache.clearAccount('user-a');

  // Same user A logs back in: unversioned RSC payload from previous session MUST be non-authoritative
  assert.equal(cache.hasBeenInvalidated('user-a', 'tasks:page:pending'), true);
  assert.equal(cache.canAcceptInitialData('user-a', 'tasks:page:pending'), false);
  cache.seed('user-a', 'tasks:page:pending', ['stale-pre-logout-rsc'], { now: 2_000 });
  assert.equal(cache.peek('user-a', 'tasks:page:pending', 2_000), undefined);

  // Late response from pre-logout fetch settles after same-user re-login -> MUST NOT repopulate cache
  releaseOldFetch(['stale-pre-logout-fetch']);
  await oldFetch;
  assert.equal(cache.peek('user-a', 'tasks:page:pending', 2_500), undefined);

  // Fresh session-bound client fetch establishes authoritative entry
  const fresh = await cache.fetch('user-a', 'tasks:page:pending', async () => ['fresh-new-session'], {
    now: 3_000,
  });
  assert.deepEqual(fresh, ['fresh-new-session']);
  assert.deepEqual(cache.peek('user-a', 'tasks:page:pending', 3_000)?.value, ['fresh-new-session']);
});

test('C48: older in-flight fetch cannot overwrite newer state even after LRU eviction and key recreation', async () => {
  const cache = new AccountScopedCache(2);
  let releaseSlow;
  const slowFetch = cache.fetch(
    'user-a',
    'tasks:k1',
    () => new Promise((resolve) => { releaseSlow = resolve; }),
    { now: 1_000 },
  );

  // Force newer fetch on same key
  const fastResult = await cache.fetch('user-a', 'tasks:k1', async () => 'fresh-v2', {
    force: true,
    now: 2_000,
  });
  assert.equal(fastResult, 'fresh-v2');

  // Evict tasks:k1 via LRU
  cache.set('user-a', 'tasks:k2', 'v2', { now: 3_000 });
  cache.set('user-a', 'tasks:k3', 'v3', { now: 4_000 });
  assert.equal(cache.peek('user-a', 'tasks:k1', 4_500), undefined);

  // Slow pre-eviction fetch finally settles -> MUST NOT write stale-v1 back
  releaseSlow('stale-v1');
  await slowFetch;
  assert.equal(cache.peek('user-a', 'tasks:k1', 5_000), undefined);
});

test('H03: metadata remains O(1) bounded across 10,000 distinct keys and invalidations', () => {
  const cache = new AccountScopedCache(200);
  for (let i = 0; i < 10_000; i += 1) {
    const key = `tasks:item:${i}`;
    cache.set('user-a', key, i, { now: i });
    if (i % 5 === 0) {
      cache.invalidateKey('user-a', key);
    }
  }
  assert.ok(cache.size('user-a') <= 200, `entries exceeded cap: ${cache.size('user-a')}`);
  assert.ok(
    cache.metadataSize('user-a') <= 250,
    `metadata grew unbounded across 10k keys: ${cache.metadataSize('user-a')}`,
  );
});
