import { serverSupabase } from '@/lib/supabase/server';
import { toolProblem } from './assistant-tools-http';

type ServerSupabaseClient = Awaited<ReturnType<typeof serverSupabase>>;
type AuthenticatedUser = NonNullable<
  Awaited<ReturnType<ServerSupabaseClient['auth']['getUser']>>['data']['user']
>;

export type AuthenticatedStudentResult =
  | { readonly response: Response }
  | { readonly client: ServerSupabaseClient; readonly user: AuthenticatedUser };

export async function requireAuthenticatedStudent(
  signal: AbortSignal,
): Promise<AuthenticatedStudentResult> {
  const client = await serverSupabase(signal);
  const { data, error } = await client.auth.getUser();
  if (signal.aborted) {
    return { response: toolProblem('request_timeout', 504) };
  }
  if (error && error.name !== 'AuthSessionMissingError' && ![400, 401, 403].includes(error.status ?? 0)) {
    return { response: toolProblem('temporarily_unavailable', 503) };
  }
  if (!data.user || data.user.is_anonymous) {
    return { response: toolProblem('sign_in_required', 401) };
  }
  return { client, user: data.user };
}
