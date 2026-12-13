import { serverSupabase } from '@/lib/supabase/server';

const ALLOWED_ENVS = new Set(['local', 'staging', 'production']);

function jsonNoStore(status: number, body: unknown) {
  return Response.json(body, {
    status,
    headers: {
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

export async function GET(request: Request) {
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(4000)]);
  try {
    const supabase = await serverSupabase(signal);
    const { data: authData, error: authError } = await supabase.auth.getUser();
    if (authError || !authData.user || authData.user.is_anonymous) {
      return jsonNoStore(404, { error: 'not_found' });
    }

    // Fail closed to 404 for non-admins before surfacing 403/400 (prevents route-existence oracle; ADM-01).
    const url = new URL(request.url);
    const env = url.searchParams.get('env') ?? 'local';
    const lookupEnv = ALLOWED_ENVS.has(env) ? env : 'local';

    const { data, error } = await supabase.rpc('course_ai_admin_overview', {
      p_environment: lookupEnv,
    });
    if (error || data === null || typeof data !== 'object' || Array.isArray(data)) {
      return jsonNoStore(404, { error: 'not_found' });
    }
    if (request.headers.get('sec-fetch-site') === 'cross-site') {
      return jsonNoStore(403, { error: 'invalid_origin' });
    }
    if (!ALLOWED_ENVS.has(env) || 'error' in data) {
      return jsonNoStore(400, { error: 'invalid_request' });
    }
    return jsonNoStore(200, data);
  } catch {
    // Fail closed to 404 on auth/DB outages to match /admin/ai and never reveal admin surface.
    return jsonNoStore(404, { error: 'not_found' });
  }
}
