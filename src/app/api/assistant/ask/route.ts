import { serverSupabase } from '@/lib/supabase/server';
import { getLocalAssistantEmbedding } from '@/lib/ai/local-embeddings';
import { parseAskInput, retrieveAssistantEvidence } from '@/lib/workspace/assistant';

export const maxDuration = 10;

const maxBodyBytes = 4096;
const cacheHeaders = { 'Cache-Control': 'private, no-store' };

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
  if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    return problem('unsupported_media_type', 415);
  }
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
  if (signal.aborted) return problem('request_timeout', 504);
  const body = await readBody(request, signal);
  if (signal.aborted) return problem('request_timeout', 504);
  if (body === null) return problem('body_too_large', 413);
  const input = 'value' in body ? parseAskInput(body.value) : null;
  if (!input) return problem('invalid_request', 400);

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
    // Evidence-only retrieval endpoint: local loopback embeddings may opt in to
    // hybrid semantic+lexical search without transferring student content off-host.
    const response = await retrieveAssistantEvidence(
      client,
      input,
      (question) => getLocalAssistantEmbedding(question, signal),
    );
    return Response.json(response, { headers: cacheHeaders });
  } catch {
    return signal.aborted ? problem('request_timeout', 504) : problem('temporarily_unavailable', 503);
  }
}
