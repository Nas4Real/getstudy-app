import type { ErrorEvent } from '@sentry/nextjs';

const SAFE_CORRELATION_ID_RE = /^[a-f0-9-]{8,64}$/i;
const SAFE_TOKEN_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/i;
const SAFE_ROUTE_TEMPLATE_RE = /^\/[a-z0-9/_\[\]-]{0,120}$/i;
const UUID_SEGMENT_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const NUMERIC_SEGMENT_RE = /(?<=\/)\d+(?=\/|$)/g;
const EMAIL_SEGMENT_RE = /[^/]*@[^/]*/g;

const ALLOWED_ERROR_TYPES = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'URIError',
  'AbortError',
  'TimeoutError',
  'PersonalizationError',
  'TutorContextError',
]);

function sanitizeStackPath(path: string): string {
  const cleanedPath = path.split(/[?#]/, 1)[0];
  if (typeof window === 'undefined') return cleanedPath;

  const { origin, pathname } = window.location;
  if ([pathname, `${origin}${pathname}`, `app://${pathname}`].includes(cleanedPath)) {
    return '<document>';
  }
  return cleanedPath;
}

function sanitizeRouteTemplate(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const pathOnly = raw.split(/[?#]/, 1)[0].trim();
  if (!pathOnly.startsWith('/')) return undefined;
  const scrubbed = pathOnly
    .replace(UUID_SEGMENT_RE, '[id]')
    .replace(EMAIL_SEGMENT_RE, '[redacted]')
    .replace(NUMERIC_SEGMENT_RE, '[n]');
  return SAFE_ROUTE_TEMPLATE_RE.test(scrubbed) ? scrubbed : undefined;
}

function sanitizeTags(rawTags: ErrorEvent['tags']): Record<string, string> | undefined {
  if (!rawTags || typeof rawTags !== 'object') return undefined;
  const out: Record<string, string> = {};
  const record = rawTags as Record<string, unknown>;

  if (typeof record.correlationId === 'string' && SAFE_CORRELATION_ID_RE.test(record.correlationId.trim())) {
    out.correlationId = record.correlationId.trim();
  }
  if (typeof record.errorCode === 'string' && SAFE_TOKEN_RE.test(record.errorCode.trim())) {
    out.errorCode = record.errorCode.trim();
  }
  if (typeof record.scope === 'string' && SAFE_TOKEN_RE.test(record.scope.trim())) {
    out.scope = record.scope.trim();
  }
  if (typeof record.runtime === 'string' && SAFE_TOKEN_RE.test(record.runtime.trim())) {
    out.runtime = record.runtime.trim();
  }
  const safeRoute = sanitizeRouteTemplate(record.routeTemplate);
  if (safeRoute) {
    out.routeTemplate = safeRoute;
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Zero-PII Sentry scrubber that strips all request/user/extra/breadcrumb/raw-message data
 * while retaining strictly allowlisted operational triage tags (routeTemplate, correlationId,
 * errorCode, scope) and safe JS error class names.
 */
export function sanitizeSentryError(event: ErrorEvent): ErrorEvent {
  const safeNextPath = sanitizeRouteTemplate(event.contexts?.nextjs?.request_path);

  delete event.request;
  delete event.user;
  delete event.extra;
  delete event.breadcrumbs;
  delete event.transaction;
  delete event.message;
  delete event.logentry;
  delete event.server_name;
  if (event.contexts?.nextjs) {
    delete event.contexts.nextjs.request_path;
  }

  const safeTags = sanitizeTags(event.tags) ?? {};
  if (!safeTags.routeTemplate && safeNextPath) {
    safeTags.routeTemplate = safeNextPath;
  }
  if (Object.keys(safeTags).length > 0) {
    event.tags = safeTags;
  } else {
    delete event.tags;
  }

  const exceptions = event.exception?.values;
  if (!exceptions?.length) {
    event.message = safeTags.errorCode ? `Application error: ${safeTags.errorCode}` : 'Unexpected application error';
  }

  for (const exception of exceptions ?? []) {
    const safeType =
      typeof exception.type === 'string' && ALLOWED_ERROR_TYPES.has(exception.type)
        ? exception.type
        : 'Error';
    exception.type = safeType;
    // Never forward raw exception.value (can contain DB values or user text); emit bounded triage category only.
    exception.value = safeTags.errorCode ? `${safeType}: ${safeTags.errorCode}` : 'Unexpected application error';
    if (exception.mechanism) delete exception.mechanism.data;
    for (const frame of exception.stacktrace?.frames ?? []) {
      if (frame.filename) frame.filename = sanitizeStackPath(frame.filename);
      if (frame.abs_path) frame.abs_path = sanitizeStackPath(frame.abs_path);
      if (frame.module) frame.module = sanitizeStackPath(frame.module);
      delete frame.vars;
    }
  }

  // Sentry copies stack paths to debug images before calling beforeSend.
  for (const image of event.debug_meta?.images ?? []) {
    if (image.code_file) image.code_file = sanitizeStackPath(image.code_file);
    if ('debug_file' in image && image.debug_file) image.debug_file = sanitizeStackPath(image.debug_file);
  }
  return event;
}

export const sentryOptions = {
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
  environment: process.env.NEXT_PUBLIC_VERCEL_ENV ?? process.env.NODE_ENV,
  enabled: Boolean(process.env.NEXT_PUBLIC_SENTRY_DSN),
  sendDefaultPii: false,
  sendClientReports: false,
  tracePropagationTargets: [],
  dataCollection: {
    cookies: false,
    httpBodies: [],
    httpHeaders: false,
    urlQueryParams: false,
    userInfo: false,
  },
  beforeBreadcrumb: () => null,
  beforeSend: sanitizeSentryError,
};
