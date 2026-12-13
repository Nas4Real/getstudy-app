import { evidenceRequest } from '@/lib/ai/http';

export async function GET(request: Request, ctx: { params: Promise<{ runId: string }> }) {
  return evidenceRequest(request, {kind:'snapshot', id:(await ctx.params).runId});
}
