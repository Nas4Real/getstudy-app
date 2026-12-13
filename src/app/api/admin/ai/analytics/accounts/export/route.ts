import { adminStudioRequest } from '@/lib/ai/studio-http';

export function POST(request: Request) {
  return adminStudioRequest(request, { kind: 'export_account_usage_csv' });
}
