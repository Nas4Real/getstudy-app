import { initBotId } from 'botid/client/core';
import { BOTID_PROTECTED_ROUTES } from './lib/security/botid-routes';
import { sentryOptions } from './lib/sentry';

if (process.env.NEXT_PUBLIC_BOTID_ENABLED === '1') {
  initBotId({
    protect: BOTID_PROTECTED_ROUTES.map((route) => ({
      path: route.path,
      method: route.method,
      advancedOptions: { checkLevel: route.advancedOptions.checkLevel },
    })),
  });
}

if (sentryOptions.enabled) {
  void import('./lib/sentry-client-init')
    .then(({ initClientSentry }) => {
      initClientSentry();
    })
    .catch(() => {});
}
