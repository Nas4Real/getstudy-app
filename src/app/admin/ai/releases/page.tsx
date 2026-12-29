import { notFound } from 'next/navigation';
import { loadAdminDashboardData } from '@/lib/admin/loadAdminDashboardData';
import { AdminAiReleasesPageClient } from '@/components/admin/AdminAiReleasesPageClient';

export const dynamic = 'force-dynamic';

export default async function AiStudioReleasesPage() {
  const initial = await loadAdminDashboardData();
  if (!initial) notFound();

  return (
    <AdminAiReleasesPageClient
      actorRole={initial.overview.actorRole}
      environment={initial.overview.activeConfig.environment}
      activeGeneration={initial.overview.activeConfig.generation}
      revisions={initial.revisions}
      endpoints={initial.overview.endpoints}
      releasePosture={initial.overview.releasePosture ?? null}
      canaryAllowlist={initial.overview.canaryAllowlist ?? null}
    />
  );
}
