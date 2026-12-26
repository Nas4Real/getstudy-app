import { createHash, timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { getServiceRoleSupabase } from '@/lib/supabase/service';
import { logServerEvent } from '@/lib/observability';
import { captureServerError, emitServerMetric } from '@/lib/observability-server';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
};

const MAX_BATCHES_PER_INVOCATION = 10;
const WALL_BUDGET_MS = 45_000;
const OVERDUE_BACKLOG_WARN_SECONDS = 900; // 15 minutes
const DEFAULT_STALE_SENDING_SECONDS = 45;
const DEFAULT_STALE_RESERVED_SECONDS = 90;
const DEFAULT_BATCH_LIMIT = 50;

function constantTimeBearerEquals(provided: string | null, expectedSecret: string): boolean {
  if (!provided) return false;
  const a = createHash('sha256').update(provided, 'utf8').digest();
  const b = createHash('sha256').update(`Bearer ${expectedSecret}`, 'utf8').digest();
  return timingSafeEqual(a, b);
}

interface SweepBatchResult {
  readonly skipped?: string;
  readonly releasedReservedCount?: number;
  readonly quarantinedSendingCount?: number;
  readonly hasMore?: boolean;
  readonly uncertainCount?: number;
  readonly overdueUncertainCount?: number;
  readonly oldestUncertainAgeSeconds?: number;
  readonly oldestSendingAgeSeconds?: number;
  readonly oldestReservedAgeSeconds?: number;
}

/**
 * Authenticated durable AI ledger reconciliation runner (Stage 2 Slice 2.1a — C01, C41, C42).
 * Designed to run every 5 minutes (via Vercel Pro Cron or external scheduler with CRON_SECRET).
 * Fails closed with 404 whenever CRON_SECRET is unset (<16 chars) or mismatched.
 *
 * Bounded recovery guarantees:
 * - Releases abandoned 'reserved' attempts past TTL (proving zero dispatch occurred).
 * - Transitions stale 'sending' attempts past TTL to 'uncertain_quarantined' (quarantine_reason='stale_sweep'),
 *   preserving budget holds without disabling shared provider endpoints.
 * - Loops with bounded batch continuation (max 10 batches, 45s wall budget) and overlap protection.
 */
async function handleReconcile(request: Request) {
  const startedAtMs = Date.now();
  const secret = process.env.CRON_SECRET?.trim() ?? '';
  if (secret.length < 16 || !constantTimeBearerEquals(request.headers.get('authorization'), secret)) {
    return NextResponse.json({ error: 'not_found' }, { status: 404, headers: NO_STORE_HEADERS });
  }

  const serviceClient = getServiceRoleSupabase();
  if (!serviceClient) {
    const durationMs = Math.max(0, Date.now() - startedAtMs);
    logServerEvent({
      level: 'error',
      scope: 'ops.reconcile',
      event: 'reconcile_ai_ledger',
      status: 503,
      durationMs,
      outcome: 'unavailable',
      errorCode: 'service_role_unconfigured',
      entryPoint: 'cron',
    });
    emitServerMetric('ai.reconcile.runs', 1, {
      scope: 'ops.reconcile',
      route: '/api/ops/reconcile-ai-ledger',
      outcome: 'unavailable',
      entry_point: 'cron',
    });
    return NextResponse.json({ error: 'temporarily_unavailable' }, { status: 503, headers: NO_STORE_HEADERS });
  }

  const url = new URL(request.url);
  const rawSending = Number.parseInt(url.searchParams.get('staleSendingSeconds') ?? '', 10);
  const rawReserved = Number.parseInt(url.searchParams.get('staleReservedSeconds') ?? '', 10);
  const staleSendingSeconds =
    Number.isSafeInteger(rawSending) && rawSending >= 30 && rawSending <= 3600
      ? rawSending
      : DEFAULT_STALE_SENDING_SECONDS;
  const staleReservedSeconds =
    Number.isSafeInteger(rawReserved) && rawReserved >= 30 && rawReserved <= 3600
      ? rawReserved
      : DEFAULT_STALE_RESERVED_SECONDS;

  let totalReleased = 0;
  let totalQuarantined = 0;
  let batchesExecuted = 0;
  let skippedBusy = false;
  let hasMore = false;
  let lastSnapshot: SweepBatchResult = {};

  try {
    const rpcClient = serviceClient as unknown as {
      rpc: (
        fn: string,
        args: Record<string, unknown>,
      ) => Promise<{ data: unknown; error: { message?: string } | null }>;
    };

    for (let batch = 0; batch < MAX_BATCHES_PER_INVOCATION; batch += 1) {
      if (Date.now() - startedAtMs >= WALL_BUDGET_MS) {
        hasMore = true;
        break;
      }
      const { data, error } = await rpcClient.rpc('course_ai_sweep_stale_ledger_attempts', {
        p_stale_sending_seconds: staleSendingSeconds,
        p_stale_reserved_seconds: staleReservedSeconds,
        p_batch_limit: DEFAULT_BATCH_LIMIT,
      });
      if (error || !data || typeof data !== 'object' || Array.isArray(data)) {
        const durationMs = Math.max(0, Date.now() - startedAtMs);
        logServerEvent({
          level: 'error',
          scope: 'ops.reconcile',
          event: 'reconcile_ai_ledger',
          status: 503,
          durationMs,
          outcome: 'unavailable',
          errorCode: 'reconcile_rpc_failed',
          entryPoint: 'cron',
        });
        emitServerMetric('ai.reconcile.runs', 1, {
          scope: 'ops.reconcile',
          route: '/api/ops/reconcile-ai-ledger',
          outcome: 'unavailable',
          entry_point: 'cron',
        });
        return NextResponse.json({ error: 'temporarily_unavailable' }, { status: 503, headers: NO_STORE_HEADERS });
      }

      const res = data as SweepBatchResult;
      lastSnapshot = res;
      batchesExecuted += 1;

      if (res.skipped === 'busy') {
        skippedBusy = true;
        hasMore = false;
        break;
      }

      totalReleased += Number(res.releasedReservedCount ?? 0);
      totalQuarantined += Number(res.quarantinedSendingCount ?? 0);
      hasMore = res.hasMore === true;
      if (!hasMore) break;
    }

    const durationMs = Math.max(0, Date.now() - startedAtMs);
    const oldestUncertainAgeSeconds = Number(lastSnapshot.oldestUncertainAgeSeconds ?? 0);
    const overdueUncertainCount = Number(lastSnapshot.overdueUncertainCount ?? 0);
    const level =
      overdueUncertainCount > 0 || oldestUncertainAgeSeconds >= OVERDUE_BACKLOG_WARN_SECONDS
        ? 'warn'
        : 'info';

    logServerEvent({
      level,
      scope: 'ops.reconcile',
      event: 'reconcile_ai_ledger',
      status: 200,
      durationMs,
      outcome: 'ok',
      errorCode: overdueUncertainCount > 0 ? 'uncertain_backlog_overdue' : undefined,
      entryPoint: 'cron',
    });
    emitServerMetric('ai.reconcile.runs', 1, {
      scope: 'ops.reconcile',
      route: '/api/ops/reconcile-ai-ledger',
      outcome: 'ok',
      entry_point: 'cron',
    });
    emitServerMetric('ai.reconcile.duration_ms', durationMs, {
      scope: 'ops.reconcile',
      route: '/api/ops/reconcile-ai-ledger',
      outcome: 'ok',
    });
    if (totalReleased > 0) {
      emitServerMetric('ai.reconcile.swept', totalReleased, {
        scope: 'ops.reconcile',
        route: '/api/ops/reconcile-ai-ledger',
        mode: 'released_reserved',
      });
    }
    if (totalQuarantined > 0) {
      emitServerMetric('ai.reconcile.swept', totalQuarantined, {
        scope: 'ops.reconcile',
        route: '/api/ops/reconcile-ai-ledger',
        mode: 'quarantined_sending',
      });
    }
    if (oldestUncertainAgeSeconds > 0) {
      emitServerMetric('ai.reconcile.backlog_age_sec', oldestUncertainAgeSeconds, {
        scope: 'ops.reconcile',
        route: '/api/ops/reconcile-ai-ledger',
      });
    }

    return NextResponse.json(
      {
        ok: true,
        skippedBusy,
        batchesExecuted,
        releasedReservedCount: totalReleased,
        quarantinedSendingCount: totalQuarantined,
        hasMore,
        uncertainCount: Number(lastSnapshot.uncertainCount ?? 0),
        overdueUncertainCount,
        oldestUncertainAgeSeconds,
        oldestSendingAgeSeconds: Number(lastSnapshot.oldestSendingAgeSeconds ?? 0),
        oldestReservedAgeSeconds: Number(lastSnapshot.oldestReservedAgeSeconds ?? 0),
      },
      { status: 200, headers: NO_STORE_HEADERS },
    );
  } catch (err) {
    const durationMs = Math.max(0, Date.now() - startedAtMs);
    logServerEvent({
      level: 'error',
      scope: 'ops.reconcile',
      event: 'reconcile_ai_ledger',
      status: 503,
      durationMs,
      outcome: 'error',
      errorCode: 'reconcile_exception',
      entryPoint: 'cron',
    });
    emitServerMetric('ai.reconcile.runs', 1, {
      scope: 'ops.reconcile',
      route: '/api/ops/reconcile-ai-ledger',
      outcome: 'error',
      entry_point: 'cron',
    });
    captureServerError(err, {
      scope: 'ops.reconcile',
      routeTemplate: '/api/ops/reconcile-ai-ledger',
      errorCode: 'reconcile_exception',
    });
    return NextResponse.json({ error: 'temporarily_unavailable' }, { status: 503, headers: NO_STORE_HEADERS });
  }
}

export const GET = handleReconcile;
export const POST = handleReconcile;
