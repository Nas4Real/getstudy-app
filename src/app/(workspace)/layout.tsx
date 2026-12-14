import type { ReactNode } from 'react';
import { WorkspaceAnalytics } from '@/components/workspace/WorkspaceAnalytics';
import { WorkspaceApp } from '@/components/workspace/WorkspaceApp';
import { serverSupabase } from '@/lib/supabase/server';
import { readWorkspaceSubjects } from '@/lib/workspace/curriculum';
import { requireWorkspaceUser } from '@/lib/workspace/requireWorkspaceUser';

export const dynamic = 'force-dynamic';

export default async function WorkspaceLayout({ children }: { children: ReactNode }) {
  const user = await requireWorkspaceUser();
  const analyticsEnabled = Boolean(process.env.NEXT_PUBLIC_POSTHOG_KEY && process.env.NEXT_PUBLIC_POSTHOG_HOST);

  // Bootstrap subjects and time zone in parallel on the server to eliminate
  // the client-side blocking waterfall before workspace panels mount.
  const client = await serverSupabase();
  const [subjectsResult, profileResult] = await Promise.allSettled([
    readWorkspaceSubjects(client),
    client.from('profiles').select('time_zone').eq('id', user.id).maybeSingle(),
  ]);
  const initialSubjects = subjectsResult.status === 'fulfilled' ? subjectsResult.value : undefined;
  const initialZone =
    profileResult.status === 'fulfilled' && !profileResult.value.error
      ? (profileResult.value.data?.time_zone ?? 'UTC')
      : undefined;

  return (
    <WorkspaceApp
      key={user.id}
      user={user}
      initialSubjects={initialSubjects}
      initialZone={initialZone}
    >
      {analyticsEnabled && <WorkspaceAnalytics />}
      {children}
    </WorkspaceApp>
  );
}
