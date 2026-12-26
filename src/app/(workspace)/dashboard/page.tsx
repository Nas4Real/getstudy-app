import { Suspense } from 'react';
import { DashboardPanel } from '@/components/workspace/DashboardPanel';
import { loadDashboard, type DashboardData } from '@/lib/workspace/data';
import { getWorkspaceBootstrap } from '@/lib/workspace/requireWorkspaceUser';

async function DashboardDataSection({
  client,
  subjects,
  zone,
}: {
  client: Awaited<ReturnType<typeof getWorkspaceBootstrap>>['client'];
  subjects: Awaited<ReturnType<typeof getWorkspaceBootstrap>>['subjects'];
  zone: string | undefined;
}) {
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

export default async function DashboardPage() {
  // Auth gate runs strictly before any <Suspense> streaming boundary (H27).
  const { client, subjects, zone } = await getWorkspaceBootstrap();
  return (
    <Suspense fallback={<p role="status" className="p-6 text-sm text-zinc-400">Loading dashboard…</p>}>
      <DashboardDataSection client={client} subjects={subjects} zone={zone} />
    </Suspense>
  );
}
