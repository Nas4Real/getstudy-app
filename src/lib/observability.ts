export type LogLevel = 'info' | 'warn' | 'error';

export interface StructuredEventInput {
  readonly level: LogLevel;
  readonly scope: string;
  readonly event: string;
  readonly status?: number;
  readonly durationMs?: number;
  readonly outcome?: 'ok' | 'denied' | 'invalid' | 'error' | 'aborted';
  readonly errorCode?: string;
}

export interface StructuredLogRecord {
  readonly ts: string;
  readonly level: LogLevel;
  readonly scope: string;
  readonly event: string;
  readonly status?: number;
  readonly durationMs?: number;
  readonly outcome?: 'ok' | 'denied' | 'invalid' | 'error' | 'aborted';
  readonly errorCode?: string;
}

const SAFE_TOKEN_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/i;

function sanitizeToken(value: string | undefined, fallback: string): string {
  if (!value) return fallback;
  const trimmed = value.trim();
  return SAFE_TOKEN_RE.test(trimmed) ? trimmed : fallback;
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
    outcome?: 'ok' | 'denied' | 'invalid' | 'error' | 'aborted';
    errorCode?: string;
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
