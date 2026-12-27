import { zeroOracleMethodNotFound } from '@/lib/admin/zero-oracle-methods';
import { adminStudioRequest } from '@/lib/ai/studio-http';

export async function GET(
  request: Request,
  context: { params: Promise<{ revisionId: string }> },
) {
  const { revisionId } = await context.params;
  return adminStudioRequest(request, { kind: 'list_release_governance', revisionId });
}

export const POST = zeroOracleMethodNotFound;
export const PUT = zeroOracleMethodNotFound;
export const PATCH = zeroOracleMethodNotFound;
export const DELETE = zeroOracleMethodNotFound;
export const OPTIONS = zeroOracleMethodNotFound;
export const HEAD = zeroOracleMethodNotFound;
