import { evidenceRequest } from '@/lib/ai/http';

export async function POST(request: Request, context: {params: Promise<{kind:string}>}) {
  const {kind} = await context.params;
  return evidenceRequest(request, {kind:'account-read', resource:kind});
}
