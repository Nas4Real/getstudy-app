import { DashboardPanel } from '@/components/workspace/DashboardPanel';
import { loadDashboard, type DashboardData } from '@/lib/workspace/data';
import { getWorkspaceBootstrap } from '@/lib/workspace/requireWorkspaceUser';

export default async function DashboardPage() {
  const { client, subjects, zone } = await getWorkspaceBootstrap();
  let initialData: DashboardData | undefined;
  if (subjects && zone) {
    try {
      initialData = await loadDashboard(client, subjects, zone);
    } catch {
      initialData = undefined;
    }
  }
  return <DashboardPanel initialData={initialData} initialZone={zone} />;
}
