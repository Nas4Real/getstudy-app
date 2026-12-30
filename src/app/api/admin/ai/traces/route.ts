import { zeroOracleMethodNotFound } from '@/lib/admin/zero-oracle-methods';
import { adminStudioRequest } from '@/lib/ai/studio-http';

export function GET(request: Request) {
  return adminStudioRequest(request, { kind: 'list_canary_traces' });
}

export function DELETE(request: Request) {
  return adminStudioRequest(request, { kind: 'clear_canary_traces' });
}

export const POST = zeroOracleMethodNotFound;
export const PUT = zeroOracleMethodNotFound;
export const PATCH = zeroOracleMethodNotFound;
export const OPTIONS = zeroOracleMethodNotFound;
export const HEAD = zeroOracleMethodNotFound;
