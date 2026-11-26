import { cache } from 'react';
import { redirect } from 'next/navigation';
import { serverSupabase } from '@/lib/supabase/server';

// Layouts can be reused across navigations. Pages also verify the session.
export const requireWorkspaceUser = cache(async () => {
  const client = await serverSupabase();
  const { data: { user } } = await client.auth.getUser();
  if (!user) redirect('/login');
  return {
    id: user.id,
    email: user.email ?? '',
    name: typeof user.user_metadata.full_name === 'string'
      ? user.user_metadata.full_name
      : user.email?.split('@')[0] ?? 'Student',
  };
});

export type WorkspaceUser = Awaited<ReturnType<typeof requireWorkspaceUser>>;
