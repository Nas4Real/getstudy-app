import { notFound } from 'next/navigation';
import { loadAdminDashboardData } from '@/lib/admin/loadAdminDashboardData';
import { AdminAnalyticsPagesClient } from '@/components/admin/AdminAnalyticsPagesClient';

export const dynamic = 'force-dynamic';

export default async function AdminAnalyticsLearningPage() {
  const initial = await loadAdminDashboardData();
  if (!initial) notFound();

  return <AdminAnalyticsPagesClient view="learning" />;
}
