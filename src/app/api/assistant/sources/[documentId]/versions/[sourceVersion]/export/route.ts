import { evidenceRequest } from '@/lib/ai/http';

type Params = { documentId: string; sourceVersion: string };

export async function GET(request: Request, ctx: { params: Promise<Params> }) {
  const {documentId, sourceVersion} = await ctx.params;
  return evidenceRequest(request, {kind:'export', id:documentId, version:sourceVersion});
}
