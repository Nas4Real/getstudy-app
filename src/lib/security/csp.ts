export const PRIVATE_AUTH_PREFIXES = [
  '/login',
  '/reset-password',
  '/onboarding',
  '/splash',
  '/admin',
  '/dashboard',
  '/calendar',
  '/tasks',
  '/subjects',
  '/documents',
  '/flashcards',
  '/ai-assistant',
  '/notifications',
  '/settings',
] as const;

export const API_CONTENT_SECURITY_POLICY =
  "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export function isPrivateAuthPath(pathname: string): boolean {
  return PRIVATE_AUTH_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(prefix + '/'),
  );
}

export function generateCspNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export interface CspEnv {
  readonly NEXT_PUBLIC_SUPABASE_URL?: string;
  readonly NEXT_PUBLIC_SENTRY_DSN?: string;
  readonly NEXT_PUBLIC_POSTHOG_KEY?: string;
  readonly NEXT_PUBLIC_POSTHOG_HOST?: string;
}

export function buildConnectSources(env: CspEnv): string[] {
  const sources = ["'self'"];
  const posthogHost = env.NEXT_PUBLIC_POSTHOG_KEY ? env.NEXT_PUBLIC_POSTHOG_HOST : undefined;
  for (const raw of [env.NEXT_PUBLIC_SUPABASE_URL, env.NEXT_PUBLIC_SENTRY_DSN, posthogHost]) {
    if (!raw) continue;
    try {
      const url = new URL(raw);
      if ((url.protocol === 'https:' || url.protocol === 'http:') && !sources.includes(url.origin)) {
        sources.push(url.origin);
      }
    } catch {
      // Ignore malformed env values rather than relaxing CSP.
    }
  }
  return sources;
}

export function buildContentSecurityPolicy(options: {
  nonce: string;
  isDev: boolean;
  env: CspEnv;
}): string {
  const { nonce, isDev, env } = options;
  const connectSources = buildConnectSources(env);
  const scriptSrc = [
    "'self'",
    `'nonce-${nonce}'`,
    "'strict-dynamic'",
    ...(isDev ? ["'unsafe-eval'"] : []),
  ].join(' ');

  const directives = [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    `script-src ${scriptSrc}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com",
    "img-src 'self' data: blob: https://i.pravatar.cc https://api.dicebear.com",
    `connect-src ${connectSources.join(' ')}`,
  ];

  // Upgrade insecure subresources only when running production against an HTTPS backend,
  // preserving local HTTP dev/CI (http://127.0.0.1:3000 -> http://127.0.0.1:55421).
  if (!isDev && typeof env.NEXT_PUBLIC_SUPABASE_URL === 'string' && env.NEXT_PUBLIC_SUPABASE_URL.startsWith('https://')) {
    directives.push('upgrade-insecure-requests');
  }

  return directives.join('; ');
}
