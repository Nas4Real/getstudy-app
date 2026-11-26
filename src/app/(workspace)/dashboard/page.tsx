import { DashboardPanel } from '@/components/workspace/DashboardPanel';
import { requireWorkspaceUser } from '@/lib/workspace/requireWorkspaceUser';

export default async function DashboardPage() {
  await requireWorkspaceUser();
  return <DashboardPanel />;
}
