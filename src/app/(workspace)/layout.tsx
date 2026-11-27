import type { ReactNode } from 'react';
import { WorkspaceAnalytics } from '@/components/workspace/WorkspaceAnalytics';
import { WorkspaceApp } from '@/components/workspace/WorkspaceApp';
import { requireWorkspaceUser } from '@/lib/workspace/requireWorkspaceUser';

export const dynamic = 'force-dynamic';

export default async function WorkspaceLayout({ children }: { children: ReactNode }) {
  const user = await requireWorkspaceUser();
  const analyticsEnabled = Boolean(process.env.NEXT_PUBLIC_POSTHOG_KEY && process.env.NEXT_PUBLIC_POSTHOG_HOST);
  return (
    <WorkspaceApp key={user.id} user={user}>
      {analyticsEnabled && <WorkspaceAnalytics />}
      {children}
    </WorkspaceApp>
  );
}
