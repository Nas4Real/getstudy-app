import { adminStudioRequest } from '@/lib/ai/studio-http';

export function POST(request: Request) {
  return adminStudioRequest(request, { kind: 'list_account_usage' });
}
