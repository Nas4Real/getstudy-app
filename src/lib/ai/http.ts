import { serverSupabase } from '@/lib/supabase/server';
import { handleEvidence, type Operation } from './evidence';

export function evidenceRequest(request: Request, action: Operation) {
  return handleEvidence(request, action, serverSupabase);
}
