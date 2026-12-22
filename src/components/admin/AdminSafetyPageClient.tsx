'use client';

import { useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import type { AdminActorProfile } from '@/lib/admin/loadAdminDashboardData';
import type { AdminOverviewPayload, StudioRevisionItem } from './aiStudioTypes';
import { AiStudioControlsClient } from './AiStudioControlsClient';
import { AdminTeamSettingsSection } from './AdminTeamSettingsSection';
import { AdminMetricStrip, type AdminMetricItem } from './AdminMetricStrip';

type SafetyTab = 'switches' | 'team' | 'logs';

interface AdminSafetyPageClientProps {
  readonly actor: AdminActorProfile;
  readonly overview: AdminOverviewPayload;
  readonly revisions: readonly StudioRevisionItem[];
}

export function AdminSafetyPageClient({
  actor,
  overview,
  revisions,
}: AdminSafetyPageClientProps) {
  const router = useRouter();
  const searchParams = useSearchParams();

  const urlTab = searchParams?.get('tab');
  const initialTab: SafetyTab =
    urlTab === 'team' || urlTab === 'logs' || urlTab === 'switches' ? urlTab : 'switches';
  const [tab, setTabState] = useState<SafetyTab>(initialTab);

  const disabledCount = overview.emergencyControls.filter(c => c.disabled).length;
  const totalSwitches = overview.emergencyControls.length;
  const activeSwitches = totalSwitches - disabledCount;

  function setTab(next: SafetyTab) {
    setTabState(next);
    router.replace(`/admin/safety?tab=${next}`, { scroll: false });
  }

  const kpiItems: readonly AdminMetricItem[] = [
    {
      label: 'Safety Switches',
      value: `${activeSwitches} / ${totalSwitches} On`,
      note: disabledCount > 0 ? `${disabledCount} paused` : 'All systems live',
      tone: disabledCount > 0 ? 'red' : 'green',
      onClick: () => setTab('switches'),
    },
    {
      label: 'Admin Team',
      value: '1',
      note: `${overview.actorRole} · 2FA enforced`,
      tone: 'green',
      onClick: () => setTab('team'),
    },
    {
      label: 'Environment',
      value:
        overview.activeConfig.environment.charAt(0).toUpperCase() +
        overview.activeConfig.environment.slice(1),
      note: `Gen ${overview.activeConfig.generation}`,
      tone: 'neutral',
      onClick: () => setTab('team'),
    },
    {
      label: 'Activity Log',
      value: String(overview.recentAudit.length),
      note: 'Recorded events',
      tone: 'neutral',
      onClick: () => setTab('logs'),
    },
  ];

  return (
    <div className="flex flex-col h-full w-full min-h-0 overflow-hidden">
      <header className="px-5 sm:px-8 pt-5 sm:pt-7 pb-4 sm:pb-5 shrink-0 flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/[0.08] bg-black/95 sticky top-0 z-20">
        <div>
          <h1 className="text-[30px] sm:text-[34px] font-extrabold tracking-[-0.025em] text-white leading-none mb-2">
            Safety &amp; Team
          </h1>
          <p className="text-[15.5px] font-medium text-zinc-200 leading-snug">
            Kill switches, admin roles, automated alerts, and audit log.
          </p>
        </div>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-5 sm:px-8 py-6 sm:py-8 pb-16 scrollbar-hide">
        <div className="mx-auto w-full max-w-[1440px] space-y-9">
          <AdminMetricStrip items={kpiItems} title="Safety Status" />

          <div className="rounded-2xl border border-white/[0.11] bg-[#040406] overflow-hidden shadow-[0_18px_36px_-15px_rgba(0,0,0,0.85)]">
            <div
              role="tablist"
              aria-label="Safety and team sections"
              className="grid grid-cols-3 divide-x divide-white/[0.08] border-b border-white/[0.10] bg-[#07070A]"
            >
              {(
                [
                  { id: 'switches', label: 'Kill Switches', alert: disabledCount > 0 },
                  { id: 'team', label: 'Team & Alerts', alert: false },
                  { id: 'logs', label: 'Activity Log', alert: false },
                ] as const
              ).map(t => {
                const active = tab === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setTab(t.id)}
                    className={`relative px-5 py-4 text-[16px] font-extrabold transition-colors cursor-pointer flex items-center justify-center gap-2 ${
                      active ? 'bg-[#040406] text-white' : 'text-zinc-300 hover:text-white hover:bg-white/[0.03]'
                    }`}
                  >
                    {active && <span className="absolute top-0 left-0 right-0 h-[2px] bg-white" />}
                    <span>{t.label}</span>
                    {t.alert && <span className="w-2 h-2 rounded-full bg-red-400 shrink-0" />}
                  </button>
                );
              })}
            </div>

            <div className="p-6 sm:p-8">
              {tab === 'switches' && (
                <AiStudioControlsClient
                  view="safety"
                  safetySection="switches"
                  variant="editorial"
                  actorRole={overview.actorRole}
                  environment={overview.activeConfig.environment}
                  fetchedAtUtc={overview.fetchedAtUtc}
                  activeGeneration={overview.activeConfig.generation}
                  emergencyControls={overview.emergencyControls}
                  revisions={revisions}
                  endpoints={overview.endpoints}
                  recentAudit={overview.recentAudit}
                />
              )}

              {tab === 'team' && (
                <AdminTeamSettingsSection
                  variant="editorial"
                  actorEmail={actor.email}
                  actorName={actor.fullName}
                  actorRole={overview.actorRole}
                  environment={overview.activeConfig.environment}
                />
              )}

              {tab === 'logs' && (
                <AiStudioControlsClient
                  view="safety"
                  safetySection="logs"
                  variant="editorial"
                  actorRole={overview.actorRole}
                  environment={overview.activeConfig.environment}
                  fetchedAtUtc={overview.fetchedAtUtc}
                  activeGeneration={overview.activeConfig.generation}
                  emergencyControls={overview.emergencyControls}
                  revisions={revisions}
                  endpoints={overview.endpoints}
                  recentAudit={overview.recentAudit}
                />
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
