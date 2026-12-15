import { randomUUID } from 'node:crypto';
import { serverSupabase } from '@/lib/supabase/server';
import { getLocalAssistantEmbedding } from '@/lib/ai/local-embeddings';
import {
  matchConversationalGreeting,
  runLiveRoutedTutorForAsk,
} from '@/lib/ai/live-tutor';
import {
  DEFAULT_STUDENT_TUTOR_MEMORY,
  normalizeStudentMemoryRow,
  toTutorPreferences,
} from '@/lib/ai/personalization';
import { parseAskInput, retrieveAssistantEvidence } from '@/lib/workspace/assistant';

export const maxDuration = 30;

const maxBodyBytes = 4096;
const cacheHeaders = { 'Cache-Control': 'private, no-store' };
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;

function problem(code: string, status: number, headers?: Record<string, string>) {
  return Response.json({ error: { code } }, { status, headers: { ...cacheHeaders, ...headers } });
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
  if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    return problem('unsupported_media_type', 415);
  }
  const rawHeaderIdemKey = request.headers.get('idempotency-key');
  if (rawHeaderIdemKey !== null && !IDEMPOTENCY_KEY_RE.test(rawHeaderIdemKey.trim())) {
    return problem('invalid_idempotency_key', 400);
  }
  const readSignal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
  if (readSignal.aborted) return problem('request_timeout', 504);
  const body = await readBody(request, readSignal);
  if (readSignal.aborted) return problem('request_timeout', 504);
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
    if (signal.aborted) return problem('request_timeout', 504);
    if (error && error.name !== 'AuthSessionMissingError' && ![400, 401, 403].includes(error.status ?? 0)) {
      return problem('temporarily_unavailable', 503);
    }
    if (!data.user || data.user.is_anonymous) return problem('sign_in_required', 401);

    const { data: wait } = await client.rpc('consume_assistant_query').throwOnError();
    if (wait > 0) return problem('rate_limited', 429, { 'Retry-After': String(wait) });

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
          return Response.json({ status: 'chat', reply: greeting }, { headers: cacheHeaders });
        }
      }
    }

    const response = await retrieveAssistantEvidence(
      client,
      input,
      (question) => getLocalAssistantEmbedding(question, signal),
    );

    // When live generation is requested and authorized course evidence was retrieved,
    // invoke the fail-closed ledger + ZDR OpenRouter + academic verifier router.
    if (input.generate === true && response.status === 'evidence') {
      const elapsedSecondsBeforeGeneration = Math.max(0, (Date.now() - startedAtMs) / 1000);
      const generation = await runLiveRoutedTutorForAsk({
        question: input.question,
        userId: data.user.id,
        citations: response.citations,
        preferences: toTutorPreferences(studentMemory),
        idempotencyKey,
        elapsedSecondsBeforeGeneration,
        signal,
      });
      if (generation.mode === 'fallback_excerpts_only' && generation.idempotencyConflict) {
        return problem('idempotency_payload_mismatch', 422, { 'X-Request-Id': requestId });
      }
      return Response.json({ ...response, generation }, { headers: { ...cacheHeaders, 'X-Request-Id': requestId } });
    }

    return Response.json(response, { headers: { ...cacheHeaders, 'X-Request-Id': requestId } });
  } catch (err) {
    const code = signal.aborted ? 'request_timeout' : 'temporarily_unavailable';
    // Zero-PII structured correlation telemetry (never log question text or raw DB errors).
    console.error(
      JSON.stringify({
        event: 'assistant_ask_error',
        request_id: requestId,
        code,
        error_name: err instanceof Error ? err.name : 'UnknownError',
      }),
    );
    return problem(code, signal.aborted ? 504 : 503, { 'X-Request-Id': requestId });
  }
}
