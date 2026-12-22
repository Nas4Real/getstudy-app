'use client';

import { useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { AdminWorkersBackendSection, type WorkersBackendTab } from './AdminWorkersBackendSection';
import { useAdminVariants } from './AdminVariantContext';

interface AdminWorkersPageClientProps {
  readonly ingestionBlocked: boolean;
  readonly environment: string;
  readonly openRouterSlots: number;
}

export function AdminWorkersPageClient({
  ingestionBlocked,
  environment,
  openRouterSlots,
}: AdminWorkersPageClientProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { legacyLayoutVariant } = useAdminVariants();

  const urlTab = searchParams?.get('tab');
  const initialTab: WorkersBackendTab =
    urlTab === 'storage' || urlTab === 'services' || urlTab === 'workers' ? urlTab : 'workers';
  const [tab, setTabState] = useState<WorkersBackendTab>(initialTab);

  return (
    <AdminWorkersBackendSection
      variant={legacyLayoutVariant}
      title="Workers & Backend"
      activeTab={tab}
      onChangeTab={next => {
        setTabState(next);
        router.replace(`/admin/workers?tab=${next}`, { scroll: false });
      }}
      ingestionBlocked={ingestionBlocked}
      environment={environment}
      openRouterSlots={openRouterSlots}
      onOpenSafety={() => router.push('/admin/safety')}
    />
  );
}
