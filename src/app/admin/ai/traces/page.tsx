import { notFound } from 'next/navigation';
import { loadAdminDashboardData } from '@/lib/admin/loadAdminDashboardData';
import { AdminAiTracesSection } from '@/components/admin/AdminAiTracesSection';

export const dynamic = 'force-dynamic';

export default async function AiStudioTracesPage() {
  const initial = await loadAdminDashboardData();
  if (!initial) notFound();

  return <AdminAiTracesSection variant="editorial" />;
}
