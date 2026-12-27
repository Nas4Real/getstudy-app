import { zeroOracleMethodNotFound } from '@/lib/admin/zero-oracle-methods';
import { NextResponse } from 'next/server';
import { serverSupabase } from '@/lib/supabase/server';
import { requireVerifiedSession } from '@/lib/auth/session-assurance';
import { resolveAdminEnvironment } from '@/lib/admin/loadAdminDashboardData';
import { withServerApiTelemetry } from '@/lib/observability-server';
import { verifySameOriginIfPresent } from '@/lib/ai/assistant-tools-http';

export const dynamic = 'force-dynamic';

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
};

/**
 * Live server infrastructure health probe for /admin/workers.
 * Enforces ADM-01 zero-oracle boundary: returns 404 for unauthenticated or non-admin callers.
 * Exposes zero secret values (only reachability, single-ping latency, and boolean env presence).
 */
export const GET = withServerApiTelemetry('admin.health', 'health_probe', async (request, telemetry) => {
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(4000)]);
  let isAdminConfirmed = false;
  try {
    const supabase = await serverSupabase(signal);
    const session = await requireVerifiedSession(supabase, { signal });
    if (!session.ok) {
      return NextResponse.json({ error: 'not_found' }, { status: 404, headers: NO_STORE_HEADERS });
    }

    const t0 = performance.now();
    const { data: actorData, error: actorError } = await supabase.rpc('course_ai_admin_actor');
    const dbPingMs = Math.max(1, Math.round(performance.now() - t0));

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

    const env = resolveAdminEnvironment();
    if (!env) {
      return NextResponse.json({ error: 'environment_unconfigured' }, { status: 503, headers: NO_STORE_HEADERS });
    }

    const openRouterConfigured = Boolean(process.env.OPENROUTER_API_KEY?.trim());
    const stripeConfigured = Boolean(process.env.STRIPE_SECRET_KEY?.trim());
    const sentryConfigured = Boolean(process.env.NEXT_PUBLIC_SENTRY_DSN?.trim());
    const posthogConfigured = Boolean(process.env.NEXT_PUBLIC_POSTHOG_KEY?.trim());
    const region = process.env.VERCEL_REGION?.trim() || 'local';

    return NextResponse.json(
      {
        checkedAtUtc: new Date().toISOString(),
        environment: env,
        region,
        services: [
          {
            id: 'supabase',
            name: 'Supabase Postgres & Auth',
            detail: `Live RPC ping ${dbPingMs}ms · Env ${env}`,
            tone: dbPingMs > 800 ? 'amber' : 'green',
            label: dbPingMs > 800 ? 'Slow' : 'Healthy',
          },
          {
            id: 'web',
            name: `Next.js App Server (${region})`,
            detail: 'Route handler healthy · Live probe',
            tone: 'green',
            label: 'Healthy',
          },
          {
            id: 'openrouter',
            name: 'OpenRouter Gateway',
            detail: openRouterConfigured ? 'API key configured' : 'Local $0 mode (key empty)',
            tone: openRouterConfigured ? 'green' : 'amber',
            label: openRouterConfigured ? 'Configured' : 'Local Only',
          },
          {
            id: 'stripe',
            name: 'Stripe Billing & Webhooks',
            detail: stripeConfigured ? 'Secret key configured' : 'Not connected yet',
            tone: stripeConfigured ? 'green' : 'neutral',
            label: stripeConfigured ? 'Configured' : 'Not Connected',
          },
          {
            id: 'observability',
            name: 'Sentry & PostHog',
            detail:
              sentryConfigured || posthogConfigured
                ? `${sentryConfigured ? 'Sentry' : ''}${sentryConfigured && posthogConfigured ? ' + ' : ''}${posthogConfigured ? 'PostHog' : ''} configured`
                : 'Optional keys unset',
            tone: sentryConfigured || posthogConfigured ? 'green' : 'neutral',
            label: sentryConfigured || posthogConfigured ? 'Configured' : 'Unset',
          },
        ],
      },
      { status: 200, headers: NO_STORE_HEADERS },
    );
  } catch (err) {
    if (!isAdminConfirmed) {
      return NextResponse.json({ error: 'not_found' }, { status: 404, headers: NO_STORE_HEADERS });
    }
    if (!signal.aborted) {
      telemetry.captureError(err, 'admin_health_exception');
    } else {
      telemetry.setErrorCode('admin_health_exception');
    }
    return NextResponse.json({ error: 'temporarily_unavailable' }, { status: 503, headers: NO_STORE_HEADERS });
  }
}, { routeTemplate: '/api/admin/health', suppressRequestIdOn404: true });

export const POST = zeroOracleMethodNotFound;
export const PUT = zeroOracleMethodNotFound;
export const PATCH = zeroOracleMethodNotFound;
export const DELETE = zeroOracleMethodNotFound;
export const OPTIONS = zeroOracleMethodNotFound;
export const HEAD = zeroOracleMethodNotFound;
