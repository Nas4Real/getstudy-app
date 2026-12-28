import { createServerClient } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';
import type { Database } from '@backend/database.types';
import {
  getSupabaseServerCookieOptions,
  isSafePostAuthNextPath,
} from '@/lib/auth/session-assurance';
import { supabaseConfig } from '@/lib/supabase/config';
import {
  buildContentSecurityPolicy,
  generateCspNonce,
  isPrivateAuthPath,
} from '@/lib/security/csp';

export async function proxy(request: NextRequest) {
  const nonce = generateCspNonce();
  const csp = buildContentSecurityPolicy({
    nonce,
    isDev: process.env.NODE_ENV === 'development',
    env: {
      NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
      NEXT_PUBLIC_SENTRY_DSN: process.env.NEXT_PUBLIC_SENTRY_DSN,
      NEXT_PUBLIC_POSTHOG_KEY: process.env.NEXT_PUBLIC_POSTHOG_KEY,
      NEXT_PUBLIC_POSTHOG_HOST: process.env.NEXT_PUBLIC_POSTHOG_HOST,
      NEXT_PUBLIC_TURNSTILE_SITE_KEY: process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY,
    },
  });

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('Content-Security-Policy', csp);

  let response = NextResponse.next({
    request: { headers: requestHeaders },
  });

  const pathname = request.nextUrl.pathname;
  const isPrivate = isPrivateAuthPath(pathname);
  const shouldRefreshLandingSession =
    !isPrivate &&
    pathname === '/' &&
    request.cookies.getAll().some((cookie) => cookie.name.startsWith('sb-'));
  if (isPrivate || shouldRefreshLandingSession) {
    const { url, key } = supabaseConfig();
    const supabase = createServerClient<Database>(url, key, {
      cookieOptions: getSupabaseServerCookieOptions(),
      cookies: {
        getAll: () => request.cookies.getAll(),
        setAll(values, headers) {
          for (const { name, value } of values) request.cookies.set(name, value);
          const refreshedHeaders = new Headers(request.headers);
          refreshedHeaders.set('x-nonce', nonce);
          refreshedHeaders.set('Content-Security-Policy', csp);
          response = NextResponse.next({
            request: { headers: refreshedHeaders },
          });
          for (const { name, value, options } of values) response.cookies.set(name, value, options);
          for (const [name, value] of Object.entries(headers ?? {})) response.headers.set(name, value);
        },
      },
    });

    const { data: claimsData } = await supabase.auth.getClaims();
    if (isPrivate) {
      const claims = claimsData?.claims;
      const isAdminPath = pathname === '/admin' || pathname.startsWith('/admin/');
      const isAuthExemptPath =
        pathname === '/login' || pathname === '/auth/mfa' || pathname === '/splash';

      if (claims?.sub && !isAuthExemptPath && !isAdminPath) {
        if (claims.is_anonymous === true) {
          const loginRedirect = NextResponse.redirect(new URL('/login', request.url));
          loginRedirect.headers.set('Cache-Control', 'private, no-store');
          loginRedirect.headers.set('Content-Security-Policy', csp);
          return loginRedirect;
        }
        if (claims.aal !== 'aal2') {
          const { data: aalData, error: aalError } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
          if (aalError || (aalData?.nextLevel === 'aal2' && aalData.currentLevel !== 'aal2')) {
            const safeNext = isSafePostAuthNextPath(pathname + request.nextUrl.search, '/dashboard');
            const mfaUrl = new URL('/auth/mfa', request.url);
            mfaUrl.searchParams.set('next', safeNext);
            const mfaRedirect = NextResponse.redirect(mfaUrl);
            mfaRedirect.headers.set('Cache-Control', 'private, no-store');
            mfaRedirect.headers.set('Content-Security-Policy', csp);
            return mfaRedirect;
          }
        }
      }
    }
    response.headers.set('Cache-Control', 'private, no-store');
  }

  response.headers.set('Content-Security-Policy', csp);
  return response;
}

export const config = {
  matcher: ['/((?!api|_next/static|_next/image|favicon.ico|icon.svg|\\.well-known/workflow/).*)'],
};
