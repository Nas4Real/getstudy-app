import { createHash, timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { getServiceRoleSupabase } from '@/lib/supabase/service';
import {
  DEFAULT_STALE_RESERVED_SECONDS,
  DEFAULT_STALE_SENDING_SECONDS,
  runContinuousGoDriftCheck,
  runLedgerReconciliationSweep,
  type ReconcileRpcClient,
} from '@/lib/ai/reconcile-runner';
import { computeAiRuntimeContractSha256 } from '@/lib/ai/runtime-contract';
import { resolveLiveTutorRuntimeConfig } from '@/lib/ai/live-tutor';
import { logServerEvent } from '@/lib/observability';
import { captureServerError, emitServerMetric } from '@/lib/observability-server';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
};

const OVERDUE_BACKLOG_WARN_SECONDS = 900; // 15 minutes

function constantTimeBearerEquals(provided: string | null, expectedSecret: string): boolean {
  if (!provided) return false;
  const a = createHash('sha256').update(provided, 'utf8').digest();
  const b = createHash('sha256').update(`Bearer ${expectedSecret}`, 'utf8').digest();
  return timingSafeEqual(a, b);
}

/**
 * Authenticated durable AI ledger reconciliation runner (Stage 2 Slice 2.1a — C01, C41, C42).
 * Scheduled via Vercel Schedules (every 15 minutes, jitter 15 on Hobby) and/or an optional
 * 5-minute external companion timer using `Authorization: Bearer $CRON_SECRET`.
 * Fails closed with 404 whenever CRON_SECRET is unset (<16 chars) or mismatched.
 *
 * Bounded recovery guarantees:
 * - Releases abandoned 'reserved' attempts past TTL (proving zero dispatch occurred).
 * - Transitions stale 'sending' attempts past TTL to 'uncertain_quarantined' (quarantine_reason='stale_sweep'),
 *   preserving budget holds without disabling shared provider endpoints.
 * - Loops with bounded batch continuation (max 10 batches, 45s monotonic wall budget) and overlap protection.
 * - Emits differentiated `ai.reconcile.runs` outcome tags (`ok` | `skipped_busy` | `has_more` | `unavailable` | `error`)
 *   so monitoring alerts on `outcome="ok"` measure genuine completed sweeps.
 */
async function handleReconcile(request: Request) {
  const startedAtMs = performance.now();
  const secret = process.env.CRON_SECRET?.trim() ?? '';
  if (secret.length < 16 || !constantTimeBearerEquals(request.headers.get('authorization'), secret)) {
    return NextResponse.json({ error: 'not_found' }, { status: 404, headers: NO_STORE_HEADERS });
  }

  const serviceClient = getServiceRoleSupabase();
  if (!serviceClient) {
    const durationMs = Math.max(0, Math.round(performance.now() - startedAtMs));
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

  try {
    const rpcClient = serviceClient as unknown as ReconcileRpcClient;
    const sweep = await runLedgerReconciliationSweep(rpcClient, {
      staleSendingSeconds,
      staleReservedSeconds,
    });

    if (!sweep.ok) {
      const durationMs = Math.max(0, Math.round(performance.now() - startedAtMs));
      logServerEvent({
        level: 'error',
        scope: 'ops.reconcile',
        event: 'reconcile_ai_ledger',
        status: 503,
        durationMs,
        outcome: 'unavailable',
        errorCode: sweep.errorCode,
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

    const durationMs = Math.max(0, Math.round(performance.now() - startedAtMs));
    const level =
      sweep.overdueUncertainCount > 0 ||
      sweep.oldestUncertainAgeSeconds >= OVERDUE_BACKLOG_WARN_SECONDS ||
      sweep.outcome !== 'ok'
        ? 'warn'
        : 'info';

    logServerEvent({
      level,
      scope: 'ops.reconcile',
      event: sweep.outcome === 'ok' ? 'reconcile_ai_ledger' : `reconcile_ai_ledger_${sweep.outcome}`,
      status: 200,
      durationMs,
      outcome: 'ok',
      errorCode:
        sweep.overdueUncertainCount > 0
          ? 'uncertain_backlog_overdue'
          : sweep.skippedBusy
            ? 'reconcile_skipped_busy'
            : sweep.hasMore
              ? 'reconcile_incomplete_batch'
              : undefined,
      entryPoint: 'cron',
    });
    emitServerMetric('ai.reconcile.runs', 1, {
      scope: 'ops.reconcile',
      route: '/api/ops/reconcile-ai-ledger',
      outcome: sweep.outcome,
      entry_point: 'cron',
    });
    emitServerMetric('ai.reconcile.duration_ms', durationMs, {
      scope: 'ops.reconcile',
      route: '/api/ops/reconcile-ai-ledger',
      outcome: sweep.outcome,
    });
    if (sweep.releasedReservedCount > 0) {
      emitServerMetric('ai.reconcile.swept', sweep.releasedReservedCount, {
        scope: 'ops.reconcile',
        route: '/api/ops/reconcile-ai-ledger',
        mode: 'released_reserved',
      });
    }
    if (sweep.quarantinedSendingCount > 0) {
      emitServerMetric('ai.reconcile.swept', sweep.quarantinedSendingCount, {
        scope: 'ops.reconcile',
        route: '/api/ops/reconcile-ai-ledger',
        mode: 'quarantined_sending',
      });
    }
    if (sweep.oldestUncertainAgeSeconds > 0) {
      emitServerMetric('ai.reconcile.backlog_age_sec', sweep.oldestUncertainAgeSeconds, {
        scope: 'ops.reconcile',
        route: '/api/ops/reconcile-ai-ledger',
      });
    }

    // Continuous post-GO drift enforcement (F14 / A03) piggybacked on existing */15 schedule (0 extra schedules).
    const runtimeEnv = resolveLiveTutorRuntimeConfig().environment;
    const driftCheck = runtimeEnv
      ? await runContinuousGoDriftCheck(rpcClient, {
          environment: runtimeEnv,
          runtimeContractSha256: computeAiRuntimeContractSha256(),
        })
      : null;

    if (driftCheck) {
      emitServerMetric('ai.reconcile.drift_check', 1, {
        scope: 'ops.reconcile',
        route: '/api/ops/reconcile-ai-ledger',
        outcome: driftCheck.ok ? driftCheck.driftStatus : 'unavailable',
      });
      if (driftCheck.ok && driftCheck.reverted) {
        logServerEvent({
          level: 'error',
          scope: 'ops.reconcile',
          event: 'continuous_go_drift_reverted',
          status: 200,
          durationMs,
          outcome: 'error',
          errorCode: driftCheck.driftReasons[0]?.slice(0, 48) ?? 'go_drift_reverted',
          entryPoint: 'cron',
        });
      }
    }

    return NextResponse.json(
      {
        ok: true,
        outcome: sweep.outcome,
        skippedBusy: sweep.skippedBusy,
        batchesExecuted: sweep.batchesExecuted,
        releasedReservedCount: sweep.releasedReservedCount,
        quarantinedSendingCount: sweep.quarantinedSendingCount,
        hasMore: sweep.hasMore,
        uncertainCount: sweep.uncertainCount,
        overdueUncertainCount: sweep.overdueUncertainCount,
        oldestUncertainAgeSeconds: sweep.oldestUncertainAgeSeconds,
        oldestSendingAgeSeconds: sweep.oldestSendingAgeSeconds,
        oldestReservedAgeSeconds: sweep.oldestReservedAgeSeconds,
        driftCheck:
          driftCheck && driftCheck.ok
            ? {
                environment: driftCheck.environment,
                posture: driftCheck.posture,
                reverted: driftCheck.reverted,
                driftStatus: driftCheck.driftStatus,
                driftReasons: driftCheck.driftReasons,
                checkedAtUtc: driftCheck.checkedAtUtc,
              }
            : { driftStatus: 'unavailable' },
      },
      { status: 200, headers: NO_STORE_HEADERS },
    );
  } catch (err) {
    const durationMs = Math.max(0, Math.round(performance.now() - startedAtMs));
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
