import { notFound } from 'next/navigation';
import { loadAdminDashboardData } from '@/lib/admin/loadAdminDashboardData';
import { AdminBusinessPagesClient } from '@/components/admin/AdminBusinessPagesClient';

export const dynamic = 'force-dynamic';

export default async function AdminBusinessSimulatorPage() {
  const initial = await loadAdminDashboardData();
  if (!initial) notFound();

  const externalBlocked = initial.overview.emergencyControls.some(
    c => (c.controlKey === 'global_ai_disabled' || c.controlKey === 'external_inference_disabled') && c.disabled,
  );

  return (
    <AdminBusinessPagesClient
      view="simulator"
      actorRole={initial.overview.actorRole}
      fetchedAtUtc={initial.overview.fetchedAtUtc}
      endpoints={initial.overview.endpoints}
      budget={initial.overview.budget}
      uncertainAttempts={initial.uncertainAttempts}
      analyticsSummary={initial.analyticsSummary}
      externalBlocked={externalBlocked}
    />
  );
}
