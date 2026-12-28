import { after, NextResponse } from 'next/server';
import { requireAuthenticatedStudent } from '@/lib/ai/assistant-tools-auth';
import {
  NO_STORE_HEADERS,
  UUID_PARAM_RE,
  readBoundedJsonBody,
  toolProblem,
  verifySameOriginMutation,
} from '@/lib/ai/assistant-tools-http';
import { triggerPdfIndexerWake } from '@/lib/ai/pdf-indexer-client';
import { verifyBotIdIfHosted } from '@/lib/security/botid-server';
import { logServerEvent } from '@/lib/observability';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const OWNER_COOLDOWN_MS = 10_000;
const MAX_COOLDOWN_ENTRIES = 2_000;
const ownerLastWakeAt = new Map<string, number>();

function checkAndRecordOwnerCooldown(ownerId: string, nowMs: number): boolean {
  const prev = ownerLastWakeAt.get(ownerId);
  if (prev !== undefined && nowMs - prev < OWNER_COOLDOWN_MS) {
    return false;
  }
  if (ownerLastWakeAt.size >= MAX_COOLDOWN_ENTRIES) {
    const oldestKey = ownerLastWakeAt.keys().next().value;
    if (oldestKey !== undefined) ownerLastWakeAt.delete(oldestKey);
  }
  ownerLastWakeAt.set(ownerId, nowMs);
  return true;
}

/**
 * Post-Storage confirmation PDF indexer wake endpoint (PR A2 Refinement #4).
 *
 * Called strictly AFTER Storage upload confirmation (or manual indexing retry).
 * Enforces same-origin CSRF check, BotID Basic (hosted), live verified session + MFA (aal2),
 * verifies the caller actually owns a queued/pending document, applies per-owner cooldown,
 * and uses Next.js `after()` strictly as a non-blocking latency optimization (the 30-min
 * Vercel Schedule `/api/ops/wake-pdf-indexer` remains the durable recovery backstop).
 */
export async function POST(request: Request) {
  if (!verifySameOriginMutation(request)) {
    return toolProblem('cross_origin_forbidden', 403);
  }

  const botBlocked = await verifyBotIdIfHosted('documents.index_wake');
  if (botBlocked) return botBlocked;

  const signal = AbortSignal.timeout(8_000);
  const auth = await requireAuthenticatedStudent(signal);
  if ('response' in auth) return auth.response;

  const parsed = await readBoundedJsonBody(request, signal, 1024);
  if ('tooLarge' in parsed) return toolProblem('payload_too_large', 413);
  if ('invalid' in parsed || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
    return toolProblem('invalid_payload', 400);
  }

  const documentId =
    typeof (parsed.value as { documentId?: unknown }).documentId === 'string'
      ? ((parsed.value as { documentId: string }).documentId).trim()
      : '';
  if (!UUID_PARAM_RE.test(documentId)) {
    return toolProblem('invalid_document_id', 400);
  }

  const { data: rows, error } = await auth.client.rpc('get_documents_index_status', {
    p_document_ids: [documentId],
  });
  if (error) {
    return toolProblem('temporarily_unavailable', 503);
  }

  const row = Array.isArray(rows) ? rows.find((r) => r.document_id === documentId) : null;
  if (!row) {
    return toolProblem('document_not_found', 404);
  }

  const status = row.status;
  if (status !== 'queued' && status !== 'not_indexed') {
    return NextResponse.json(
      { ok: true, scheduled: false, reason: 'not_queued', status },
      { status: 200, headers: NO_STORE_HEADERS },
    );
  }

  const nowMs = Date.now();
  if (!checkAndRecordOwnerCooldown(auth.user.id, nowMs)) {
    return NextResponse.json(
      { ok: true, scheduled: false, reason: 'cooldown', status },
      { status: 202, headers: NO_STORE_HEADERS },
    );
  }

  const oidcToken = request.headers.get('x-vercel-oidc-token');
  after(async () => {
    const res = await triggerPdfIndexerWake({
      oidcToken,
      maxJobs: 1,
      wallBudgetSeconds: 18,
      timeoutMs: 24_000,
    });
    logServerEvent({
      level: res.ok || res.outcome === 'unconfigured' ? 'info' : 'warn',
      scope: 'documents.index_wake',
      event: 'pdf_indexer_after_wake',
      outcome: res.ok || res.outcome === 'unconfigured' ? 'ok' : 'unavailable',
      errorCode: res.ok ? undefined : res.outcome,
      entryPoint: 'http',
    });
  });

  return NextResponse.json(
    { ok: true, scheduled: true, status },
    { status: 202, headers: NO_STORE_HEADERS },
  );
}
