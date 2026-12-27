import { zeroOracleMethodNotFound } from '@/lib/admin/zero-oracle-methods';
import { NextResponse } from 'next/server';
import { serverSupabase } from '@/lib/supabase/server';
import { requireVerifiedSession } from '@/lib/auth/session-assurance';
import { withServerApiTelemetry } from '@/lib/observability-server';
import { verifySameOriginIfPresent } from '@/lib/ai/assistant-tools-http';

export const dynamic = 'force-dynamic';

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
};

function isMissingRpcError(err: { code?: string; message?: string } | null): boolean {
  if (!err) return false;
  return err.code === '42883' || err.code === 'PGRST202' || (err.message ?? '').includes('Could not find the function');
}

export const GET = withServerApiTelemetry('admin.analytics', 'analytics_snapshot', async (request, telemetry) => {
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(4000)]);
  let isAdminConfirmed = false;
  try {
    const supabase = await serverSupabase(signal);
    const session = await requireVerifiedSession(supabase, { signal });
    if (!session.ok) {
      return NextResponse.json({ error: 'not_found' }, { status: 404, headers: NO_STORE_HEADERS });
    }

    const { data: actorData, error: actorError } = await supabase.rpc('course_ai_admin_actor');
    if (
      actorError ||
      !actorData ||
      typeof actorData !== 'object' ||
      Array.isArray(actorData) ||
      typeof (actorData as { role?: unknown }).role !== 'string'
    ) {
      return NextResponse.json({ error: 'not_found' }, { status: 404, headers: NO_STORE_HEADERS });
    }
    isAdminConfirmed = true;

    if (!verifySameOriginIfPresent(request)) {
      return NextResponse.json({ error: 'invalid_origin' }, { status: 403, headers: NO_STORE_HEADERS });
    }

    const url = new URL(request.url);
    const rawDays = Number.parseInt(url.searchParams.get('days') ?? '30', 10);
    const days = rawDays === 7 || rawDays === 30 || rawDays === 90 ? rawDays : 30;

    const { data, error } = await supabase.rpc('admin_get_analytics_snapshot', {
      p_days: days,
    });
    if (isMissingRpcError(error)) {
      return NextResponse.json(
        { live: false, migrationRequired: true },
        { status: 200, headers: NO_STORE_HEADERS },
      );
    }
    if (error || !data || typeof data !== 'object' || 'error' in data) {
      return NextResponse.json({ error: 'temporarily_unavailable' }, { status: 503, headers: NO_STORE_HEADERS });
    }

    return NextResponse.json({ live: true, migrationRequired: false, ...data }, { status: 200, headers: NO_STORE_HEADERS });
  } catch (err) {
    if (!isAdminConfirmed) {
      return NextResponse.json({ error: 'not_found' }, { status: 404, headers: NO_STORE_HEADERS });
    }
    if (!signal.aborted) {
      telemetry.captureError(err, 'admin_analytics_exception');
    } else {
      telemetry.setErrorCode('admin_analytics_exception');
    }
    return NextResponse.json({ error: 'temporarily_unavailable' }, { status: 503, headers: NO_STORE_HEADERS });
  }
}, { routeTemplate: '/api/admin/analytics', suppressRequestIdOn404: true });

export const POST = zeroOracleMethodNotFound;
export const PUT = zeroOracleMethodNotFound;
export const PATCH = zeroOracleMethodNotFound;
export const DELETE = zeroOracleMethodNotFound;
export const OPTIONS = zeroOracleMethodNotFound;
export const HEAD = zeroOracleMethodNotFound;
