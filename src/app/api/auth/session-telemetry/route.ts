import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import { NextResponse } from 'next/server';
import { serverSupabase } from '@/lib/supabase/server';
import { getServiceRoleSupabase } from '@/lib/supabase/service';
import { withApiTelemetry } from '@/lib/observability';
import { UUID_PARAM_RE, verifySameOriginMutation } from '@/lib/ai/assistant-tools-http';

export const dynamic = 'force-dynamic';

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
};

function parseUserAgent(ua: string): { browser: string; os: string; deviceType: 'Desktop' | 'Mobile' | 'Tablet' } {
  const lower = ua.toLowerCase();
  const deviceType: 'Desktop' | 'Mobile' | 'Tablet' =
    /ipad|tablet|playbook|silk/.test(lower)
      ? 'Tablet'
      : /mobi|iphone|android/.test(lower)
        ? 'Mobile'
        : 'Desktop';

  const browser =
    /edg\//.test(lower)
      ? 'Edge'
      : /chrome\//.test(lower) && !/edg\//.test(lower)
        ? 'Chrome'
        : /firefox\//.test(lower)
          ? 'Firefox'
          : /safari\//.test(lower) && !/chrome\//.test(lower)
            ? 'Safari'
            : 'Browser';

  const os =
    /windows/.test(lower)
      ? 'Windows'
      : /mac os x|macintosh/.test(lower)
        ? 'macOS'
        : /iphone|ipad|ios/.test(lower)
          ? 'iOS'
          : /android/.test(lower)
            ? 'Android'
            : /linux/.test(lower)
              ? 'Linux'
              : 'Unknown OS';

  return { browser, os, deviceType };
}

function resolveClientIp(request: Request): string | null {
  const candidates = [
    request.headers.get('x-vercel-forwarded-for')?.split(',')[0]?.trim(),
    request.headers.get('x-real-ip')?.trim(),
  ];
  for (const raw of candidates) {
    if (raw && isIP(raw) !== 0) {
      return raw;
    }
  }
  return null;
}

/**
 * Advisory session diagnostics collector.
 * Enforces same-origin CSRF, live user verification (getUser) + verified JWT session_id binding (getClaims),
 * and writes exclusively through the server service_role RPC (gracefully skipping when service key or prod pepper is unset).
 */
export const POST = withApiTelemetry('auth.telemetry', 'record_session', async (request, telemetry) => {
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(4000)]);
  try {
    if (!verifySameOriginMutation(request)) {
      telemetry.setErrorCode('invalid_origin');
      return NextResponse.json({ error: 'invalid_origin' }, { status: 403, headers: NO_STORE_HEADERS });
    }

    const supabase = await serverSupabase(signal);
    const [{ data: authData, error: authError }, { data: claimsData, error: claimsError }] = await Promise.all([
      supabase.auth.getUser(),
      supabase.auth.getClaims(),
    ]);

    if (authError || !authData.user || authData.user.is_anonymous) {
      return NextResponse.json({ error: 'sign_in_required' }, { status: 401, headers: NO_STORE_HEADERS });
    }

    const sessionId =
      !claimsError &&
      claimsData?.claims &&
      claimsData.claims.sub === authData.user.id &&
      typeof claimsData.claims.session_id === 'string' &&
      UUID_PARAM_RE.test(claimsData.claims.session_id)
        ? claimsData.claims.session_id
        : null;

    if (!sessionId) {
      return NextResponse.json({ ok: false, skipped: true }, { status: 200, headers: NO_STORE_HEADERS });
    }

    const configuredPepper = process.env.SESSION_TELEMETRY_PEPPER?.trim() ?? '';
    if (process.env.VERCEL_ENV === 'production' && configuredPepper.length < 16) {
      return NextResponse.json({ ok: false, skipped: true }, { status: 200, headers: NO_STORE_HEADERS });
    }

    const serviceClient = getServiceRoleSupabase();
    if (!serviceClient) {
      return NextResponse.json({ ok: false, skipped: true }, { status: 200, headers: NO_STORE_HEADERS });
    }

    const ua = (request.headers.get('user-agent') ?? '').slice(0, 300);
    const { browser, os, deviceType } = parseUserAgent(ua);
    const city = (request.headers.get('x-vercel-ip-city') ?? '').trim();
    const country = (request.headers.get('x-vercel-ip-country') ?? '').trim();
    const locationLabel = [city, country].filter(Boolean).join(', ').slice(0, 120);
    const asn = (request.headers.get('x-vercel-ip-as-number') ?? '').trim().slice(0, 40);
    const clientIp = resolveClientIp(request);

    const pepper = configuredPepper || 'getstudy-local-advisory-pepper';
    const fingerprintHmac = `fp_${createHmac('sha256', pepper)
      .update(`${authData.user.id}|${browser}|${os}|${deviceType}`)
      .digest('hex')
      .slice(0, 24)}`;

    const { data, error } = await serviceClient.rpc('record_session_telemetry', {
      p_user_id: authData.user.id,
      p_session_id: sessionId,
      p_fingerprint_hmac: fingerprintHmac,
      p_browser: browser,
      p_os: os,
      p_device_type: deviceType,
      p_ip_address: clientIp ?? undefined,
      p_location_label: locationLabel,
      p_asn: asn,
      p_auth_method: 'Password',
    });

    if (error && (error.code === '42883' || error.code === 'PGRST202')) {
      return NextResponse.json({ ok: false, migrationRequired: true }, { status: 200, headers: NO_STORE_HEADERS });
    }
    if (
      error &&
      process.env.VERCEL_ENV !== 'production' &&
      /invalid api key|jwt|jwks|unauthorized/i.test(`${error.message ?? ''} ${error.hint ?? ''}`)
    ) {
      telemetry.setErrorCode('non_prod_service_key_mismatch');
      return NextResponse.json({ ok: false, skipped: true }, { status: 200, headers: NO_STORE_HEADERS });
    }
    if (error || !data || typeof data !== 'object' || 'error' in data) {
      return NextResponse.json({ error: 'temporarily_unavailable' }, { status: 503, headers: NO_STORE_HEADERS });
    }

    return NextResponse.json(data, { status: 200, headers: NO_STORE_HEADERS });
  } catch {
    telemetry.setErrorCode('session_telemetry_exception');
    return NextResponse.json({ error: 'temporarily_unavailable' }, { status: 503, headers: NO_STORE_HEADERS });
  }
});
