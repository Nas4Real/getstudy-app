import { zeroOracleMethodNotFound } from '@/lib/admin/zero-oracle-methods';
import { adminStudioRequest } from '@/lib/ai/studio-http';

export async function POST(
  request: Request,
  context: { params: Promise<{ attemptId: string }> },
) {
  const { attemptId } = await context.params;
  return adminStudioRequest(request, { kind: 'reconcile_attempt', attemptId });
}

export const GET = zeroOracleMethodNotFound;
export const PUT = zeroOracleMethodNotFound;
export const PATCH = zeroOracleMethodNotFound;
export const DELETE = zeroOracleMethodNotFound;
export const OPTIONS = zeroOracleMethodNotFound;
export const HEAD = zeroOracleMethodNotFound;
