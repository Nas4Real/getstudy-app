import { evidenceRequest } from '@/lib/ai/http';

export async function GET(request: Request, ctx: { params: Promise<{ documentId: string }> }) {
  return evidenceRequest(request, {kind:'source', id:(await ctx.params).documentId});
}
