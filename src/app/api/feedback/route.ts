import { NextResponse } from 'next/server';
import { serverSupabase } from '@/lib/supabase/server';
import { withApiTelemetry } from '@/lib/observability';
import { readBoundedJsonBody, UUID_PARAM_RE, verifySameOriginMutation } from '@/lib/ai/assistant-tools-http';

export const dynamic = 'force-dynamic';

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
};

const ALLOWED_KINDS = new Set(['correction', 'thumbs_down', 'scholarship']);

export const POST = withApiTelemetry('student.feedback', 'submit_feedback', async (request, telemetry) => {
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(4000)]);
  try {
    if (!verifySameOriginMutation(request)) {
      telemetry.setErrorCode('invalid_origin');
      return NextResponse.json({ error: 'invalid_origin' }, { status: 403, headers: NO_STORE_HEADERS });
    }

    const contentType = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
    if (contentType !== 'application/json') {
      telemetry.setErrorCode('unsupported_media_type');
      return NextResponse.json({ error: 'unsupported_media_type' }, { status: 415, headers: NO_STORE_HEADERS });
    }

    const parsed = await readBoundedJsonBody(request, signal, 4096);
    if ('tooLarge' in parsed) {
      telemetry.setErrorCode('body_too_large');
      return NextResponse.json({ error: 'body_too_large' }, { status: 413, headers: NO_STORE_HEADERS });
    }
    if ('invalid' in parsed || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
      telemetry.setErrorCode('invalid_request');
      return NextResponse.json({ error: 'invalid_request' }, { status: 400, headers: NO_STORE_HEADERS });
    }

    const supabase = await serverSupabase(signal);
    // Fast-path JWT check; submit_student_feedback enforces course_ai.live_account_actor() against auth.sessions in Postgres.
    const { data: claimsData, error: claimsError } = await supabase.auth.getClaims();
    if (claimsError || !claimsData?.claims?.sub || claimsData.claims.is_anonymous === true) {
      telemetry.setErrorCode('sign_in_required');
      return NextResponse.json({ error: 'sign_in_required' }, { status: 401, headers: NO_STORE_HEADERS });
    }

    const body = parsed.value as Record<string, unknown>;
    const kind = typeof body.kind === 'string' ? body.kind.trim() : '';
    const summary = typeof body.summary === 'string' ? body.summary.trim() : '';
    const detail = typeof body.detail === 'string' ? body.detail.trim() : '';
    const rawRunId = typeof body.runId === 'string' && body.runId.trim() ? body.runId.trim() : null;

    if (
      !ALLOWED_KINDS.has(kind) ||
      summary.length < 1 ||
      summary.length > 240 ||
      detail.length > 2000 ||
      (rawRunId !== null && !UUID_PARAM_RE.test(rawRunId))
    ) {
      telemetry.setErrorCode('invalid_request');
      return NextResponse.json({ error: 'invalid_request' }, { status: 400, headers: NO_STORE_HEADERS });
    }

    const { data, error } = await supabase.rpc('submit_student_feedback', {
      p_kind: kind,
      p_summary: summary,
      p_detail: detail,
      p_run_id: rawRunId ?? undefined,
    });

    if (error && (error.code === '42883' || error.code === 'PGRST202')) {
      return NextResponse.json({ ok: false, migrationRequired: true }, { status: 200, headers: NO_STORE_HEADERS });
    }
    if (error || !data || typeof data !== 'object') {
      telemetry.setErrorCode('feedback_rpc_failed');
      return NextResponse.json({ error: 'temporarily_unavailable' }, { status: 503, headers: NO_STORE_HEADERS });
    }
    if ('error' in data) {
      const code = String((data as { error: unknown }).error);
      telemetry.setErrorCode(code);
      const status = code === 'rate_limited' ? 429 : code === 'sign_in_required' ? 401 : 400;
      return NextResponse.json({ error: code }, { status, headers: NO_STORE_HEADERS });
    }

    return NextResponse.json(data, { status: 201, headers: NO_STORE_HEADERS });
  } catch {
    telemetry.setErrorCode('feedback_exception');
    return NextResponse.json({ error: 'temporarily_unavailable' }, { status: 503, headers: NO_STORE_HEADERS });
  }
});
