import { evidenceRequest } from '@/lib/ai/http';

export async function POST(request: Request, ctx: { params: Promise<{ runId: string }> }) {
  return evidenceRequest(request, {kind:'cancel', id:(await ctx.params).runId});
}
