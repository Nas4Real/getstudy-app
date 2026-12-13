import { adminStudioRequest } from '@/lib/ai/studio-http';

export async function POST(
  request: Request,
  context: { params: Promise<{ attemptId: string }> },
) {
  const { attemptId } = await context.params;
  return adminStudioRequest(request, { kind: 'reconcile_attempt', attemptId });
}
