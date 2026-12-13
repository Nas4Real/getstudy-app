import { evidenceRequest } from '@/lib/ai/http';

export function POST(request: Request) {
  return evidenceRequest(request, {kind:'account-export'});
}
