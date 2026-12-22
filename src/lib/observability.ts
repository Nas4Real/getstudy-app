export type LogLevel = 'info' | 'warn' | 'error';

export type StructuredOutcome =
  | 'ok'
  | 'denied'
  | 'invalid'
  | 'timeout'
  | 'unavailable'
  | 'error'
  | 'aborted'
  | 'recovered';

export interface StructuredEventInput {
  readonly level: LogLevel;
  readonly scope: string;
  readonly event: string;
  readonly status?: number;
  readonly durationMs?: number;
  readonly outcome?: StructuredOutcome;
  readonly errorCode?: string;
  readonly correlationId?: string;
  readonly queueWaitMs?: number;
  readonly retryCount?: number;
}

export interface StructuredLogRecord {
  readonly ts: string;
  readonly level: LogLevel;
  readonly scope: string;
  readonly event: string;
  readonly status?: number;
  readonly durationMs?: number;
  readonly outcome?: StructuredOutcome;
  readonly errorCode?: string;
  readonly correlationId?: string;
  readonly queueWaitMs?: number;
  readonly retryCount?: number;
}

const SAFE_TOKEN_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/i;
const SAFE_CORRELATION_ID_RE = /^[a-f0-9-]{8,64}$/i;
const MAX_QUEUE_WAIT_MS = 86_400_000;
const MAX_RETRY_COUNT = 1_000;

function sanitizeToken(value: string | undefined, fallback: string): string {
  if (!value) return fallback;
  const trimmed = value.trim();
  return SAFE_TOKEN_RE.test(trimmed) ? trimmed : fallback;
}

function sanitizeCorrelationId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  return SAFE_CORRELATION_ID_RE.test(trimmed) ? trimmed : undefined;
}

/**
 * Classifies server failures into bounded operational outcomes without ever
 * inspecting or emitting raw error messages, URLs, credentials, or PII.
 */
export function classifyErrorOutcome(
  error: unknown,
  signal?: AbortSignal,
): { readonly outcome: 'timeout' | 'aborted' | 'unavailable'; readonly errorCode: string } {
  if (signal?.aborted) {
    const reason = signal.reason;
    const isTimeout =
      reason instanceof Error && (reason.name === 'TimeoutError' || reason.message === 'timeout');
    return isTimeout
      ? { outcome: 'timeout', errorCode: 'request_timeout' }
      : { outcome: 'aborted', errorCode: 'request_aborted' };
  }
  if (error instanceof Error) {
    if (error.name === 'TimeoutError') {
      return { outcome: 'timeout', errorCode: 'dependency_timeout' };
    }
    if (error.name === 'AbortError') {
      return { outcome: 'aborted', errorCode: 'request_aborted' };
    }
  }
  return { outcome: 'unavailable', errorCode: 'dependency_unavailable' };
}

/**
 * Builds a strictly allowlisted, zero-PII structured telemetry record.
 * Never accepts free-form messages, user IDs, prompts, headers, or file paths.
 */
export function buildStructuredLogEvent(
  input: StructuredEventInput,
  nowIso: string = new Date().toISOString(),
): StructuredLogRecord {
  const record: {
    ts: string;
    level: LogLevel;
    scope: string;
    event: string;
    status?: number;
    durationMs?: number;
    outcome?: StructuredOutcome;
    errorCode?: string;
    correlationId?: string;
    queueWaitMs?: number;
    retryCount?: number;
  } = {
    ts: nowIso,
    level: input.level,
    scope: sanitizeToken(input.scope, 'unknown'),
    event: sanitizeToken(input.event, 'event'),
  };

  if (typeof input.status === 'number' && Number.isInteger(input.status) && input.status >= 100 && input.status <= 599) {
    record.status = input.status;
  }
  if (typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) && input.durationMs >= 0) {
    record.durationMs = Math.round(input.durationMs * 100) / 100;
  }
  if (input.outcome) {
    record.outcome = input.outcome;
  }
  if (input.errorCode) {
    record.errorCode = sanitizeToken(input.errorCode, 'error');
  }
  const safeCorrelationId = sanitizeCorrelationId(input.correlationId);
  if (safeCorrelationId) {
    record.correlationId = safeCorrelationId;
  }
  if (
    typeof input.queueWaitMs === 'number' &&
    Number.isFinite(input.queueWaitMs) &&
    input.queueWaitMs >= 0 &&
    input.queueWaitMs <= MAX_QUEUE_WAIT_MS
  ) {
    record.queueWaitMs = Math.round(input.queueWaitMs * 100) / 100;
  }
  if (
    typeof input.retryCount === 'number' &&
    Number.isInteger(input.retryCount) &&
    input.retryCount >= 0 &&
    input.retryCount <= MAX_RETRY_COUNT
  ) {
    record.retryCount = input.retryCount;
  }
  return record;
}

/**
 * Emits a privacy-safe single-line JSON log record.
 * Emits `warn`/`error` always (unless `GETSTUDY_QUIET_LOGS=1`), and `info` when
 * `GETSTUDY_STRUCTURED_LOGS=1` or in production.
 */
export function logServerEvent(input: StructuredEventInput): StructuredLogRecord {
  const record = buildStructuredLogEvent(input);
  if (process.env.GETSTUDY_QUIET_LOGS === '1') {
    return record;
  }
  const emitInfo =
    process.env.GETSTUDY_STRUCTURED_LOGS === '1' || process.env.NODE_ENV === 'production';
  if (record.level === 'info' && !emitInfo) {
    return record;
  }
  const line = JSON.stringify(record);
  if (record.level === 'error') {
    console.error(line);
  } else if (record.level === 'warn') {
    console.warn(line);
  } else {
    console.info(line);
  }
  return record;
}

export interface ApiTelemetryContext {
  readonly requestId: string;
  readonly setErrorCode: (code: string) => void;
  readonly setOutcome: (outcome: StructuredOutcome) => void;
}

function attachRequestIdHeader(response: Response, requestId: string): Response {
  try {
    response.headers.set('X-Request-Id', requestId);
    return response;
  } catch {
    const clonedHeaders = new Headers(response.headers);
    clonedHeaders.set('X-Request-Id', requestId);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: clonedHeaders,
    });
  }
}

function deriveOutcomeFromStatus(status: number): StructuredOutcome {
  if (status >= 200 && status < 400) return 'ok';
  if (status === 401 || status === 403 || status === 404 || status === 429) return 'denied';
  if (status === 408 || status === 504) return 'timeout';
  if (status === 503) return 'unavailable';
  if (status >= 400 && status < 500) return 'invalid';
  return 'error';
}

/**
 * Next 16-compatible API route telemetry wrapper supporting both static `(request)`
 * and dynamic `(request, context)` handlers. Uses Web Crypto (`globalThis.crypto`)
 * so it remains safe under containment checks and emits strictly zero-PII RED JSON logs.
 */
export function withApiTelemetry<TContext = { readonly params: Promise<Record<string, unknown>> }>(
  scope: string,
  event: string,
  handler: (request: Request, telemetry: ApiTelemetryContext, context: TContext) => Promise<Response>,
): (request: Request, context: TContext) => Promise<Response> {
  return async (request: Request, context: TContext): Promise<Response> => {
    const startedAtMs = Date.now();
    const incomingId = request.headers.get('x-request-id') ?? undefined;
    const requestId = sanitizeCorrelationId(incomingId) ?? globalThis.crypto.randomUUID();

    let explicitErrorCode: string | undefined;
    let explicitOutcome: StructuredOutcome | undefined;

    const telemetry: ApiTelemetryContext = {
      requestId,
      setErrorCode: (code: string) => {
        explicitErrorCode = code;
      },
      setOutcome: (outcome: StructuredOutcome) => {
        explicitOutcome = outcome;
      },
    };

    try {
      const response = await handler(request, telemetry, context);
      const status = response.status;
      const outcome = explicitOutcome ?? deriveOutcomeFromStatus(status);
      const level: LogLevel = status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info';
      logServerEvent({
        level,
        scope,
        event,
        status,
        durationMs: Math.max(0, Date.now() - startedAtMs),
        outcome,
        errorCode: explicitErrorCode,
        correlationId: requestId,
      });
      return attachRequestIdHeader(response, requestId);
    } catch (err) {
      const classified = classifyErrorOutcome(err, request.signal);
      logServerEvent({
        level: classified.outcome === 'aborted' ? 'info' : 'error',
        scope,
        event,
        status: 500,
        durationMs: Math.max(0, Date.now() - startedAtMs),
        outcome: explicitOutcome ?? classified.outcome,
        errorCode: explicitErrorCode ?? classified.errorCode,
        correlationId: requestId,
      });
      throw err;
    }
  };
}
