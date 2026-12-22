import { notFound } from 'next/navigation';
import { loadAdminDashboardData } from '@/lib/admin/loadAdminDashboardData';
import { AdminProductWebsiteSection, type ProductWebsiteTab } from '@/components/admin/AdminProductWebsiteSection';

export const dynamic = 'force-dynamic';

export default async function AdminProductPage({
  searchParams,
}: {
  readonly searchParams: Promise<{ readonly tab?: string }>;
}) {
  const [initial, params] = await Promise.all([loadAdminDashboardData(), searchParams]);
  if (!initial) notFound();

  const initialTab: ProductWebsiteTab =
    params.tab === 'website' || params.tab === 'announcements' ? params.tab : 'modules';

  return <AdminProductWebsiteSection variant="editorial" activeTab={initialTab} />;
}
