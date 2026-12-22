import { randomUUID } from 'node:crypto';
import { after } from 'next/server';
import { serverSupabase } from '@/lib/supabase/server';
import { getServiceRoleSupabase } from '@/lib/supabase/service';
import { getLocalAssistantEmbedding } from '@/lib/ai/local-embeddings';
import { verifySameOriginIfPresent } from '@/lib/ai/assistant-tools-http';
import {
  matchConversationalGreeting,
  runLiveRoutedTutorForAsk,
} from '@/lib/ai/live-tutor';
import {
  DEFAULT_STUDENT_TUTOR_MEMORY,
  normalizeStudentMemoryRow,
  toTutorPreferences,
} from '@/lib/ai/personalization';
import { classifyErrorOutcome, logServerEvent } from '@/lib/observability';
import { parseAskInput, retrieveAssistantEvidence } from '@/lib/workspace/assistant';

export const maxDuration = 30;

const maxBodyBytes = 4096;
const cacheHeaders = { 'Cache-Control': 'private, no-store' };
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;

function problem(code: string, status: number, headers?: Record<string, string>) {
  return Response.json({ error: { code } }, { status, headers: { ...cacheHeaders, ...headers } });
}

function scheduleAfterResponse(task: () => Promise<void> | void): void {
  const safeTask = () => {
    void Promise.resolve().then(task).catch(() => {});
  };
  try {
    after(safeTask);
  } catch {
    // Fallback when invoked outside a Next.js request scope (e.g. unit tests)
    safeTask();
  }
}

async function readBody(request: Request, signal: AbortSignal) {
  if (Number(request.headers.get('content-length')) > maxBodyBytes) return null;
  const reader = request.body?.getReader();
  if (!reader) return { invalid: true } as const;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  const bytes = new Uint8Array(maxBodyBytes);
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (length + value.length > maxBodyBytes) {
        cancel();
        return null;
      }
      bytes.set(value, length);
      length += value.length;
    }
    return { value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length))) as unknown };
  } catch {
    return { invalid: true } as const;
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

export async function POST(request: Request) {
  const requestId = randomUUID();
  const startedAtMs = Date.now();
  if (!verifySameOriginIfPresent(request)) {
    return problem('csrf_origin_mismatch', 403, { 'X-Request-Id': requestId });
  }
  if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    return problem('unsupported_media_type', 415);
  }
  const rawHeaderIdemKey = request.headers.get('idempotency-key');
  if (rawHeaderIdemKey !== null && !IDEMPOTENCY_KEY_RE.test(rawHeaderIdemKey.trim())) {
    return problem('invalid_idempotency_key', 400);
  }
  const readSignal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
  const logAbortOrTimeout = (sig: AbortSignal) => {
    const classified = classifyErrorOutcome(undefined, sig);
    logServerEvent({
      level: classified.outcome === 'aborted' ? 'info' : 'error',
      scope: 'assistant.ask',
      event: 'ask_request',
      status: 504,
      durationMs: Math.max(0, Date.now() - startedAtMs),
      outcome: classified.outcome,
      errorCode: classified.errorCode,
      correlationId: requestId,
    });
    return problem('request_timeout', 504, { 'X-Request-Id': requestId });
  };
  if (readSignal.aborted) return logAbortOrTimeout(readSignal);
  const body = await readBody(request, readSignal);
  if (readSignal.aborted) return logAbortOrTimeout(readSignal);
  if (body === null) return problem('body_too_large', 413);
  const input = 'value' in body ? parseAskInput(body.value) : null;
  if (!input) return problem('invalid_request', 400);

  const idempotencyKey = rawHeaderIdemKey?.trim() || input.clientRequestId || null;

  const signal = AbortSignal.any([
    request.signal,
    AbortSignal.timeout(input.generate === true ? 15_500 : 8_000),
  ]);

  try {
    const client = await serverSupabase(signal);
    const { data, error } = await client.auth.getUser();
    if (signal.aborted) return logAbortOrTimeout(signal);
    if (error && error.name !== 'AuthSessionMissingError' && ![400, 401, 403].includes(error.status ?? 0)) {
      logServerEvent({
        level: 'error',
        scope: 'assistant.ask',
        event: 'ask_request',
        status: 503,
        durationMs: Math.max(0, Date.now() - startedAtMs),
        outcome: 'unavailable',
        errorCode: 'auth_dependency_unavailable',
        correlationId: requestId,
      });
      return problem('temporarily_unavailable', 503, { 'X-Request-Id': requestId });
    }
    if (!data.user || data.user.is_anonymous) {
      logServerEvent({
        level: 'warn',
        scope: 'assistant.ask',
        event: 'ask_request',
        status: 401,
        durationMs: Math.max(0, Date.now() - startedAtMs),
        outcome: 'denied',
        errorCode: 'sign_in_required',
        correlationId: requestId,
      });
      return problem('sign_in_required', 401, { 'X-Request-Id': requestId });
    }

    const { data: wait } = await client.rpc('consume_assistant_query').throwOnError();
    if (wait > 0) {
      // Non-blocking zero-PII safety telemetry via service_role inside after() (no-op when service key unset)
      scheduleAfterResponse(async () => {
        const serviceClient = getServiceRoleSupabase();
        if (!serviceClient) return;
        await serviceClient.rpc('record_ai_safety_event', {
          p_event_kind: 'rate_limit_429',
          p_route_template: '/api/assistant/ask',
        });
      });
      logServerEvent({
        level: 'warn',
        scope: 'assistant.ask',
        event: 'ask_request',
        status: 429,
        durationMs: Math.max(0, Date.now() - startedAtMs),
        outcome: 'denied',
        errorCode: 'rate_limited',
        correlationId: requestId,
      });
      return problem('rate_limited', 429, { 'Retry-After': String(wait), 'X-Request-Id': requestId });
    }

    // Load saved student tutor preferences once when generation is requested.
    let studentMemory = DEFAULT_STUDENT_TUTOR_MEMORY;
    if (input.generate === true) {
      try {
        const { data: prefData } = await client.rpc('get_ai_tutor_preferences');
        if (prefData !== null && prefData !== undefined) {
          studentMemory = normalizeStudentMemoryRow(prefData);
        }
      } catch {
        studentMemory = DEFAULT_STUDENT_TUTOR_MEMORY;
      }

      // Zero-spend greeting & capability responder when no specific document/chapter is attached.
      if (!input.documentId && !input.chapterId && !input.documentName) {
        const greeting = matchConversationalGreeting(input.question, studentMemory.language);
        if (greeting) {
          logServerEvent({
            level: 'info',
            scope: 'assistant.ask',
            event: 'ask_request',
            status: 200,
            durationMs: Math.max(0, Date.now() - startedAtMs),
            outcome: 'ok',
            correlationId: requestId,
          });
          return Response.json(
            { status: 'chat', reply: greeting },
            { headers: { ...cacheHeaders, 'X-Request-Id': requestId } },
          );
        }
      }
    }

    const retrievalStartedAtMs = Date.now();
    const response = await retrieveAssistantEvidence(
      client,
      input,
      (question) => getLocalAssistantEmbedding(question, signal),
    );
    const retrievalMs = Math.max(0, Date.now() - retrievalStartedAtMs);

    // When live generation is requested and authorized course evidence was retrieved,
    // invoke the fail-closed ledger + ZDR OpenRouter + academic verifier router.
    if (input.generate === true && response.status === 'evidence') {
      const generationStartedAtMs = Date.now();
      const elapsedSecondsBeforeGeneration = Math.max(0, (generationStartedAtMs - startedAtMs) / 1000);
      const generation = await runLiveRoutedTutorForAsk({
        question: input.question,
        userId: data.user.id,
        citations: response.citations,
        preferences: toTutorPreferences(studentMemory),
        idempotencyKey,
        elapsedSecondsBeforeGeneration,
        signal,
      });
      const generationMs = Math.max(0, Date.now() - generationStartedAtMs);
      const totalMs = Math.max(0, Date.now() - startedAtMs);
      const stageOutcome =
        generation.mode === 'generated'
          ? generation.usedBackup
            ? 'repaired'
            : 'verified'
          : 'failed';
      // Non-blocking zero-PII pipeline stage metric via service_role inside after() (never bound to request signal)
      scheduleAfterResponse(async () => {
        const serviceClient = getServiceRoleSupabase();
        if (!serviceClient) return;
        await serviceClient.rpc('record_ai_run_stage_metric', {
          p_owner_id: data.user.id,
          p_profile_id: 'affordable',
          p_ttft_ms: Math.min(totalMs, retrievalMs + Math.round(generationMs * 0.25)),
          p_total_ms: totalMs,
          p_tokens_per_sec: 0,
          p_outcome: stageOutcome,
          p_failure_code: generation.mode === 'fallback_excerpts_only' ? generation.reason : undefined,
          p_total_micro_usd: 0,
          p_stages: [
            { stage: 'retrieve', ms: retrievalMs, ok: true },
            { stage: 'generate_verify', ms: generationMs, ok: generation.mode === 'generated' },
          ],
        });
      });
      if (generation.mode === 'fallback_excerpts_only' && generation.idempotencyConflict) {
        logServerEvent({
          level: 'warn',
          scope: 'assistant.ask',
          event: 'ask_request',
          status: 422,
          durationMs: Math.max(0, Date.now() - startedAtMs),
          outcome: 'invalid',
          errorCode: 'idempotency_payload_mismatch',
          correlationId: requestId,
        });
        return problem('idempotency_payload_mismatch', 422, { 'X-Request-Id': requestId });
      }
      logServerEvent({
        level: 'info',
        scope: 'assistant.ask',
        event: 'ask_request',
        status: 200,
        durationMs: Math.max(0, Date.now() - startedAtMs),
        outcome: 'ok',
        correlationId: requestId,
      });
      return Response.json({ ...response, generation }, { headers: { ...cacheHeaders, 'X-Request-Id': requestId } });
    }

    logServerEvent({
      level: 'info',
      scope: 'assistant.ask',
      event: 'ask_request',
      status: 200,
      durationMs: Math.max(0, Date.now() - startedAtMs),
      outcome: 'ok',
      correlationId: requestId,
    });
    return Response.json(response, { headers: { ...cacheHeaders, 'X-Request-Id': requestId } });
  } catch (err) {
    const code = signal.aborted ? 'request_timeout' : 'temporarily_unavailable';
    const classified = classifyErrorOutcome(err, signal);
    // Zero-PII structured correlation telemetry (never log question text or raw DB errors).
    logServerEvent({
      level: classified.outcome === 'aborted' ? 'info' : 'error',
      scope: 'assistant.ask',
      event: 'ask_request',
      status: signal.aborted ? 504 : 503,
      durationMs: Math.max(0, Date.now() - startedAtMs),
      outcome: classified.outcome,
      errorCode: classified.errorCode,
      correlationId: requestId,
    });
    return problem(code, signal.aborted ? 504 : 503, { 'X-Request-Id': requestId });
  }
}
