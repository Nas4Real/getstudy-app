import { adminStudioRequest } from '@/lib/ai/studio-http';

export function POST(request: Request) {
  return adminStudioRequest(request, { kind: 'set_budget_policy' });
}
