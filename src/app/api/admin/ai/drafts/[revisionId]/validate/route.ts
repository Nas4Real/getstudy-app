import { adminStudioRequest } from '@/lib/ai/studio-http';

export async function POST(
  request: Request,
  context: { params: Promise<{ revisionId: string }> },
) {
  const { revisionId } = await context.params;
  return adminStudioRequest(request, { kind: 'validate_draft', revisionId });
}
