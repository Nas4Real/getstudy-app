import { NextResponse } from 'next/server';
import { getServiceRoleSupabase } from '@/lib/supabase/service';
import {
  ALLOWED_PDF_INDEXER_BROKER_RPCS,
  verifyIndexerBrokerRequest,
} from '@/lib/ai/pdf-indexer-client';
import { readBoundedJsonBody } from '@/lib/ai/assistant-tools-http';
import { logServerEvent } from '@/lib/observability';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
};
const MAX_BROKER_RPC_BODY_BYTES = 4_400_000;

/**
 * Narrowly privileged PDF Indexer Broker — RPC gateway (PR A2 Refinement #1).
 *
 * Allows the isolated `getstudy-pdf-indexer` supervisor to invoke ONLY the 16
 * lease-fenced indexing & health RPCs without ever holding `SUPABASE_SERVICE_ROLE_KEY`.
 * Rejects any non-allowlisted RPC (auth, course_ai financial ledgers, emergency_controls,
 * arbitrary document lookups, student workspace mutations) with 403 `forbidden_rpc`.
 */
export async function POST(request: Request) {
  const auth = await verifyIndexerBrokerRequest(request);
  if (!auth.ok) {
    return NextResponse.json({ error: 'not_found' }, { status: 404, headers: NO_STORE_HEADERS });
  }

  const serviceClient = getServiceRoleSupabase();
  if (!serviceClient) {
    return NextResponse.json({ error: 'temporarily_unavailable' }, { status: 503, headers: NO_STORE_HEADERS });
  }

  const parsed = await readBoundedJsonBody(request, AbortSignal.timeout(15_000), MAX_BROKER_RPC_BODY_BYTES);
  if ('tooLarge' in parsed) {
    return NextResponse.json({ error: 'payload_too_large' }, { status: 413, headers: NO_STORE_HEADERS });
  }
  if ('invalid' in parsed || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
    return NextResponse.json({ error: 'invalid_payload' }, { status: 400, headers: NO_STORE_HEADERS });
  }

  const body = parsed.value as { rpc?: unknown; params?: unknown };
  const rpcName = typeof body.rpc === 'string' ? body.rpc.trim() : '';
  if (!ALLOWED_PDF_INDEXER_BROKER_RPCS.has(rpcName)) {
    logServerEvent({
      level: 'warn',
      scope: 'ops.pdf_indexer_broker',
      event: 'forbidden_rpc_blocked',
      status: 403,
      outcome: 'denied',
      errorCode: 'forbidden_rpc',
      entryPoint: 'http',
    });
    return NextResponse.json({ error: 'forbidden_rpc' }, { status: 403, headers: NO_STORE_HEADERS });
  }

  if (
    body.params !== undefined &&
    (body.params === null || typeof body.params !== 'object' || Array.isArray(body.params))
  ) {
    return NextResponse.json({ error: 'invalid_params' }, { status: 400, headers: NO_STORE_HEADERS });
  }

  const rpcClient = serviceClient as unknown as {
    rpc: (
      fn: string,
      args?: Record<string, unknown>,
    ) => Promise<{ data: unknown; error: { code?: string; message?: string } | null }>;
  };

  const { data, error } = await rpcClient.rpc(rpcName, (body.params as Record<string, unknown> | undefined) ?? {});
  if (error) {
    logServerEvent({
      level: 'warn',
      scope: 'ops.pdf_indexer_broker',
      event: 'broker_rpc_error',
      status: 502,
      outcome: 'unavailable',
      errorCode: error.code || 'rpc_error',
      entryPoint: 'http',
    });
    return NextResponse.json({ error: 'rpc_failed' }, { status: 502, headers: NO_STORE_HEADERS });
  }

  return NextResponse.json({ data }, { status: 200, headers: NO_STORE_HEADERS });
}
