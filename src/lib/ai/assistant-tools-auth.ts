import { serverSupabase } from '@/lib/supabase/server';
import { toolProblem } from './assistant-tools-http';

export async function requireAuthenticatedStudent(signal: AbortSignal) {
  const client = await serverSupabase(signal);
  const { data, error } = await client.auth.getUser();
  if (signal.aborted) {
    return { response: toolProblem('request_timeout', 504) } as const;
  }
  if (error && error.name !== 'AuthSessionMissingError' && ![400, 401, 403].includes(error.status ?? 0)) {
    return { response: toolProblem('temporarily_unavailable', 503) } as const;
  }
  if (!data.user || data.user.is_anonymous) {
    return { response: toolProblem('sign_in_required', 401) } as const;
  }
  return { client, user: data.user } as const;
}
