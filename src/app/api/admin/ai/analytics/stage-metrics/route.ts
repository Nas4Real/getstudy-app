import { zeroOracleMethodNotFound } from '@/lib/admin/zero-oracle-methods';
import { adminStudioRequest } from '@/lib/ai/studio-http';

export function GET(request: Request) {
  return adminStudioRequest(request, { kind: 'get_stage_metrics_summary' });
}

export const POST = zeroOracleMethodNotFound;
export const PUT = zeroOracleMethodNotFound;
export const PATCH = zeroOracleMethodNotFound;
export const DELETE = zeroOracleMethodNotFound;
export const OPTIONS = zeroOracleMethodNotFound;
export const HEAD = zeroOracleMethodNotFound;
