import { NextResponse } from 'next/server';
import { getServiceRoleSupabase } from '@/lib/supabase/service';
import {
  constantTimeBearerEquals,
  triggerPdfIndexerWake,
} from '@/lib/ai/pdf-indexer-client';
import { warmRemoteEmbeddingService } from '@/lib/ai/local-embeddings';
import { logServerEvent } from '@/lib/observability';
import { captureServerError, emitServerMetric } from '@/lib/observability-server';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
};
const QUEUE_AGE_ALERT_SECONDS = 900; // 15 minutes

interface PdfIndexHealthPayload {
  readonly ingestion_enabled?: boolean;
  readonly queue?: {
    readonly queued_count?: number;
    readonly in_flight_count?: number;
    readonly archived_failed_count?: number;
    readonly oldest_queued_age_seconds?: number;
    readonly queue_age_alert?: boolean;
    readonly distinct_owners_queued?: number;
    readonly active_leases_count?: number;
  };
}

/**
 * Scheduled 30-minute PDF Indexer recovery & queue-health monitor (PR A2 Refinement #4).
 *
 * Scheduled via Vercel Schedules (`every 30 min`, `jitter: 15`) using `Authorization: Bearer $CRON_SECRET`.
 * Fails closed with 404 whenever CRON_SECRET is unset (< 16 chars) or mismatched.
 * Emits queue-age alerts whenever oldest_queued_age_seconds >= 900s and wakes the isolated
 * `getstudy-pdf-indexer` service whenever queued work exists.
 */
async function handleWakePdfIndexer(request: Request) {
  const startedAtMs = performance.now();
  const secret = process.env.CRON_SECRET?.trim() ?? '';
  if (secret.length < 16 || !constantTimeBearerEquals(request.headers.get('authorization'), secret)) {
    return NextResponse.json({ error: 'not_found' }, { status: 404, headers: NO_STORE_HEADERS });
  }

  const serviceClient = getServiceRoleSupabase();
  if (!serviceClient) {
    return NextResponse.json({ error: 'temporarily_unavailable' }, { status: 503, headers: NO_STORE_HEADERS });
  }

  try {
    const rpcClient = serviceClient as unknown as {
      rpc: (fn: string) => Promise<{ data: PdfIndexHealthPayload | null; error: { message?: string } | null }>;
    };
    const { data: health, error } = await rpcClient.rpc('get_pdf_index_health');
    if (error || !health) {
      logServerEvent({
        level: 'error',
        scope: 'ops.wake_pdf_indexer',
        event: 'pdf_health_lookup_failed',
        status: 503,
        durationMs: Math.max(0, Math.round(performance.now() - startedAtMs)),
        outcome: 'unavailable',
        errorCode: 'health_rpc_failed',
        entryPoint: 'cron',
      });
      return NextResponse.json({ error: 'temporarily_unavailable' }, { status: 503, headers: NO_STORE_HEADERS });
    }

    const queuedCount = Number(health.queue?.queued_count ?? 0);
    const inFlightCount = Number(health.queue?.in_flight_count ?? 0);
    const oldestAgeSec = Number(health.queue?.oldest_queued_age_seconds ?? 0);
    const queueAgeAlert = Boolean(health.queue?.queue_age_alert) || oldestAgeSec >= QUEUE_AGE_ALERT_SECONDS;
    const ingestionEnabled = health.ingestion_enabled !== false;

    emitServerMetric('pdf.queue.depth', queuedCount, {
      scope: 'ops.wake_pdf_indexer',
      route: '/api/ops/wake-pdf-indexer',
    });
    if (oldestAgeSec > 0) {
      emitServerMetric('pdf.queue.oldest_age_sec', oldestAgeSec, {
        scope: 'ops.wake_pdf_indexer',
        route: '/api/ops/wake-pdf-indexer',
      });
    }

    if (!ingestionEnabled) {
      emitServerMetric('pdf.queue.wake_runs', 1, {
        scope: 'ops.wake_pdf_indexer',
        route: '/api/ops/wake-pdf-indexer',
        outcome: 'ingestion_disabled',
      });
      return NextResponse.json(
        {
          ok: true,
          outcome: 'ingestion_disabled',
          queuedCount,
          inFlightCount,
          oldestQueuedAgeSeconds: oldestAgeSec,
          queueAgeAlert,
        },
        { status: 200, headers: NO_STORE_HEADERS },
      );
    }

    // Piggyback zero-PII embedding container warm-up onto the existing 30-min schedule (0 new schedules).
    // Strictly isolated in local try/catch so embedding warm-up can never fail the PDF indexer wake.
    const warmEmbeddings = async () => {
      try {
        const warm = await warmRemoteEmbeddingService({
          oidcToken: request.headers.get('x-vercel-oidc-token'),
          timeoutMs: 12_000,
        });
        if (warm.outcome !== 'unconfigured') {
          emitServerMetric('embeddings.warm_ping', 1, {
            scope: 'ops.wake_pdf_indexer',
            route: '/api/ops/wake-pdf-indexer',
            outcome: warm.outcome,
          });
        }
        return warm.outcome;
      } catch {
        return 'unavailable' as const;
      }
    };

    if (queuedCount <= 0) {
      const embeddingsWarm = await warmEmbeddings();
      emitServerMetric('pdf.queue.wake_runs', 1, {
        scope: 'ops.wake_pdf_indexer',
        route: '/api/ops/wake-pdf-indexer',
        outcome: 'idle',
      });
      return NextResponse.json(
        {
          ok: true,
          outcome: 'idle',
          queuedCount: 0,
          inFlightCount,
          oldestQueuedAgeSeconds: oldestAgeSec,
          queueAgeAlert: false,
          embeddingsWarm,
        },
        { status: 200, headers: NO_STORE_HEADERS },
      );
    }

    const [wake, embeddingsWarm] = await Promise.all([
      triggerPdfIndexerWake({
        oidcToken: request.headers.get('x-vercel-oidc-token'),
        maxJobs: 6,
        wallBudgetSeconds: 200,
        timeoutMs: 220_000,
      }),
      warmEmbeddings(),
    ]);
    const outcome = wake.ok
      ? 'woken'
      : wake.outcome === 'unconfigured'
        ? 'indexer_unconfigured'
        : 'wake_failed';
    const durationMs = Math.max(0, Math.round(performance.now() - startedAtMs));

    logServerEvent({
      level: queueAgeAlert || outcome === 'wake_failed' ? 'warn' : 'info',
      scope: 'ops.wake_pdf_indexer',
      event: queueAgeAlert ? 'pdf_queue_age_alert' : 'pdf_indexer_recovery_wake',
      status: 200,
      durationMs,
      outcome: wake.ok || outcome === 'indexer_unconfigured' ? 'ok' : 'unavailable',
      errorCode: queueAgeAlert ? 'pdf_queue_age_exceeded' : wake.ok ? undefined : wake.outcome,
      entryPoint: 'cron',
    });
    emitServerMetric('pdf.queue.wake_runs', 1, {
      scope: 'ops.wake_pdf_indexer',
      route: '/api/ops/wake-pdf-indexer',
      outcome,
    });

    return NextResponse.json(
      {
        ok: true,
        outcome,
        queuedCount,
        inFlightCount,
        oldestQueuedAgeSeconds: oldestAgeSec,
        queueAgeAlert,
        processed: wake.processed ?? 0,
        embeddingsWarm,
      },
      { status: 200, headers: NO_STORE_HEADERS },
    );
  } catch (err) {
    captureServerError(err, {
      scope: 'ops.wake_pdf_indexer',
      routeTemplate: '/api/ops/wake-pdf-indexer',
      errorCode: 'wake_pdf_indexer_exception',
    });
    return NextResponse.json({ error: 'temporarily_unavailable' }, { status: 503, headers: NO_STORE_HEADERS });
  }
}

export const GET = handleWakePdfIndexer;
export const POST = handleWakePdfIndexer;
