import type { ReactNode } from 'react';
import { notFound } from 'next/navigation';
import { loadAdminDashboardData } from '@/lib/admin/loadAdminDashboardData';
import { AdminWorkspaceShell } from '@/components/admin/AdminWorkspaceShell';

export const dynamic = 'force-dynamic';

export default async function AdminRootLayout({ children }: { readonly children: ReactNode }) {
  const initial = await loadAdminDashboardData();
  if (!initial) {
    notFound();
  }

  return (
    <AdminWorkspaceShell actor={initial.actor} overview={initial.overview}>
      {children}
    </AdminWorkspaceShell>
  );
}
