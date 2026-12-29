'use client';

import { useRouter } from 'next/navigation';
import { AiStudioGovernanceClient } from './AiStudioGovernanceClient';
import { AdminMetricStrip, type AdminMetricItem } from './AdminMetricStrip';
import type {
  CanaryAllowlistEntry,
  ReleasePostureSummary,
  StudioEndpointItem,
  StudioRevisionItem,
} from './aiStudioTypes';

interface AdminAiReleasesPageClientProps {
  readonly actorRole: string;
  readonly environment: string;
  readonly activeGeneration: number | null;
  readonly revisions: readonly StudioRevisionItem[];
  readonly endpoints: readonly StudioEndpointItem[];
  readonly releasePosture?: ReleasePostureSummary | null;
  readonly canaryAllowlist?: readonly CanaryAllowlistEntry[] | null;
}

export function AdminAiReleasesPageClient({
  actorRole,
  environment,
  activeGeneration,
  revisions,
  endpoints,
  releasePosture = null,
  canaryAllowlist = null,
}: AdminAiReleasesPageClientProps) {
  const router = useRouter();

  const publishedCount = revisions.filter(r => r.status === 'published' || r.status === 'active').length;
  const draftCount = revisions.filter(r => r.status === 'draft' || r.status === 'validated').length;
  const approvedEndpoints = endpoints.filter(e => e.approvalStatus === 'approved').length;

  const kpiItems: readonly AdminMetricItem[] = [
    {
      label: 'Active Generation',
      value: `Gen ${activeGeneration ?? 0}`,
      note: `Env: ${environment}`,
      tone: 'neutral',
    },
    {
      label: 'Live Releases',
      value: String(publishedCount),
      note: publishedCount > 0 ? 'Serving active traffic' : 'Local search baseline',
      tone: publishedCount > 0 ? 'green' : 'yellow',
    },
    {
      label: 'Pending Drafts',
      value: String(draftCount),
      note: `${revisions.length} total revisions`,
      tone: 'neutral',
    },
    {
      label: 'Approved Models',
      value: String(approvedEndpoints),
      note: `${endpoints.length} registered`,
      tone: approvedEndpoints > 0 ? 'green' : 'yellow',
    },
  ];

  return (
    <div className="flex flex-col h-full w-full min-h-0 overflow-hidden">
      <header className="px-5 sm:px-8 pt-5 sm:pt-7 pb-4 sm:pb-5 shrink-0 border-b border-white/[0.08] bg-black/95 sticky top-0 z-20">
        <h1 className="text-[30px] sm:text-[34px] font-extrabold tracking-[-0.025em] text-white leading-none mb-2">
          Releases &amp; Rollout
        </h1>
        <p className="text-[15.5px] font-medium text-zinc-200 leading-snug">
          Validate drafts, review evaluations, publish live, or roll back safely.
        </p>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-5 sm:px-8 py-6 sm:py-8 pb-16 scrollbar-hide">
        <div className="mx-auto w-full max-w-[1440px] space-y-9">
          <AdminMetricStrip items={kpiItems} title="Release Pipeline" />

          <AiStudioGovernanceClient
            variant="editorial"
            actorRole={actorRole}
            environment={environment}
            activeGeneration={activeGeneration ?? 0}
            revisions={revisions}
            endpoints={endpoints}
            releasePosture={releasePosture}
            canaryAllowlist={canaryAllowlist}
            onEditRevision={revId => router.push(`/admin/ai?editRevision=${encodeURIComponent(revId)}`)}
          />
        </div>
      </div>
    </div>
  );
}
