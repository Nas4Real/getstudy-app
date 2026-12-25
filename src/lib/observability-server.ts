import { metric } from '@vercel/functions';
import * as Sentry from '@sentry/nextjs';
import {
  sanitizeMetricName,
  sanitizeMetricTags,
  withApiTelemetry,
  type ApiTelemetryContext,
  type TelemetryEntryPoint,
} from './observability';

export const ADMIN_ZERO_ORACLE_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
} as const;

/**
 * Canonical ADM-01 zero-oracle 404 denial response.
 * Shared across every unauthorized admin route and the `/api/admin/[...slug]` catch-all
 * so unauthorized admin requests and genuinely nonexistent admin routes return identical
 * status, content-type, cache headers, body bytes, and zero `X-Request-Id` oracle.
 */
export function createZeroOracleNotFoundResponse(): Response {
  return Response.json({ error: 'not_found' }, { status: 404, headers: ADMIN_ZERO_ORACLE_HEADERS });
}

export function statusClassOf(status: number): string {
  if (status >= 200 && status < 300) return '2xx';
  if (status >= 300 && status < 400) return '3xx';
  if (status >= 400 && status < 500) return '4xx';
  return '5xx';
}

/**
 * Emits a strictly low-cardinality, zero-PII Vercel Custom Metric.
 * Automatically validates name/tags, drops high-cardinality/PII dimensions,
 * and swallows any runtime failure so telemetry can never affect HTTP behavior.
 */
export function emitServerMetric(
  name: string,
  value: number,
  tags?: Readonly<Record<string, string | undefined>>,
): void {
  const safeName = sanitizeMetricName(name);
  if (!safeName) return;
  if (typeof value !== 'number' || !Number.isFinite(value)) return;
  const safeTags = sanitizeMetricTags(tags);
  try {
    metric(safeName, value, safeTags);
  } catch {
    // Telemetry failure must never alter application control flow.
  }
}

export interface ServerErrorCaptureContext {
  readonly scope: string;
  readonly routeTemplate?: string;
  readonly correlationId?: string;
  readonly errorCode?: string;
}

/**
 * Captures a server-side exception to Sentry with strictly allowlisted zero-PII triage tags.
 * Swallows any Sentry failure so error reporting can never break route handling.
 */
export function captureServerError(error: unknown, ctx: ServerErrorCaptureContext): void {
  try {
    Sentry.withScope((scope) => {
      scope.setTag('runtime', 'nodejs');
      scope.setTag('scope', ctx.scope);
      if (ctx.routeTemplate) scope.setTag('routeTemplate', ctx.routeTemplate);
      if (ctx.correlationId) scope.setTag('correlationId', ctx.correlationId);
      if (ctx.errorCode) scope.setTag('errorCode', ctx.errorCode);
      Sentry.captureException(error);
    });
  } catch {
    // Telemetry failure must never alter application control flow.
  }
}

export interface ServerApiTelemetryOptions {
  readonly routeTemplate: string;
  readonly suppressRequestIdOn404?: boolean;
  readonly skipMetrics?: boolean;
  readonly entryPoint?: TelemetryEntryPoint;
}

/**
 * Server-only Next.js Route Handler telemetry wrapper combining:
 * 1. Pure-Node structured zero-PII RED JSON logging (`withApiTelemetry`)
 * 2. ADM-01 zero-oracle `X-Request-Id` suppression on 404 for admin routes
 * 3. Low-cardinality Vercel Custom Metrics (`api.requests`, `api.duration_ms`)
 * 4. Allowlisted zero-PII Sentry triage tags on unexpected 5xx failures
 */
export function withServerApiTelemetry<TContext = { readonly params: Promise<Record<string, unknown>> }>(
  scope: string,
  event: string,
  handler: (request: Request, telemetry: ApiTelemetryContext, context: TContext) => Promise<Response>,
  options: ServerApiTelemetryOptions,
): (request: Request, context: TContext) => Promise<Response> {
  const suppress404 = options.suppressRequestIdOn404 ?? scope.startsWith('admin.');
  const skipMetrics = options.skipMetrics === true || options.routeTemplate === '/api/healthz';

  return withApiTelemetry(scope, event, handler, {
    routeTemplate: options.routeTemplate,
    entryPoint: options.entryPoint ?? 'http',
    suppressRequestIdOnStatuses: suppress404 ? [404] : undefined,
    onError: (err, meta) => {
      captureServerError(err, {
        scope: meta.scope,
        routeTemplate: options.routeTemplate,
        correlationId: meta.correlationId,
        errorCode: meta.errorCode,
      });
    },
    onRecord: (record, err) => {
      if (!skipMetrics) {
        const status = record.status ?? 500;
        const outcome = record.outcome ?? 'error';
        emitServerMetric('api.requests', 1, {
          scope: record.scope,
          route: options.routeTemplate,
          status_class: statusClassOf(status),
          outcome,
          entry_point: record.entryPoint,
        });
        if (typeof record.durationMs === 'number') {
          emitServerMetric('api.duration_ms', record.durationMs, {
            scope: record.scope,
            route: options.routeTemplate,
            outcome,
          });
        }
      }
      if (err !== undefined && record.outcome !== 'aborted') {
        captureServerError(err, {
          scope: record.scope,
          routeTemplate: options.routeTemplate,
          correlationId: record.correlationId,
          errorCode: record.errorCode,
        });
      }
    },
  });
}
