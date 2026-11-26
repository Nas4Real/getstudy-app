import type { ReactNode } from 'react';
import { WorkspaceApp } from '@/components/workspace/WorkspaceApp';
import { requireWorkspaceUser } from '@/lib/workspace/requireWorkspaceUser';

export const dynamic = 'force-dynamic';

export default async function WorkspaceLayout({ children }: { children: ReactNode }) {
  const user = await requireWorkspaceUser();
  return <WorkspaceApp key={user.id} user={user}>{children}</WorkspaceApp>;
}
