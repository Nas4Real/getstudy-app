import { adminStudioRequest } from '@/lib/ai/studio-http';

export async function POST(
  request: Request,
  context: { params: Promise<{ accountId: string }> },
) {
  const { accountId } = await context.params;
  return adminStudioRequest(request, { kind: 'get_account_usage_detail', accountId });
}
