import { sentryOptions } from './lib/sentry';

if (sentryOptions.enabled) {
  void import('@sentry/nextjs')
    .then((Sentry) => {
      Sentry.init({
        ...sentryOptions,
        integrations: (defaults) => defaults.filter(({ name }) => name !== 'BrowserSession'),
      });
    })
    .catch(() => {});
}
