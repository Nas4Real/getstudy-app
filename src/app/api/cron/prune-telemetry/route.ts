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

const PRUNE_TARGETS = [
  'session_metadata',
  'run_stage_metrics',
  'safety_events',
  'worker_heartbeats',
  'index_job_metrics',
  'staged_pdf_batches',
  'ai_action_proposals',
  'proactive_coach_offers',
  'v83_runs',
] as const;

type PruneTarget = (typeof PRUNE_TARGETS)[number];

const DEFAULT_WALL_BUDGET_MS = 45_000;
const MIN_REMAINING_GUARD_MS = 12_000;
const DEFAULT_BATCH_SIZE = 5000;
const MAX_STEPS_PER_INVOCATION = 21;

function constantTimeBearerEquals(provided: string | null, expectedSecret: string): boolean {
  if (!provided) return false;
  const a = createHash('sha256').update(provided, 'utf8').digest();
  const b = createHash('sha256').update(`Bearer ${expectedSecret}`, 'utf8').digest();
  return timingSafeEqual(a, b);
}

interface StepResult {
  table?: string;
  deleted?: number;
  hasMore?: boolean;
  skipped?: string | null;
}

/**
 * Scheduled daily 30-day PII & telemetry retention cron (invoked via Vercel Cron HTTP GET).
 * Uses persisted round-robin cursor across 8 closed tables with a 45s wall budget and 12s
 * remaining-time guard so tables #5-#8 can never starve (H23 / Fault #10).
 * Fails closed with 404 whenever CRON_SECRET is unset (<16 chars) or mismatched.
 */
export async function GET(request: Request) {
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
      scope: 'ops.cron',
      event: 'prune_telemetry',
      entryPoint: 'cron',
      status: 503,
      durationMs,
      outcome: 'unavailable',
      errorCode: 'service_role_unconfigured',
    });
    emitServerMetric('ops.prune.runs', 1, { outcome: 'unavailable' });
    return NextResponse.json({ error: 'temporarily_unavailable' }, { status: 503, headers: NO_STORE_HEADERS });
  }

  try {
    const cursorRes = await serviceClient.rpc('get_prune_telemetry_cursor');
    if (cursorRes.error) {
      throw new Error('prune_cursor_read_failed');
    }
    const rawStart = typeof cursorRes.data === 'number' && Number.isInteger(cursorRes.data)
      ? cursorRes.data
      : 0;
    const startIndex = ((rawStart % PRUNE_TARGETS.length) + PRUNE_TARGETS.length) % PRUNE_TARGETS.length;

    const deletedByTable: Record<PruneTarget, number> = {
      session_metadata: 0,
      run_stage_metrics: 0,
      safety_events: 0,
      worker_heartbeats: 0,
      index_job_metrics: 0,
      staged_pdf_batches: 0,
      ai_action_proposals: 0,
      proactive_coach_offers: 0,
      v83_runs: 0,
    };
    const busyTables: PruneTarget[] = [];
    const remainingWork = new Set<PruneTarget>(PRUNE_TARGETS);

    let nextCursor = startIndex;
    let stepsExecuted = 0;
    let totalDeleted = 0;
    let budgetExhausted = false;
    let cursorIdx = startIndex;

    while (stepsExecuted < MAX_STEPS_PER_INVOCATION && remainingWork.size > 0) {
      const elapsedMs = Date.now() - startedAtMs;
      if (stepsExecuted > 0 && DEFAULT_WALL_BUDGET_MS - elapsedMs < MIN_REMAINING_GUARD_MS) {
        budgetExhausted = true;
        break;
      }

      // Advance to the next table that still has potential work
      let target: PruneTarget | null = null;
      let targetIndex = cursorIdx;
      for (let offset = 0; offset < PRUNE_TARGETS.length; offset += 1) {
        const candidateIdx = (cursorIdx + offset) % PRUNE_TARGETS.length;
        const candidate = PRUNE_TARGETS[candidateIdx];
        if (remainingWork.has(candidate)) {
          target = candidate;
          targetIndex = candidateIdx;
          break;
        }
      }
      if (!target) break;

      const stepRes = await serviceClient.rpc('prune_expired_telemetry_step', {
        p_table: target,
        p_batch_size: DEFAULT_BATCH_SIZE,
      });

      if (stepRes.error || !stepRes.data || typeof stepRes.data !== 'object') {
        throw new Error('prune_step_rpc_failed');
      }

      const payload = stepRes.data as StepResult;
      const deleted = Number(payload.deleted ?? 0);
      const hasMore = Boolean(payload.hasMore);
      const skippedBusy = payload.skipped === 'busy';

      stepsExecuted += 1;
      if (skippedBusy) {
        if (!busyTables.includes(target)) busyTables.push(target);
        remainingWork.delete(target);
      } else {
        deletedByTable[target] += deleted;
        totalDeleted += deleted;
        if (!hasMore) {
          remainingWork.delete(target);
        }
      }

      // Always advance persisted cursor past the table just attempted so repeated tight budgets rotate cleanly.
      nextCursor = (targetIndex + 1) % PRUNE_TARGETS.length;
      cursorIdx = nextCursor;
      const advRes = await serviceClient.rpc('advance_prune_telemetry_cursor', {
        p_next_index: nextCursor,
      });
      if (advRes.error) {
        throw new Error('prune_cursor_advance_failed');
      }
    }

    const durationMs = Math.max(0, Date.now() - startedAtMs);
    const hasMore = remainingWork.size > 0 || busyTables.length > 0;

    logServerEvent({
      level: 'info',
      scope: 'ops.cron',
      event: 'prune_telemetry',
      entryPoint: 'cron',
      status: 200,
      durationMs,
      outcome: 'ok',
    });
    emitServerMetric('ops.prune.runs', 1, { outcome: budgetExhausted ? 'budget_paused' : 'ok' });
    emitServerMetric('ops.prune.duration_ms', durationMs, { outcome: 'ok' });
    if (totalDeleted > 0) {
      emitServerMetric('ops.prune.rows_pruned', totalDeleted, { outcome: 'ok' });
    }

    return NextResponse.json(
      {
        ok: true,
        startIndex,
        nextCursor,
        stepsExecuted,
        budgetExhausted,
        hasMore,
        busyTables,
        prunedSessions: deletedByTable.session_metadata,
        prunedRunMetrics: deletedByTable.run_stage_metrics,
        prunedSafetyEvents: deletedByTable.safety_events,
        prunedHeartbeats: deletedByTable.worker_heartbeats,
        prunedJobMetrics: deletedByTable.index_job_metrics,
        prunedStagedBatches: deletedByTable.staged_pdf_batches,
        expiredProposals: deletedByTable.ai_action_proposals,
        prunedProactiveOffers: deletedByTable.proactive_coach_offers,
        prunedV83Runs: deletedByTable.v83_runs,
        totalDeleted,
      },
      { status: 200, headers: NO_STORE_HEADERS },
    );
  } catch (err) {
    const durationMs = Math.max(0, Date.now() - startedAtMs);
    const errorCode = err instanceof Error && /^prune_[a-z_]+$/.test(err.message)
      ? err.message
      : 'prune_exception';
    captureServerError(err, { scope: 'ops.cron', routeTemplate: '/api/cron/prune-telemetry', errorCode });
    logServerEvent({
      level: 'error',
      scope: 'ops.cron',
      event: 'prune_telemetry',
      entryPoint: 'cron',
      status: 503,
      durationMs,
      outcome: 'error',
      errorCode,
    });
    emitServerMetric('ops.prune.runs', 1, { outcome: 'error' });
    return NextResponse.json({ error: 'temporarily_unavailable' }, { status: 503, headers: NO_STORE_HEADERS });
  }
}
