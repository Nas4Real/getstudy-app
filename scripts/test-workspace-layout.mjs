import { test } from 'node:test';
import assert from 'node:assert/strict';
import { daySegments, positionSessions } from '../src/components/calendar/calendarEvents.ts';
import { mapDeckSummary, summarizeDecks } from '../src/components/flashcards/summarizeDecks.ts';
import { reviewInterval } from '../src/components/flashcards/review.ts';
import { AccountScopedCache } from '../src/lib/workspace/cache.ts';
import { buildSafeSignedDownloadUrl } from '../src/lib/workspace/downloadUrl.ts';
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
