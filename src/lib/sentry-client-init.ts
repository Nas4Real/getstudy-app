import { init } from '@sentry/nextjs';
import { sentryOptions } from './sentry';

let initialized = false;

export function initClientSentry(): boolean {
  if (initialized || !sentryOptions.enabled) return false;
  initialized = true;
  init({
    ...sentryOptions,
    integrations: (defaults) => defaults.filter(({ name }) => name !== 'BrowserSession'),
  });
  return true;
}
