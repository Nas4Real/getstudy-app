import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../../../supabase/database.types.ts';

let cachedKey: string | null = null;
let cachedClient: SupabaseClient<Database> | null = null;

/**
 * Returns a module-scoped singleton Supabase service_role client keyed by (url, key).
 * Returns null gracefully when service-role credentials are not configured (e.g. local dev / CI E2E).
 */
export function getServiceRoleSupabase(override?: {
  readonly url?: string | null;
  readonly key?: string | null;
}): SupabaseClient<Database> | null {
  const url = (override?.url ?? process.env.NEXT_PUBLIC_SUPABASE_URL ?? '').trim();
  const key = (
    override?.key ??
    process.env.SUPABASE_SERVICE_ROLE_KEY ??
    process.env.SUPABASE_INDEXER_KEY ??
    ''
  ).trim();
  if (!url || !key) {
    return null;
  }
  const cacheKey = `${url}\0${key}`;
  if (cachedClient && cachedKey === cacheKey) {
    return cachedClient;
  }
  cachedKey = cacheKey;
  cachedClient = createClient<Database>(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return cachedClient;
}
