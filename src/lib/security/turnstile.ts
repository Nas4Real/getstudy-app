export const TURNSTILE_ORIGIN = 'https://challenges.cloudflare.com';
export const TURNSTILE_SCRIPT_SRC = `${TURNSTILE_ORIGIN}/turnstile/v0/api.js?render=explicit`;

const TURNSTILE_SITE_KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;

export type TurnstileAction = 'signin' | 'signup' | 'forgot' | 'settings_recovery';

export interface TurnstileEnv {
  readonly NEXT_PUBLIC_TURNSTILE_SITE_KEY?: string;
}

export function normalizeTurnstileSiteKey(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!TURNSTILE_SITE_KEY_RE.test(trimmed)) return null;
  return trimmed;
}

/**
 * Client-safe reader using literal process.env.NEXT_PUBLIC_* access so Next.js
 * statically inlines the value into browser bundles.
 */
export function getClientTurnstileSiteKey(): string | null {
  return normalizeTurnstileSiteKey(process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY);
}

export function isTurnstileEnabled(env?: TurnstileEnv): boolean {
  const raw = env
    ? env.NEXT_PUBLIC_TURNSTILE_SITE_KEY
    : process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
  return normalizeTurnstileSiteKey(raw) !== null;
}
