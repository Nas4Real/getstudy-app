import { notFound } from 'next/navigation';
import { loadAdminDashboardData } from '@/lib/admin/loadAdminDashboardData';
import { AdminWorkersPageClient } from '@/components/admin/AdminWorkersPageClient';

export const dynamic = 'force-dynamic';

export default async function AdminWorkersPage() {
  const initial = await loadAdminDashboardData();
  if (!initial) notFound();

  const ingestionBlocked = initial.overview.emergencyControls.some(
    c => c.controlKey === 'ingestion_disabled' && c.disabled,
  );

  return (
    <AdminWorkersPageClient
      ingestionBlocked={ingestionBlocked}
      environment={initial.overview.activeConfig.environment}
      openRouterSlots={initial.overview.budget.reservedMicroUsd > 0 ? 1 : 0}
    />
  );
}
