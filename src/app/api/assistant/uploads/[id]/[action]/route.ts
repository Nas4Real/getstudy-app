import { evidenceRequest } from '@/lib/ai/http';

type Params = { id: string; action: string };

export async function POST(request: Request, ctx: { params: Promise<Params> }) {
  const {id, action} = await ctx.params;
  return evidenceRequest(request, {kind:'upload', id, action});
}
