import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  DEFAULT_BATCH_LIMIT,
  MAX_BATCHES_PER_INVOCATION,
  runLedgerReconciliationSweep,
} from '../src/lib/ai/reconcile-runner.ts';

function estimateMonthlyRuns31Days(cronExpr) {
  const parts = cronExpr.trim().split(/\s+/);
  assert.equal(parts.length, 5, `expected 5-field cron expression, got: ${cronExpr}`);
  const [minute, hour, dom, month, dow] = parts;
  assert.equal(dom, '*', 'Hobby check expects daily/interval schedules with dom=*');
  assert.equal(month, '*', 'Hobby check expects month=*');
  assert.equal(dow, '*', 'Hobby check expects dow=*');

  if (minute.startsWith('*/') && hour === '*') {
    const step = Number.parseInt(minute.slice(2), 10);
    assert.ok(Number.isSafeInteger(step) && step >= 15, `Vercel Hobby cadence must be >= 15 min, got */${step}`);
    return Math.floor((60 / step) * 24 * 31);
  }
  if (/^\d+$/.test(minute) && /^\d+$/.test(hour)) {
    return 31;
  }
  throw new Error(`Unsupported cron pattern in test helper: ${cronExpr}`);
}

test('vercel.json uses modern Vercel Schedules (no legacy crons) within Hobby 15-min & 5,000/month limits', () => {
  const cfg = JSON.parse(readFileSync('vercel.json', 'utf8'));
  assert.equal(Object.hasOwn(cfg, 'crons'), false, 'legacy crons key must be removed to prevent double-firing');
  assert.ok(cfg.schedules && typeof cfg.schedules === 'object' && !Array.isArray(cfg.schedules));

  const names = Object.keys(cfg.schedules);
  assert.ok(names.includes('prune-telemetry'), 'prune-telemetry schedule must be configured');
  assert.ok(names.includes('reconcile-ai-ledger'), 'reconcile-ai-ledger schedule must be configured');
  assert.ok(names.includes('wake-pdf-indexer'), 'wake-pdf-indexer schedule must be configured');
  assert.ok(names.length <= 100, 'Hobby allows at most 100 static schedules per deployment');

  let totalMonthlyRuns = 0;
  for (const [name, entry] of Object.entries(cfg.schedules)) {
    assert.equal(entry.jitter, 15, `Vercel Hobby schedule "${name}" must set jitter: 15`);
    assert.equal(entry.requestMethod, 'GET', `path schedule "${name}" must explicitly set requestMethod: "GET"`);
    assert.equal(typeof entry.path, 'string');
    assert.ok(entry.path.startsWith('/api/'), `schedule "${name}" path must target /api/*`);
    const routeFile = `src/app${entry.path}/route.ts`;
    assert.equal(existsSync(routeFile), true, `scheduled route file must exist: ${routeFile}`);
    totalMonthlyRuns += estimateMonthlyRuns31Days(entry.schedule);
  }

  assert.equal(cfg.schedules['reconcile-ai-ledger'].schedule, '*/15 * * * *');
  assert.equal(cfg.schedules['prune-telemetry'].schedule, '0 3 * * *');
  assert.equal(cfg.schedules['wake-pdf-indexer'].schedule, '*/30 * * * *');
  assert.equal(
    totalMonthlyRuns,
    4495,
    'expected 2,976 reconcile + 31 prune + 1,488 wake-pdf-indexer = 4,495 monthly runs on 31-day month',
  );
  assert.ok(totalMonthlyRuns <= 5000, `monthly runs (${totalMonthlyRuns}) must fit inside Hobby 5,000/month limit`);
});

test('wake-pdf-indexer route enforces 404 fail-closed auth and no-store cache headers', () => {
  const routeSrc = readFileSync('src/app/api/ops/wake-pdf-indexer/route.ts', 'utf8');
  assert.match(routeSrc, /get_pdf_index_health/);
  assert.match(routeSrc, /triggerPdfIndexerWake/);
  assert.match(routeSrc, /status:\s*404/);
  assert.match(routeSrc, /'Cache-Control':\s*'private, no-store'/);
  assert.match(routeSrc, /export const GET = handleWakePdfIndexer/);
  assert.match(routeSrc, /export const POST = handleWakePdfIndexer/);
});

test('reconcile-ai-ledger route emits differentiated outcome tag (ok | skipped_busy | has_more) and preserves 404 fail-closed auth', () => {
  const routeSrc = readFileSync('src/app/api/ops/reconcile-ai-ledger/route.ts', 'utf8');
  assert.match(routeSrc, /runLedgerReconciliationSweep/);
  assert.match(routeSrc, /outcome:\s*sweep\.outcome/);
  assert.match(routeSrc, /status:\s*404/);
  assert.match(routeSrc, /Cache-Control':\s*'private, no-store'/);
  assert.match(routeSrc, /export const GET = handleReconcile/);
  assert.match(routeSrc, /export const POST = handleReconcile/);
});

test('runLedgerReconciliationSweep differentiates ok, skipped_busy, and has_more across multi-batch sweeps', async () => {
  // 1. Multi-batch clean completion -> outcome: 'ok'
  let calls = 0;
  const cleanSweep = await runLedgerReconciliationSweep({
    rpc: async (fn, args) => {
      assert.equal(fn, 'course_ai_sweep_stale_ledger_attempts');
      assert.equal(args.p_batch_limit, DEFAULT_BATCH_LIMIT);
      calls += 1;
      if (calls === 1) {
        return {
          data: {
            releasedReservedCount: 3,
            quarantinedSendingCount: 2,
            hasMore: true,
            uncertainCount: 2,
            overdueUncertainCount: 0,
            oldestUncertainAgeSeconds: 60,
          },
          error: null,
        };
      }
      return {
        data: {
          releasedReservedCount: 1,
          quarantinedSendingCount: 0,
          hasMore: false,
          uncertainCount: 2,
          overdueUncertainCount: 0,
          oldestUncertainAgeSeconds: 60,
        },
        error: null,
      };
    },
  });
  assert.equal(cleanSweep.ok, true);
  assert.equal(cleanSweep.outcome, 'ok');
  assert.equal(cleanSweep.batchesExecuted, 2);
  assert.equal(cleanSweep.releasedReservedCount, 4);
  assert.equal(cleanSweep.quarantinedSendingCount, 2);
  assert.equal(cleanSweep.skippedBusy, false);
  assert.equal(cleanSweep.hasMore, false);

  // 2. Lock contention -> outcome: 'skipped_busy' (MUST NOT emit 'ok')
  const busySweep = await runLedgerReconciliationSweep({
    rpc: async () => ({
      data: { skipped: 'busy', uncertainCount: 5, overdueUncertainCount: 1, oldestUncertainAgeSeconds: 1200 },
      error: null,
    }),
  });
  assert.equal(busySweep.ok, true);
  assert.equal(busySweep.outcome, 'skipped_busy');
  assert.equal(busySweep.skippedBusy, true);
  assert.equal(busySweep.hasMore, false);

  // 3. Max batches exhausted while backlog remains -> outcome: 'has_more' (MUST NOT emit 'ok')
  const cappedSweep = await runLedgerReconciliationSweep({
    rpc: async () => ({
      data: { releasedReservedCount: 50, quarantinedSendingCount: 0, hasMore: true },
      error: null,
    }),
  });
  assert.equal(cappedSweep.ok, true);
  assert.equal(cappedSweep.outcome, 'has_more');
  assert.equal(cappedSweep.batchesExecuted, MAX_BATCHES_PER_INVOCATION);
  assert.equal(cappedSweep.releasedReservedCount, MAX_BATCHES_PER_INVOCATION * 50);
  assert.equal(cappedSweep.hasMore, true);
});

test('concurrent multi-batch reconciliation invocations serialize cleanly via advisory lock with zero double-release and preserve uncertain holds', async () => {
  // Simulated ledger with 4 stale reserved attempts, 3 stale sending attempts, and 2 already-uncertain attempts
  const rows = [
    { id: 'r1', state: 'reserved', releasedCount: 0 },
    { id: 'r2', state: 'reserved', releasedCount: 0 },
    { id: 'r3', state: 'reserved', releasedCount: 0 },
    { id: 'r4', state: 'reserved', releasedCount: 0 },
    { id: 's1', state: 'sending', quarantinedCount: 0 },
    { id: 's2', state: 'sending', quarantinedCount: 0 },
    { id: 's3', state: 'sending', quarantinedCount: 0 },
    { id: 'u1', state: 'uncertain_quarantined', releasedCount: 0 },
    { id: 'u2', state: 'uncertain_quarantined', releasedCount: 0 },
  ];

  let advisoryLockHeld = false;
  const rpcClient = {
    rpc: async (_fn, args) => {
      if (advisoryLockHeld) {
        return { data: { skipped: 'busy', uncertainCount: rows.filter((r) => r.state === 'uncertain_quarantined').length }, error: null };
      }
      advisoryLockHeld = true;
      try {
        // Yield to event loop so overlapping concurrent invocation collides with the held lock
        await new Promise((r) => setTimeout(r, 15));
        const limit = args.p_batch_limit;
        let released = 0;
        let quarantined = 0;
        let processed = 0;
        for (const row of rows) {
          if (processed >= limit) break;
          if (row.state === 'reserved') {
            row.state = 'released';
            row.releasedCount += 1;
            released += 1;
            processed += 1;
          } else if (row.state === 'sending') {
            row.state = 'uncertain_quarantined';
            row.quarantinedCount += 1;
            quarantined += 1;
            processed += 1;
          }
        }
        const remaining = rows.some((r) => r.state === 'reserved' || r.state === 'sending');
        return {
          data: {
            releasedReservedCount: released,
            quarantinedSendingCount: quarantined,
            hasMore: remaining,
            uncertainCount: rows.filter((r) => r.state === 'uncertain_quarantined').length,
            overdueUncertainCount: 2,
            oldestUncertainAgeSeconds: 1100,
          },
          error: null,
        };
      } finally {
        advisoryLockHeld = false;
      }
    },
  };

  // Launch two concurrent multi-batch invocations (batchLimit=2 forces multiple batches per sweep)
  const [invA, invB] = await Promise.all([
    runLedgerReconciliationSweep(rpcClient, { batchLimit: 2 }),
    runLedgerReconciliationSweep(rpcClient, { batchLimit: 2 }),
  ]);

  assert.equal(invA.ok, true);
  assert.equal(invB.ok, true);
  // Exactly one should have encountered busy contention while the other swept or both alternated between batches without corrupting accounting
  const totalReleased = invA.releasedReservedCount + invB.releasedReservedCount;
  const totalQuarantined = invA.quarantinedSendingCount + invB.quarantinedSendingCount;
  assert.equal(totalReleased, 4, 'every stale reserved attempt must be released exactly once');
  assert.equal(totalQuarantined, 3, 'every stale sending attempt must be quarantined exactly once');
  assert.ok(
    invA.outcome === 'skipped_busy' || invB.outcome === 'skipped_busy',
    'overlapping concurrent invocation must observe skipped_busy on lock contention',
  );
  // Verify zero double-release and that pre-existing uncertain holds were NEVER released
  for (const r of rows.filter((x) => x.id.startsWith('r'))) {
    assert.equal(r.state, 'released');
    assert.equal(r.releasedCount, 1);
  }
  for (const u of rows.filter((x) => x.id.startsWith('u'))) {
    assert.equal(u.state, 'uncertain_quarantined', 'stale_sweep must NEVER auto-release provider_uncertain holds');
    assert.equal(u.releasedCount, 0);
  }
});
