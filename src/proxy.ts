import { createServerClient } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';
import type { Database } from '@backend/database.types';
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
    },
  });

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('Content-Security-Policy', csp);

  let response = NextResponse.next({
    request: { headers: requestHeaders },
  });

  const isPrivate = isPrivateAuthPath(request.nextUrl.pathname);
  if (isPrivate) {
    const { url, key } = supabaseConfig();
    const supabase = createServerClient<Database>(url, key, {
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

    await supabase.auth.getClaims();
    response.headers.set('Cache-Control', 'private, no-store');
  }

  response.headers.set('Content-Security-Policy', csp);
  return response;
}

export const config = {
  matcher: ['/((?!api|_next/static|_next/image|favicon.ico|icon.svg).*)'],
};
