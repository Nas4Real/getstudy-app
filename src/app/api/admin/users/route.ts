import { zeroOracleMethodNotFound } from '@/lib/admin/zero-oracle-methods';
import { NextResponse } from 'next/server';
import { serverSupabase } from '@/lib/supabase/server';
import { requireVerifiedSession } from '@/lib/auth/session-assurance';
import { canRolePerform } from '@/lib/ai/studio';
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

export const GET = withServerApiTelemetry('admin.users', 'list_users', async (request, telemetry) => {
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(4000)]);
  let isAdminConfirmed = false;
  try {
    const supabase = await serverSupabase(signal);
    const session = await requireVerifiedSession(supabase, { signal });
    if (!session.ok) {
      return NextResponse.json({ error: 'not_found' }, { status: 404, headers: NO_STORE_HEADERS });
    }

    // ADM-01 zero-oracle check via lightweight course_ai_admin_actor (enforces live_account_actor in Postgres)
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

    const actorRole = (actorData as { role: string }).role;
    if (!canRolePerform(actorRole, 'ai.usage.account.read')) {
      return NextResponse.json({ error: 'forbidden' }, { status: 403, headers: NO_STORE_HEADERS });
    }

    const url = new URL(request.url);
    const search = (url.searchParams.get('search') ?? '').trim().slice(0, 120) || null;
    const rawLimit = Number.parseInt(url.searchParams.get('limit') ?? '50', 10);
    const rawOffset = Number.parseInt(url.searchParams.get('offset') ?? '0', 10);
    const limit = Number.isSafeInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 100 ? rawLimit : 50;
    const offset = Number.isSafeInteger(rawOffset) && rawOffset >= 0 && rawOffset <= 10000 ? rawOffset : 0;

    const { data, error } = await supabase.rpc('admin_list_users', {
      p_search: search ?? undefined,
      p_limit: limit,
      p_offset: offset,
    });

    if (isMissingRpcError(error)) {
      return NextResponse.json(
        { live: false, migrationRequired: true, items: [], total: 0 },
        { status: 200, headers: NO_STORE_HEADERS },
      );
    }
    if (!error && data === null) {
      return NextResponse.json({ error: 'forbidden' }, { status: 403, headers: NO_STORE_HEADERS });
    }
    if (!error && data && typeof data === 'object' && 'error' in data) {
      const code = String((data as { error: unknown }).error);
      const status = code === 'forbidden' ? 403 : code === 'invalid_request' ? 400 : 503;
      return NextResponse.json({ error: code }, { status, headers: NO_STORE_HEADERS });
    }
    if (error || !data || typeof data !== 'object') {
      return NextResponse.json({ error: 'temporarily_unavailable' }, { status: 503, headers: NO_STORE_HEADERS });
    }

    return NextResponse.json({ live: true, migrationRequired: false, ...data }, { status: 200, headers: NO_STORE_HEADERS });
  } catch (err) {
    if (!isAdminConfirmed) {
      return NextResponse.json({ error: 'not_found' }, { status: 404, headers: NO_STORE_HEADERS });
    }
    if (!signal.aborted) {
      telemetry.captureError(err, 'admin_users_exception');
    } else {
      telemetry.setErrorCode('admin_users_exception');
    }
    return NextResponse.json({ error: 'temporarily_unavailable' }, { status: 503, headers: NO_STORE_HEADERS });
  }
}, { routeTemplate: '/api/admin/users', suppressRequestIdOn404: true });

export const POST = zeroOracleMethodNotFound;
export const PUT = zeroOracleMethodNotFound;
export const PATCH = zeroOracleMethodNotFound;
export const DELETE = zeroOracleMethodNotFound;
export const OPTIONS = zeroOracleMethodNotFound;
export const HEAD = zeroOracleMethodNotFound;
