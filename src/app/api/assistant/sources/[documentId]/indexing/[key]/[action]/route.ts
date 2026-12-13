import { evidenceRequest } from '@/lib/ai/http';

type Params = { documentId: string; key: string; action: string };

export async function POST(request: Request, ctx: { params: Promise<Params> }) {
  const { documentId, key, action } = await ctx.params;
  return evidenceRequest(request, {kind:'indexing', id:documentId, key, action});
}
