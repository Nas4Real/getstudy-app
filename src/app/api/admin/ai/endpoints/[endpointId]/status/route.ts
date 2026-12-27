import { zeroOracleMethodNotFound } from '@/lib/admin/zero-oracle-methods';
import { adminStudioRequest } from '@/lib/ai/studio-http';

export async function POST(
  request: Request,
  context: { params: Promise<{ endpointId: string }> },
) {
  const { endpointId } = await context.params;
  return adminStudioRequest(request, { kind: 'set_endpoint_status', endpointId });
}

export const GET = zeroOracleMethodNotFound;
export const PUT = zeroOracleMethodNotFound;
export const PATCH = zeroOracleMethodNotFound;
export const DELETE = zeroOracleMethodNotFound;
export const OPTIONS = zeroOracleMethodNotFound;
export const HEAD = zeroOracleMethodNotFound;
