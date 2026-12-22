import { notFound } from 'next/navigation';
import { loadAdminDashboardData } from '@/lib/admin/loadAdminDashboardData';
import { AdminSafetyPageClient } from '@/components/admin/AdminSafetyPageClient';

export const dynamic = 'force-dynamic';

export default async function AdminSafetyPage() {
  const initial = await loadAdminDashboardData();
  if (!initial) notFound();

  return (
    <AdminSafetyPageClient
      actor={initial.actor}
      overview={initial.overview}
      revisions={initial.revisions}
    />
  );
}
