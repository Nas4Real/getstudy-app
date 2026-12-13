import { adminStudioRequest } from '@/lib/ai/studio-http';

export async function GET(
  request: Request,
  context: { params: Promise<{ revisionId: string }> },
) {
  const { revisionId } = await context.params;
  return adminStudioRequest(request, { kind: 'list_release_governance', revisionId });
}
