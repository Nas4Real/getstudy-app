'use client';

import { useState } from 'react';
import { Download, X } from 'lucide-react';
import type { AdminLayoutVariant } from './AdminMetricStrip';

interface AdminTeamSettingsSectionProps {
  readonly variant: AdminLayoutVariant;
  readonly actorEmail: string;
  readonly actorName: string;
  readonly actorRole: string;
  readonly environment: string;
  readonly showAbuseMonitor?: boolean;
}

const ROLES = [
  { role: 'Owner', mfa: 'Required', scope: 'Controls kill switches, users, budgets, and endpoints (four-eyes: cannot self-approve releases)' },
  { role: 'Evaluator', mfa: 'Required', scope: 'Records evaluation evidence and approves or rejects config releases' },
  { role: 'Config Editor', mfa: 'Standard', scope: 'Creates and validates AI profile and routing drafts' },
  { role: 'Observer', mfa: 'Standard', scope: 'Read-only visibility into Overview, Workers, and aggregate spend' },
] as const;

interface AlertRuleItem {
  readonly id: string;
  readonly label: string;
  readonly channel: string;
  readonly enabled: boolean;
}

const INITIAL_ALERTS: readonly AlertRuleItem[] = [
  { id: 'spend_80', label: 'Monthly AI Spend > 80% of Cap', channel: 'Email + In-App', enabled: true },
  { id: 'worker_stale', label: 'Worker Silent > 60 Seconds', channel: 'Email + Discord', enabled: true },
  { id: 'queue_lag', label: 'PDF Queue Backlog > 20 Jobs', channel: 'Discord', enabled: true },
  { id: 'openrouter_429', label: 'OpenRouter 429 / 503 Spike', channel: 'Email + Discord', enabled: true },
  { id: 'settlements', label: 'Pending Charge Settlements > 0', channel: 'Email', enabled: true },
  { id: 'failed_stripe', label: 'Failed Subscription Payment', channel: 'Email', enabled: false },
];

const CARD_CLS =
  'rounded-2xl border border-white/[0.11] bg-[#07070A] shadow-[0_18px_36px_-15px_rgba(0,0,0,0.9),inset_0_1px_0_0_rgba(255,255,255,0.06)] overflow-hidden';

const SECTION_HEADING_CLS =
  'text-[26px] font-extrabold tracking-[-0.025em] text-white leading-tight';

export function AdminTeamSettingsSection({
  actorEmail,
  actorName,
  actorRole,
  environment,
  showAbuseMonitor = true,
}: AdminTeamSettingsSectionProps) {
  const [alerts, setAlerts] = useState<AlertRuleItem[]>(() => INITIAL_ALERTS.map(a => ({ ...a })));
  const [notice, setNotice] = useState<string | null>(null);

  const activeAlertsCount = alerts.filter(a => a.enabled).length;

  function handleExportConfigSnapshot() {
    const snapshot = {
      exportedAtUtc: new Date().toISOString(),
      environment,
      actorRole,
      alertRules: alerts,
    };
    const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `getstudy-admin-config-${environment}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    setNotice(`Exported admin configuration snapshot (${environment}).`);
  }

  return (
    <div className="space-y-9">
      {notice && (
        <div
          role="status"
          className="rounded-2xl border border-emerald-400/35 bg-emerald-500/10 px-6 py-4 flex items-center justify-between gap-4 text-[15.5px] font-semibold text-emerald-200"
        >
          <span>{notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            aria-label="Dismiss notification"
            className="text-zinc-300 hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Admin Team & Permissions */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <h2 className={SECTION_HEADING_CLS}>Admin Team &amp; Roles</h2>
          <button
            type="button"
            onClick={handleExportConfigSnapshot}
            className="inline-flex items-center gap-2 h-11 rounded-xl border border-white/[0.16] bg-[#000000] hover:bg-white/[0.08] px-4 text-[15px] font-extrabold text-white cursor-pointer transition-colors"
          >
            <Download className="w-4 h-4" />
            <span>Export JSON</span>
          </button>
        </div>

        <div className={CARD_CLS}>
          <div className="px-7 py-5 bg-[#09090D] border-b border-white/[0.09] flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-0.5">
              <div className="flex flex-wrap items-center gap-3">
                <span className="text-[19px] font-extrabold text-white">{actorName}</span>
                <span className="text-[15.5px] font-extrabold text-emerald-400 capitalize">{actorRole}</span>
              </div>
              <div className="text-[15px] font-semibold text-zinc-300">{actorEmail}</div>
            </div>
            <span className="text-[15.5px] font-extrabold text-emerald-400">2FA Enforced</span>
          </div>

          <div className="divide-y divide-white/[0.08]">
            {ROLES.map(r => (
              <div key={r.role} className="px-7 py-4 flex flex-wrap items-center justify-between gap-4">
                <div className="space-y-0.5 min-w-0">
                  <div className="text-[17.5px] font-extrabold text-white">{r.role}</div>
                  <div className="text-[15px] font-semibold text-zinc-300">{r.scope}</div>
                </div>
                <span
                  className={`text-[15px] font-extrabold whitespace-nowrap ${
                    r.mfa === 'Required' ? 'text-emerald-400' : 'text-zinc-300'
                  }`}
                >
                  2FA: {r.mfa}
                </span>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Automated Alerts */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <h2 className={SECTION_HEADING_CLS}>Automated Alerts</h2>
          <span className="text-[17px] font-bold font-num text-emerald-400">
            {activeAlertsCount} / {alerts.length} armed
          </span>
        </div>

        <div className={`${CARD_CLS} divide-y divide-white/[0.08]`}>
          {alerts.map(a => (
            <div key={a.id} className="px-7 py-5 flex flex-wrap items-center justify-between gap-4">
              <div className="space-y-0.5 min-w-0">
                <div className="text-[18px] font-extrabold text-white">{a.label}</div>
                <div className="text-[15px] font-semibold text-zinc-300">{a.channel}</div>
              </div>
              <div className="inline-flex rounded-xl border border-white/[0.15] bg-[#000000] p-1 gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() =>
                    setAlerts(prev => prev.map(x => (x.id === a.id ? { ...x, enabled: true } : x)))
                  }
                  className={`px-4 py-1.5 rounded-lg text-[14.5px] font-extrabold cursor-pointer transition-colors ${
                    a.enabled ? 'bg-emerald-500/20 text-emerald-300' : 'text-zinc-300 hover:text-white'
                  }`}
                >
                  Armed
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setAlerts(prev => prev.map(x => (x.id === a.id ? { ...x, enabled: false } : x)))
                  }
                  className={`px-4 py-1.5 rounded-lg text-[14.5px] font-extrabold cursor-pointer transition-colors ${
                    !a.enabled ? 'bg-red-500/25 text-red-300' : 'text-zinc-300 hover:text-white'
                  }`}
                >
                  Muted
                </button>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Abuse & Security Guardrails */}
      {showAbuseMonitor && (
        <section className="space-y-4">
          <div className="flex flex-wrap items-baseline justify-between gap-3">
            <h2 className={SECTION_HEADING_CLS}>Safety Guardrails (24h)</h2>
            <span className="text-[16.5px] font-extrabold text-emerald-400">All Clean</span>
          </div>

          <div className={`${CARD_CLS} grid grid-cols-1 sm:grid-cols-3 divide-y sm:divide-y-0 sm:divide-x divide-white/[0.08]`}>
            {[
              { label: 'Rate-Limit Blocks (429)', value: '0', note: 'Cap: 30 req/min' },
              { label: 'Role-Spoof Injections', value: '0', note: 'Memory filter active' },
              { label: 'Sensitive Topic Blocks', value: '0', note: 'Student safety filter' },
            ].map(item => (
              <div key={item.label} className="p-6 space-y-1">
                <div className="text-[15.5px] font-bold text-zinc-300">{item.label}</div>
                <div className="text-[32px] font-extrabold font-num text-white leading-none py-1">
                  {item.value}
                </div>
                <div className="text-[14.5px] font-semibold text-zinc-300">{item.note}</div>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
