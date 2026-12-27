import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';
import type { Database } from '@backend/database.types';
import { getSupabaseServerCookieOptions } from '@/lib/auth/session-assurance';
import { supabaseConfig } from './config';

export async function serverSupabase(signal?: AbortSignal) {
  const { url, key } = supabaseConfig();
  const store = await cookies();
  return createServerClient<Database>(url, key, {
    cookieOptions: getSupabaseServerCookieOptions(),
    ...(signal && {
      global: {
        fetch: (input, init) => fetch(input, {
          ...init,
          cache: 'no-store',
          signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
        }),
      },
    }),
    cookies: {
      getAll: () => store.getAll(),
      setAll(values) {
        try {
          for (const { name, value, options } of values) store.set(name, value, options);
        } catch {
          // The request proxy refreshes cookies when Server Components cannot write them.
        }
      },
    },
  });
}
