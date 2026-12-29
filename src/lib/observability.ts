export type LogLevel = 'info' | 'warn' | 'error';

export type StructuredOutcome =
  | 'ok'
  | 'fallback'
  | 'denied'
  | 'invalid'
  | 'timeout'
  | 'unavailable'
  | 'error'
  | 'aborted'
  | 'recovered';

export type TelemetryEntryPoint = 'http' | 'cron' | 'worker' | 'cli';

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
  readonly entryPoint?: TelemetryEntryPoint;
  readonly lexicalFallbackReason?: string;
  readonly generationMode?: string;
  readonly providerOutcome?: string;
  readonly financialOutcome?: string;
  readonly validationOutcome?: string;
  readonly studentOutcome?: string;
  readonly pageDirect?: boolean;
  readonly stages?: Readonly<Record<string, number>>;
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
  readonly entryPoint?: TelemetryEntryPoint;
  readonly lexicalFallbackReason?: string;
  readonly generationMode?: string;
  readonly providerOutcome?: string;
  readonly financialOutcome?: string;
  readonly validationOutcome?: string;
  readonly studentOutcome?: string;
  readonly pageDirect?: boolean;
  readonly stages?: Readonly<Record<string, number>>;
}

const SAFE_TOKEN_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/i;
const SAFE_CORRELATION_ID_RE = /^[a-f0-9-]{8,64}$/i;
const SAFE_METRIC_NAME_RE = /^[a-z][a-z0-9._-]{0,63}$/;
const SAFE_METRIC_TAG_VALUE_RE = /^[a-z0-9/._\[\]:-]{1,64}$/i;
const UUID_VALUE_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const MAX_QUEUE_WAIT_MS = 86_400_000;
const MAX_RETRY_COUNT = 1_000;
const MAX_STAGE_KEYS = 16;
const ALLOWED_ENTRY_POINTS = new Set<TelemetryEntryPoint>(['http', 'cron', 'worker', 'cli']);
const ALLOWED_METRIC_TAG_KEYS = new Set<string>([
  'outcome',
  'route',
  'scope',
  'status_class',
  'error_code',
  'stage',
  'fallback_reason',
  'intent',
  'provider',
  'mode',
  'entry_point',
]);

export function sanitizeMetricName(name: string): string | null {
  if (typeof name !== 'string') return null;
  const trimmed = name.trim();
  if (!SAFE_METRIC_NAME_RE.test(trimmed)) return null;
  if (trimmed.startsWith('vercel.')) return null;
  return trimmed;
}

/**
 * Enforces bounded low-cardinality zero-PII metric tags.
 * Drops any non-allowlisted key (e.g. userId, email, requestId, correlationId, question)
 * and any value containing whitespace, `@`, query parameters, or UUIDs.
 */
export function sanitizeMetricTags(
  rawTags?: Readonly<Record<string, string | undefined>>,
): Record<string, string> | undefined {
  if (!rawTags || typeof rawTags !== 'object') return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawTags)) {
    if (!ALLOWED_METRIC_TAG_KEYS.has(key)) continue;
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed || trimmed.includes('@') || UUID_VALUE_RE.test(trimmed)) continue;
    if (!SAFE_METRIC_TAG_VALUE_RE.test(trimmed)) continue;
    out[key] = trimmed;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeStages(
  rawStages: Readonly<Record<string, number>> | undefined,
): Record<string, number> | undefined {
  if (!rawStages || typeof rawStages !== 'object') return undefined;
  const out: Record<string, number> = {};
  let count = 0;
  for (const [key, value] of Object.entries(rawStages)) {
    if (count >= MAX_STAGE_KEYS) break;
    if (!SAFE_TOKEN_RE.test(key)) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_QUEUE_WAIT_MS) {
      continue;
    }
    out[key] = Math.round(value * 100) / 100;
    count += 1;
  }
  return count > 0 ? out : undefined;
}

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
    entryPoint?: TelemetryEntryPoint;
    lexicalFallbackReason?: string;
    generationMode?: string;
    providerOutcome?: string;
    financialOutcome?: string;
    validationOutcome?: string;
    studentOutcome?: string;
    pageDirect?: boolean;
    stages?: Record<string, number>;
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
  if (input.entryPoint && ALLOWED_ENTRY_POINTS.has(input.entryPoint)) {
    record.entryPoint = input.entryPoint;
  }
  if (typeof input.lexicalFallbackReason === 'string' && input.lexicalFallbackReason.trim()) {
    record.lexicalFallbackReason = sanitizeToken(input.lexicalFallbackReason, 'unknown');
  }
  if (typeof input.generationMode === 'string' && input.generationMode.trim()) {
    record.generationMode = sanitizeToken(input.generationMode, 'unknown');
  }
  if (typeof input.providerOutcome === 'string' && input.providerOutcome.trim()) {
    record.providerOutcome = sanitizeToken(input.providerOutcome, 'unknown');
  }
  if (typeof input.financialOutcome === 'string' && input.financialOutcome.trim()) {
    record.financialOutcome = sanitizeToken(input.financialOutcome, 'unknown');
  }
  if (typeof input.validationOutcome === 'string' && input.validationOutcome.trim()) {
    record.validationOutcome = sanitizeToken(input.validationOutcome, 'unknown');
  }
  if (typeof input.studentOutcome === 'string' && input.studentOutcome.trim()) {
    record.studentOutcome = sanitizeToken(input.studentOutcome, 'unknown');
  }
  if (typeof input.pageDirect === 'boolean') {
    record.pageDirect = input.pageDirect;
  }
  const safeStages = sanitizeStages(input.stages);
  if (safeStages) {
    record.stages = safeStages;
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
  readonly captureError: (error: unknown, errorCode?: string) => void;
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

export interface ApiTelemetryOptions {
  readonly suppressRequestIdOnStatuses?: readonly number[];
  readonly routeTemplate?: string;
  readonly entryPoint?: TelemetryEntryPoint;
  readonly onRecord?: (record: StructuredLogRecord, error?: unknown) => void;
  readonly onError?: (error: unknown, meta: { readonly scope: string; readonly correlationId: string; readonly errorCode?: string }) => void;
}

/**
 * Next 16-compatible API route telemetry wrapper supporting both static `(request)`
 * and dynamic `(request, context)` handlers. Uses Web Crypto (`globalThis.crypto`)
 * so it remains safe under containment checks and emits strictly zero-PII RED JSON logs.
 * Telemetry hook failures are always swallowed so observability can never alter responses.
 */
export function withApiTelemetry<TContext = { readonly params: Promise<Record<string, unknown>> }>(
  scope: string,
  event: string,
  handler: (request: Request, telemetry: ApiTelemetryContext, context: TContext) => Promise<Response>,
  options?: ApiTelemetryOptions,
): (request: Request, context: TContext) => Promise<Response> {
  const suppressedStatuses = options?.suppressRequestIdOnStatuses?.length
    ? new Set(options.suppressRequestIdOnStatuses)
    : null;
  const entryPoint = options?.entryPoint ?? 'http';

  const safeNotify = (record: StructuredLogRecord, error?: unknown) => {
    if (!options?.onRecord) return;
    try {
      options.onRecord(record, error);
    } catch {
      // Observability hooks must never alter or fail an HTTP response (H13).
    }
  };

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
      captureError: (error: unknown, errorCode?: string) => {
        if (errorCode) explicitErrorCode = errorCode;
        if (!options?.onError) return;
        try {
          options.onError(error, {
            scope,
            correlationId: requestId,
            errorCode: errorCode ?? explicitErrorCode,
          });
        } catch {
          // Observability hooks must never alter or fail an HTTP response (H13).
        }
      },
    };

    try {
      const response = await handler(request, telemetry, context);
      const status = response.status;
      const outcome = explicitOutcome ?? deriveOutcomeFromStatus(status);
      const level: LogLevel = status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info';
      const record = logServerEvent({
        level,
        scope,
        event,
        status,
        durationMs: Math.max(0, Date.now() - startedAtMs),
        outcome,
        errorCode: explicitErrorCode,
        correlationId: requestId,
        entryPoint,
      });
      safeNotify(record);
      if (suppressedStatuses?.has(status)) {
        return response;
      }
      return attachRequestIdHeader(response, requestId);
    } catch (err) {
      const classified = classifyErrorOutcome(err, request.signal);
      const record = logServerEvent({
        level: classified.outcome === 'aborted' ? 'info' : 'error',
        scope,
        event,
        status: 500,
        durationMs: Math.max(0, Date.now() - startedAtMs),
        outcome: explicitOutcome ?? classified.outcome,
        errorCode: explicitErrorCode ?? classified.errorCode,
        correlationId: requestId,
        entryPoint,
      });
      safeNotify(record, err);
      throw err;
    }
  };
}
