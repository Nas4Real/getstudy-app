import { serverSupabase } from '@/lib/supabase/server';
import {
  handleAdminStudioApi,
  type AdminStudioAction,
  type StudioRpcClient,
} from './studio-api';

export function adminStudioRequest(request: Request, action: AdminStudioAction) {
  return handleAdminStudioApi(
    request,
    action,
    async signal => (await serverSupabase(signal)) as unknown as StudioRpcClient,
  );
}
