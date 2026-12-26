import { sentryOptions } from './lib/sentry';

if (sentryOptions.enabled) {
  void import('./lib/sentry-client-init')
    .then(({ initClientSentry }) => {
      initClientSentry();
    })
    .catch(() => {});
}
