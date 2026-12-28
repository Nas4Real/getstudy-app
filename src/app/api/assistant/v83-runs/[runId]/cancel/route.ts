import { NextResponse } from 'next/server';
import { serverSupabase } from '@/lib/supabase/server';
import { requireVerifiedSession } from '@/lib/auth/session-assurance';
import { verifySameOriginIfPresent } from '@/lib/ai/assistant-tools-http';

export const dynamic = 'force-dynamic';

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * POST /api/assistant/v83-runs/[runId]/cancel
 * Atomically cancels an in-flight V8.3 run owned by the caller without corrupting an
 * already-published run or interfering with financial ledger settlement.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ runId: string }> },
) {
  if (!verifySameOriginIfPresent(request)) {
    return NextResponse.json({ error: 'forbidden_origin' }, { status: 403, headers: NO_STORE_HEADERS });
  }

  const supabase = await serverSupabase();
  const auth = await requireVerifiedSession(supabase);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.reason }, { status: auth.status, headers: NO_STORE_HEADERS });
  }

  const { runId } = await context.params;
  if (!UUID_RE.test(runId)) {
    return NextResponse.json({ error: 'invalid_run_id' }, { status: 400, headers: NO_STORE_HEADERS });
  }

  const { data, error } = await supabase.rpc('course_ai_v83_cancel_student_run', {
    p_run_id: runId,
    p_reason: 'user_cancelled',
  });
  if (error || !data || typeof data !== 'object' || Array.isArray(data)) {
    return NextResponse.json({ error: 'temporarily_unavailable' }, { status: 503, headers: NO_STORE_HEADERS });
  }

  const obj = data as Record<string, unknown>;
  if (obj.error === 'run_not_found') {
    return NextResponse.json({ error: 'not_found' }, { status: 404, headers: NO_STORE_HEADERS });
  }
  if (typeof obj.error === 'string') {
    return NextResponse.json({ error: obj.error }, { status: 400, headers: NO_STORE_HEADERS });
  }

  return NextResponse.json(obj, { status: 200, headers: NO_STORE_HEADERS });
}
