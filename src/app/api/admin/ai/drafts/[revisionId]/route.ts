import { adminStudioRequest } from '@/lib/ai/studio-http';

export async function PATCH(
  request: Request,
  context: { params: Promise<{ revisionId: string }> },
) {
  const { revisionId } = await context.params;
  return adminStudioRequest(request, { kind: 'update_draft', revisionId });
}
