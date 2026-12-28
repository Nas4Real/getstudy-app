import { NextResponse } from 'next/server';
import { getServiceRoleSupabase } from '@/lib/supabase/service';
import { verifyIndexerBrokerRequest } from '@/lib/ai/pdf-indexer-client';
import { UUID_PARAM_RE, readBoundedJsonBody } from '@/lib/ai/assistant-tools-http';
import { logServerEvent } from '@/lib/observability';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
};
const SIGNED_URL_TTL_SECONDS = 60;

interface LeasedSourceRow {
  readonly document_id: string;
  readonly owner_id: string;
  readonly storage_path: string;
  readonly storage_object_id: string;
  readonly storage_version: string | null;
  readonly mime_type: string;
  readonly size_bytes: number | null;
}

/**
 * Narrowly privileged PDF Indexer Broker — 60s Single-Object Signed URL minter (PR A2).
 *
 * Cryptographically verifies the supervisor holds an active unexpired token-fenced lease
 * via `get_document_index_source_lease(job_id, attempt, lease_token)` BEFORE minting
 * a 60-second single-object signed URL for THAT exact leased Storage object only.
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

  const parsed = await readBoundedJsonBody(request, AbortSignal.timeout(5000), 4096);
  if ('tooLarge' in parsed) {
    return NextResponse.json({ error: 'payload_too_large' }, { status: 413, headers: NO_STORE_HEADERS });
  }
  if ('invalid' in parsed || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
    return NextResponse.json({ error: 'invalid_payload' }, { status: 400, headers: NO_STORE_HEADERS });
  }

  const body = parsed.value as { jobId?: unknown; attempt?: unknown; leaseToken?: unknown };
  const jobId = typeof body.jobId === 'number' && Number.isSafeInteger(body.jobId) && body.jobId > 0 ? body.jobId : null;
  const attempt =
    typeof body.attempt === 'number' && Number.isSafeInteger(body.attempt) && body.attempt >= 1 && body.attempt <= 10
      ? body.attempt
      : null;
  const leaseToken =
    typeof body.leaseToken === 'string' && UUID_PARAM_RE.test(body.leaseToken.trim())
      ? body.leaseToken.trim()
      : null;

  if (jobId === null || attempt === null || !leaseToken) {
    return NextResponse.json({ error: 'invalid_lease_arguments' }, { status: 400, headers: NO_STORE_HEADERS });
  }

  const rpcClient = serviceClient as unknown as {
    rpc: (
      fn: string,
      args: Record<string, unknown>,
    ) => Promise<{ data: LeasedSourceRow[] | null; error: { code?: string; message?: string } | null }>;
  };

  const { data: rows, error: leaseErr } = await rpcClient.rpc('get_document_index_source_lease', {
    p_job_id: jobId,
    p_attempt: attempt,
    p_lease_token: leaseToken,
  });
  if (leaseErr) {
    logServerEvent({
      level: 'warn',
      scope: 'ops.pdf_indexer_broker',
      event: 'signed_url_lease_lookup_failed',
      status: 503,
      outcome: 'unavailable',
      errorCode: leaseErr.code || 'lease_lookup_error',
      entryPoint: 'http',
    });
    return NextResponse.json({ error: 'temporarily_unavailable' }, { status: 503, headers: NO_STORE_HEADERS });
  }

  const source = Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
  if (!source || !source.storage_path) {
    return NextResponse.json({ error: 'source_unavailable' }, { status: 404, headers: NO_STORE_HEADERS });
  }

  const signed = await serviceClient.storage
    .from('study-documents')
    .createSignedUrl(source.storage_path, SIGNED_URL_TTL_SECONDS);
  if (signed.error || !signed.data?.signedUrl) {
    return NextResponse.json({ error: 'signed_url_failed' }, { status: 502, headers: NO_STORE_HEADERS });
  }

  return NextResponse.json(
    {
      signedUrl: signed.data.signedUrl,
      documentId: source.document_id,
      storageObjectId: source.storage_object_id,
      storageVersion: source.storage_version,
      mimeType: source.mime_type,
      sizeBytes: source.size_bytes,
      expiresInSeconds: SIGNED_URL_TTL_SECONDS,
    },
    { status: 200, headers: NO_STORE_HEADERS },
  );
}
