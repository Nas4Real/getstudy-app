import type { ReactNode } from 'react';
import { WorkspaceAnalytics } from '@/components/workspace/WorkspaceAnalytics';
import { WorkspaceApp } from '@/components/workspace/WorkspaceApp';
import { getWorkspaceBootstrap } from '@/lib/workspace/requireWorkspaceUser';

export const dynamic = 'force-dynamic';

export default async function WorkspaceLayout({ children }: { children: ReactNode }) {
  const analyticsEnabled = Boolean(process.env.NEXT_PUBLIC_POSTHOG_KEY && process.env.NEXT_PUBLIC_POSTHOG_HOST);
  const { user, subjects: initialSubjects, zone: initialZone, pendingTasks: initialPendingTasks } = await getWorkspaceBootstrap();

  return (
    <WorkspaceApp
      key={user.id}
      user={user}
      initialSubjects={initialSubjects}
      initialZone={initialZone}
      initialPendingTasks={initialPendingTasks}
    >
      {analyticsEnabled && <WorkspaceAnalytics />}
      {children}
    </WorkspaceApp>
  );
}
