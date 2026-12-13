import { adminStudioRequest } from '@/lib/ai/studio-http';

export function GET(request: Request) {
  return adminStudioRequest(request, { kind: 'get_analytics_summary' });
}
