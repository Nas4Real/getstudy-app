import { createZeroOracleNotFoundResponse } from '@/lib/observability-server';

export const dynamic = 'force-dynamic';

/**
 * ADM-01 zero-oracle catch-all for nonexistent `/api/admin/**` paths.
 * Guarantees genuinely nonexistent admin routes produce the exact same status,
 * content-type, headers, and JSON body as unauthorized calls to existing admin routes.
 */
function denyZeroOracle(): Response {
  return createZeroOracleNotFoundResponse();
}

export const GET = denyZeroOracle;
export const POST = denyZeroOracle;
export const PUT = denyZeroOracle;
export const PATCH = denyZeroOracle;
export const DELETE = denyZeroOracle;
export const OPTIONS = denyZeroOracle;
export const HEAD = denyZeroOracle;
