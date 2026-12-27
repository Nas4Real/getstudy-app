import { cache } from 'react';
import { redirect } from 'next/navigation';
import { serverSupabase } from '@/lib/supabase/server';
import { requireVerifiedSession } from '@/lib/auth/session-assurance';
import { readWorkspaceSubjects } from '@/lib/workspace/curriculum';

// Layouts can be reused across navigations. Pages also verify the session.
// Enforce live getUser() + non-anonymous + MFA aal2 assurance (#3, #36).
export const getAuthenticatedWorkspaceContext = cache(async () => {
  const client = await serverSupabase();
  const session = await requireVerifiedSession(client);
  if (!session.ok) {
    if (session.reason === 'mfa_aal2_required') {
      redirect('/auth/mfa');
    }
    redirect('/login');
  }
  const user = session.user;
  return {
    client,
    user: {
      id: user.id ?? '',
      email: user.email ?? '',
      name: typeof user.user_metadata?.full_name === 'string'
        ? user.user_metadata.full_name
        : user.email?.split('@')[0] ?? 'Student',
    },
  };
});

export const requireWorkspaceUser = cache(async () => {
  const { user } = await getAuthenticatedWorkspaceContext();
  return user;
});

// Request-scoped bootstrap shared between WorkspaceLayout and route RSC pages
// so subjects, time zone, and pending task counts are fetched once in parallel per navigation.
export const getWorkspaceBootstrap = cache(async () => {
  const { user, client } = await getAuthenticatedWorkspaceContext();
  const [subjectsResult, profileResult, pendingTasksResult] = await Promise.allSettled([
    readWorkspaceSubjects(client),
    client.from('profiles').select('time_zone').eq('id', user.id).maybeSingle(),
    client.from('tasks').select('id', { count: 'exact', head: true }).eq('completed', false),
  ]);
  const subjects = subjectsResult.status === 'fulfilled' ? subjectsResult.value : undefined;
  const zone =
    profileResult.status === 'fulfilled' && !profileResult.value.error
      ? (profileResult.value.data?.time_zone ?? 'UTC')
      : undefined;
  const pendingTasks =
    pendingTasksResult.status === 'fulfilled' && !pendingTasksResult.value.error
      ? (pendingTasksResult.value.count ?? 0)
      : undefined;
  return { user, client, subjects, zone, pendingTasks };
});

export type WorkspaceUser = Awaited<ReturnType<typeof requireWorkspaceUser>>;
