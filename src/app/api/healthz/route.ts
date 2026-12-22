import { createHash, timingSafeEqual } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';
import { logServerEvent } from '@/lib/observability';

export const dynamic = 'force-dynamic';
export const maxDuration = 10;

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

const CACHE_TTL_MS = 5_000;

interface ProbeResult {
  readonly ok: boolean;
  readonly db: 'up' | 'down';
  readonly latencyMs: number;
  readonly checkedAtMs: number;
}

let cachedProbe: ProbeResult | null = null;
let inflightProbe: Promise<ProbeResult> | null = null;

function constantTimeBearerEquals(provided: string | null, expectedSecret: string): boolean {
  if (!provided) return false;
  const a = createHash('sha256').update(provided, 'utf8').digest();
  const b = createHash('sha256').update(`Bearer ${expectedSecret}`, 'utf8').digest();
  return timingSafeEqual(a, b);
}

async function runDbPing(): Promise<ProbeResult> {
  const t0 = performance.now();
  const url = (process.env.NEXT_PUBLIC_SUPABASE_URL ?? '').trim();
  const key = (process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? '').trim();
  if (!url || !key) {
    return { ok: false, db: 'down', latencyMs: 0, checkedAtMs: Date.now() };
  }
  try {
    const client = createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: {
        fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(3000) }),
      },
    });
    const { data, error } = await client.rpc('healthz_ping');
    const latencyMs = Math.max(1, Math.round(performance.now() - t0));
    if (!error && data === true) {
      return { ok: true, db: 'up', latencyMs, checkedAtMs: Date.now() };
    }
    return { ok: false, db: 'down', latencyMs, checkedAtMs: Date.now() };
  } catch {
    return {
      ok: false,
      db: 'down',
      latencyMs: Math.max(1, Math.round(performance.now() - t0)),
      checkedAtMs: Date.now(),
    };
  }
}

async function getSingleflightProbe(): Promise<ProbeResult> {
  if (cachedProbe && Date.now() - cachedProbe.checkedAtMs < CACHE_TTL_MS) {
    return cachedProbe;
  }
  if (!inflightProbe) {
    inflightProbe = runDbPing()
      .then((res) => {
        cachedProbe = res;
        return res;
      })
      .finally(() => {
        inflightProbe = null;
      });
  }
  return inflightProbe;
}

/**
 * Lightweight zero-table readiness probe for external uptime monitors.
 * Coalesces concurrent requests via a 5-second in-isolate singleflight cache to prevent Postgres pool DoS.
 */
export async function GET(request: Request) {
  const startedAtMs = Date.now();
  const requiredToken = process.env.HEALTHZ_TOKEN?.trim() ?? '';
  if (requiredToken.length > 0) {
    const authHeader = request.headers.get('authorization');
    if (!constantTimeBearerEquals(authHeader, requiredToken)) {
      return NextResponse.json({ error: 'not_found' }, { status: 404, headers: NO_STORE_HEADERS });
    }
  }

  const probe = await getSingleflightProbe();
  const status = probe.ok ? 200 : 503;

  logServerEvent({
    level: probe.ok ? 'info' : 'error',
    scope: 'ops.healthz',
    event: 'healthz_probe',
    status,
    durationMs: Math.max(0, Date.now() - startedAtMs),
    outcome: probe.ok ? 'ok' : 'unavailable',
    errorCode: probe.ok ? undefined : 'db_ping_failed',
  });

  return NextResponse.json(
    { ok: probe.ok, db: probe.db, latencyMs: probe.latencyMs },
    { status, headers: NO_STORE_HEADERS },
  );
}
