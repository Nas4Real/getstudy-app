import { notFound } from 'next/navigation';
import { loadAdminDashboardData } from '@/lib/admin/loadAdminDashboardData';
import { AiStudioProfilesClient } from '@/components/admin/AiStudioProfilesClient';

export const dynamic = 'force-dynamic';

export default async function AiStudioProfilesPage({
  searchParams,
}: {
  readonly searchParams: Promise<{ readonly editRevision?: string }>;
}) {
  const [initial, params] = await Promise.all([loadAdminDashboardData(), searchParams]);
  if (!initial) notFound();

  const externalBlocked = initial.overview.emergencyControls.some(
    c => (c.controlKey === 'global_ai_disabled' || c.controlKey === 'external_inference_disabled') && c.disabled,
  );

  return (
    <div className="flex flex-col h-full w-full min-h-0 overflow-hidden">
      <header className="px-5 sm:px-8 pt-5 sm:pt-7 pb-4 sm:pb-5 shrink-0 border-b border-white/[0.08] bg-black/95 sticky top-0 z-20">
        <h1 className="text-[30px] sm:text-[34px] font-extrabold tracking-[-0.025em] text-white leading-none mb-2">
          Profiles &amp; Prompts
        </h1>
        <p className="text-[15.5px] font-medium text-zinc-200 leading-snug">
          Configure AI profiles, operations, pre-prompts, skills, and routing rules.
        </p>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-5 sm:px-8 py-6 sm:py-8 pb-16 scrollbar-hide">
        <div className="mx-auto w-full max-w-[1440px]">
          <AiStudioProfilesClient
            actorRole={initial.overview.actorRole}
            environment={initial.overview.activeConfig.environment}
            fetchedAtUtc={initial.overview.fetchedAtUtc}
            endpoints={initial.overview.endpoints}
            revisions={initial.revisions}
            externalBlocked={externalBlocked}
            initialEditRevisionId={params.editRevision}
          />
        </div>
      </div>
    </div>
  );
}
