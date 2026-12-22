import { createHash, timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { getServiceRoleSupabase } from '@/lib/supabase/service';
import { logServerEvent } from '@/lib/observability';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
};

function constantTimeBearerEquals(provided: string | null, expectedSecret: string): boolean {
  if (!provided) return false;
  const a = createHash('sha256').update(provided, 'utf8').digest();
  const b = createHash('sha256').update(`Bearer ${expectedSecret}`, 'utf8').digest();
  return timingSafeEqual(a, b);
}

/**
 * Scheduled daily 30-day PII & telemetry retention cron (invoked via Vercel Cron HTTP GET).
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
    logServerEvent({
      level: 'error',
      scope: 'ops.cron',
      event: 'prune_telemetry',
      status: 503,
      durationMs: Math.max(0, Date.now() - startedAtMs),
      outcome: 'unavailable',
      errorCode: 'service_role_unconfigured',
    });
    return NextResponse.json({ error: 'temporarily_unavailable' }, { status: 503, headers: NO_STORE_HEADERS });
  }

  try {
    const { data, error } = await serviceClient.rpc('prune_expired_telemetry', {
      p_batch_size: 5000,
      p_max_batches: 20,
    });

    if (error || !data || typeof data !== 'object') {
      logServerEvent({
        level: 'error',
        scope: 'ops.cron',
        event: 'prune_telemetry',
        status: 503,
        durationMs: Math.max(0, Date.now() - startedAtMs),
        outcome: 'unavailable',
        errorCode: 'prune_rpc_failed',
      });
      return NextResponse.json({ error: 'temporarily_unavailable' }, { status: 503, headers: NO_STORE_HEADERS });
    }

    logServerEvent({
      level: 'info',
      scope: 'ops.cron',
      event: 'prune_telemetry',
      status: 200,
      durationMs: Math.max(0, Date.now() - startedAtMs),
      outcome: 'ok',
    });

    return NextResponse.json({ ok: true, ...data }, { status: 200, headers: NO_STORE_HEADERS });
  } catch {
    logServerEvent({
      level: 'error',
      scope: 'ops.cron',
      event: 'prune_telemetry',
      status: 503,
      durationMs: Math.max(0, Date.now() - startedAtMs),
      outcome: 'error',
      errorCode: 'prune_exception',
    });
    return NextResponse.json({ error: 'temporarily_unavailable' }, { status: 503, headers: NO_STORE_HEADERS });
  }
}
