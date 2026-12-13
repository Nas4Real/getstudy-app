import { evidenceRequest } from '@/lib/ai/http';

export async function GET(request: Request, ctx: { params: Promise<{ runId: string }> }) {
  return evidenceRequest(request, {kind:'events', id:(await ctx.params).runId});
}
