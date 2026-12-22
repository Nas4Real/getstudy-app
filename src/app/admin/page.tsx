import { notFound } from 'next/navigation';
import { loadAdminDashboardData } from '@/lib/admin/loadAdminDashboardData';
import { AdminOverviewPageClient } from '@/components/admin/AdminOverviewPageClient';

export const dynamic = 'force-dynamic';

export default async function AdminOverviewPage() {
  const initial = await loadAdminDashboardData();
  if (!initial) notFound();

  return (
    <AdminOverviewPageClient
      overview={initial.overview}
      revisions={initial.revisions}
      uncertainAttempts={initial.uncertainAttempts}
    />
  );
}
