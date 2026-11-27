import * as Sentry from '@sentry/nextjs';

export async function register() {
  if (!process.env.NEXT_PUBLIC_SENTRY_DSN) return;
  const { sentryOptions } = await import('./lib/sentry');

  if (process.env.NEXT_RUNTIME === 'nodejs') {
    Sentry.init({
      ...sentryOptions,
      integrations: (defaults) => [
        ...defaults.filter(({ name }) => name !== 'ProcessSession' && name !== 'Http'),
        Sentry.httpIntegration({ disableIncomingRequestSpans: true, sessions: false }),
      ],
    });
  } else {
    Sentry.init(sentryOptions);
  }
}

export const onRequestError = Sentry.captureRequestError;
