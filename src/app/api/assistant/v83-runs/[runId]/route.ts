import { NextResponse } from 'next/server';
import { serverSupabase } from '@/lib/supabase/server';
import { requireVerifiedSession } from '@/lib/auth/session-assurance';

export const dynamic = 'force-dynamic';

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * GET /api/assistant/v83-runs/[runId]
 * Fetches a single durable V8.3 run owned by the authenticated student.
 * Live source authorization is revalidated inside `course_ai_v83_get_run` on EVERY read.
 */
export async function GET(
  _request: Request,
  context: { params: Promise<{ runId: string }> },
) {
  const supabase = await serverSupabase();
  const auth = await requireVerifiedSession(supabase);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.reason }, { status: auth.status, headers: NO_STORE_HEADERS });
  }

  const { runId } = await context.params;
  if (!UUID_RE.test(runId)) {
    return NextResponse.json({ error: 'invalid_run_id' }, { status: 400, headers: NO_STORE_HEADERS });
  }

  const { data, error } = await supabase.rpc('course_ai_v83_get_run', { p_run_id: runId });
  if (error) {
    return NextResponse.json({ error: 'temporarily_unavailable' }, { status: 503, headers: NO_STORE_HEADERS });
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return NextResponse.json({ error: 'not_found' }, { status: 404, headers: NO_STORE_HEADERS });
  }

  return NextResponse.json({ run: data }, { status: 200, headers: NO_STORE_HEADERS });
}
