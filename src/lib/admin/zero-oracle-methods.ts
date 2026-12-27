import { createZeroOracleNotFoundResponse } from '@/lib/observability-server';

/**
 * Shared ADM-01 zero-oracle fallback handler for unimplemented HTTP verbs on concrete
 * `/api/admin/**` route files (#17, #18, #37). Ensures Next.js App Router never emits
 * 405 Method Not Allowed or auto-implemented 204+Allow on OPTIONS for admin routes.
 */
export function zeroOracleMethodNotFound(): Response {
  return createZeroOracleNotFoundResponse();
}
