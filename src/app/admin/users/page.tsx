import { notFound } from 'next/navigation';
import { loadAdminDashboardData } from '@/lib/admin/loadAdminDashboardData';
import { AdminUsersSection, type UsersSectionTab } from '@/components/admin/AdminUsersSection';

export const dynamic = 'force-dynamic';

export default async function AdminUsersPage({
  searchParams,
}: {
  readonly searchParams: Promise<{ readonly tab?: string }>;
}) {
  const [initial, params] = await Promise.all([loadAdminDashboardData(), searchParams]);
  if (!initial) notFound();

  const initialTab: UsersSectionTab =
    params.tab === 'access' || params.tab === 'feedback' ? params.tab : 'directory';

  return (
    <AdminUsersSection
      variant="editorial"
      activeTab={initialTab}
      actorRole={initial.overview.actorRole}
      actorId={initial.actor.id}
      actorEmail={initial.actor.email}
      actorName={initial.actor.fullName}
      fetchedAtUtc={initial.overview.fetchedAtUtc}
    />
  );
}
