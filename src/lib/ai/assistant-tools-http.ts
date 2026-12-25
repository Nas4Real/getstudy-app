import { NO_STORE_API_HEADERS, apiJson } from '../http/api-response.ts';

export const NO_STORE_HEADERS = NO_STORE_API_HEADERS;

export const UUID_PARAM_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function toolProblem(
  code: string,
  status: number,
  extra?: Record<string, unknown>,
  headers?: Record<string, string>,
): Response {
  return apiJson(
    { error: { code, ...(extra ?? {}) } },
    status,
    headers,
  );
}

const HOST_HEADER_RE = /^(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::\d{1,5})?$/i;

function resolveExpectedOrigin(request: Request): string | null {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return null;
  }
  const isVercel = process.env.VERCEL === '1';
  const rawHost =
    (isVercel ? request.headers.get('x-forwarded-host') : null) ?? request.headers.get('host');
  if (rawHost === null) {
    return url.origin;
  }
  const host = rawHost.trim();
  if (!HOST_HEADER_RE.test(host)) {
    return null;
  }
  const rawProto = isVercel ? request.headers.get('x-forwarded-proto')?.trim().toLowerCase() : null;
  const protocol =
    rawProto === 'https'
      ? 'https:'
      : rawProto === 'http'
        ? 'http:'
        : isVercel
          ? 'https:'
          : url.protocol;
  try {
    return new URL(`${protocol}//${host}`).origin;
  } catch {
    return null;
  }
}

/**
 * Enforces same-origin CSRF protection on authenticated browser mutations.
 * Requires Origin header matching the resolved Host/Vercel origin and rejects cross-site Sec-Fetch-Site.
 */
export function verifySameOriginMutation(request: Request): boolean {
  const secFetchSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase();
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return false;
  }
  const originHeader = request.headers.get('origin')?.trim();
  if (!originHeader) {
    return false;
  }
  const expectedOrigin = resolveExpectedOrigin(request);
  if (!expectedOrigin) {
    return false;
  }
  try {
    const providedOrigin = new URL(originHeader).origin;
    return providedOrigin === expectedOrigin;
  } catch {
    return false;
  }
}

/**
 * Defense-in-depth CSRF guard for JSON POST routes that also accept non-browser clients
 * (which omit Origin/Sec-Fetch-Site): rejects any cross-site Sec-Fetch-Site or mismatched Origin
 * whenever browser fetch metadata or Origin headers are present.
 */
export function verifySameOriginIfPresent(request: Request): boolean {
  const secFetchSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase();
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return false;
  }
  const originHeader = request.headers.get('origin')?.trim();
  if (!originHeader) {
    return true;
  }
  const expectedOrigin = resolveExpectedOrigin(request);
  if (!expectedOrigin) {
    return false;
  }
  try {
    const providedOrigin = new URL(originHeader).origin;
    return providedOrigin === expectedOrigin;
  } catch {
    return false;
  }
}

export async function readBoundedJsonBody(
  request: Request,
  signal: AbortSignal,
  maxBytes: number,
): Promise<{ readonly value: unknown } | { readonly tooLarge: true } | { readonly invalid: true }> {
  const contentType = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    return { invalid: true };
  }
  const contentLength = Number(request.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    return { tooLarge: true };
  }
  const reader = request.body?.getReader();
  if (!reader) return { invalid: true };
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  const bytes = new Uint8Array(maxBytes);
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (length + value.length > maxBytes) {
        cancel();
        return { tooLarge: true };
      }
      bytes.set(value, length);
      length += value.length;
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length));
    return { value: JSON.parse(text) as unknown };
  } catch {
    return { invalid: true };
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

export function mapProposalRpcErrorStatus(code: string): number {
  switch (code) {
    case 'unauthenticated':
      return 401;
    case 'account_ai_paused':
    case 'operation_disabled':
    case 'memory_disabled':
      return 403;
    case 'proposal_not_found':
    case 'subject_not_found':
    case 'task_not_found':
      return 404;
    case 'idempotency_conflict':
    case 'proposal_cancelled':
    case 'proposal_expired':
    case 'proposal_already_confirmed':
    case 'payload_digest_mismatch':
    case 'chapter_number_conflict':
      return 409;
    case 'too_many_pending_proposals':
      return 429;
    case 'global_ai_disabled':
      return 503;
    default:
      return 400;
  }
}
