import type { ErrorEvent } from '@sentry/nextjs';

function sanitizeStackPath(path: string): string {
  const cleanedPath = path.split(/[?#]/, 1)[0];
  if (typeof window === 'undefined') return cleanedPath;

  const { origin, pathname } = window.location;
  if ([pathname, `${origin}${pathname}`, `app://${pathname}`].includes(cleanedPath)) {
    return '<document>';
  }
  return cleanedPath;
}

function sanitizeSentryError(event: ErrorEvent): ErrorEvent {
  delete event.request;
  delete event.user;
  delete event.extra;
  delete event.breadcrumbs;
  delete event.transaction;
  delete event.message;
  delete event.logentry;
  delete event.server_name;
  if (event.contexts?.nextjs) delete event.contexts.nextjs.request_path;

  const exceptions = event.exception?.values;
  if (!exceptions?.length) event.message = 'Unexpected application error';

  for (const exception of exceptions ?? []) {
    // Error messages can contain database values or other user-supplied text.
    exception.value = 'Unexpected application error';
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
