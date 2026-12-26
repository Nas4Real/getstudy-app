import { notFound } from 'next/navigation';
import { loadAdminCoreOverview } from '@/lib/admin/loadAdminDashboardData';
import { AdminAnalyticsPagesClient } from '@/components/admin/AdminAnalyticsPagesClient';

export const dynamic = 'force-dynamic';

export default async function AdminAnalyticsGrowthPage() {
  const initial = await loadAdminCoreOverview();
  if (!initial) notFound();

  return <AdminAnalyticsPagesClient view="growth" />;
}
