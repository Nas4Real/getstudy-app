/**
 * Unified server HTTP response helpers enforcing GetStudy's canonical API error contract,
 * private no-store caching, nosniff headers, and optional correlation IDs.
 *
 * Canonical error envelope (used by `/api/assistant/*` and all new routes):
 *   { error: { code: string, message?: string, details?: Record<string, unknown> } }
 */
export const NO_STORE_API_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
});

export interface ApiErrorEnvelope {
  readonly error: {
    readonly code: string;
    readonly message?: string;
    readonly details?: Readonly<Record<string, unknown>>;
  };
}

export interface ApiErrorOptions {
  readonly message?: string;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly requestId?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export function apiJson<T>(
  body: T,
  status = 200,
  headers?: Readonly<Record<string, string>>,
): Response {
  return Response.json(body, {
    status,
    headers: {
      ...NO_STORE_API_HEADERS,
      ...(headers ?? {}),
    },
  });
}

export function apiProblem(
  code: string,
  status: number,
  options: ApiErrorOptions = {},
): Response {
  const payload: ApiErrorEnvelope = {
    error: {
      code,
      ...(options.message ? { message: options.message } : {}),
      ...(options.details ? { details: options.details } : {}),
    },
  };
  return Response.json(payload, {
    status,
    headers: {
      ...NO_STORE_API_HEADERS,
      ...(options.requestId ? { 'X-Request-Id': options.requestId } : {}),
      ...(options.headers ?? {}),
    },
  });
}
