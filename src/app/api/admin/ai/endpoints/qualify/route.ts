import { zeroOracleMethodNotFound } from '@/lib/admin/zero-oracle-methods';
import { adminStudioRequest } from '@/lib/ai/studio-http';

export const maxDuration = 60;

export async function POST(request: Request) {
  return adminStudioRequest(request, { kind: 'qualify_endpoint' });
}

export const GET = zeroOracleMethodNotFound;
export const PUT = zeroOracleMethodNotFound;
export const PATCH = zeroOracleMethodNotFound;
export const DELETE = zeroOracleMethodNotFound;
export const OPTIONS = zeroOracleMethodNotFound;
export const HEAD = zeroOracleMethodNotFound;
