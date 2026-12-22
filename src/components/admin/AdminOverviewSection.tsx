'use client';

import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useRouter } from 'next/navigation';
import { AlertTriangle, ArrowUpRight, CalendarClock, Power, X } from 'lucide-react';
import { canRolePerform } from '@/lib/ai/studio';
import { AdminMetricStrip, type AdminLayoutVariant, type AdminMetricItem } from './AdminMetricStrip';
import {
  formatExactDisplayUsd,
  type AdminOverviewPayload,
  type StudioRevisionItem,
  type StudioUncertainAttemptItem,
} from './aiStudioTypes';
import {
  OPERATION_BLUEPRINTS,
  PROFILE_DEFINITIONS,
  computeProfileLatencyAndCost,
  formatLatencyMs,
  formatMicroUsdBigInt,
  type AiProfileId,
} from './aiStudioV83Helpers';

export type OverviewTarget =
  | 'users'
  | 'revenue'
  | 'caps'
  | 'ai_profiles'
  | 'ai_models'
  | 'ai_traces'
  | 'workers'
  | 'product'
  | 'safety'
  | 'logs';

interface AdminOverviewSectionProps {
  readonly variant: AdminLayoutVariant;
  readonly overview: AdminOverviewPayload;
  readonly revisions: readonly StudioRevisionItem[];
  readonly uncertainAttempts: readonly StudioUncertainAttemptItem[];
  readonly externalBlocked: boolean;
  readonly ingestionBlocked: boolean;
  readonly onJump: (target: OverviewTarget) => void;
}

const CONTROL_COPY: Readonly<Record<string, { readonly title: string; readonly description: string }>> = {
  external_inference_disabled: {
    title: 'External AI Models',
    description: 'Send student questions to approved OpenRouter models.',
  },
  global_ai_disabled: {
    title: 'Global AI System',
    description: 'Master switch for all AI features across the workspace.',
  },
  ingestion_disabled: {
    title: 'PDF Indexing',
    description: 'Process uploaded PDFs and diagrams for course search.',
  },
};

function friendlyApiError(code: unknown): string {
  const s = typeof code === 'string' ? code : '';
  if (s.includes('mfa') || s.includes('aal2') || s.includes('step_up')) {
    return 'Turning AI back on requires 2-factor authentication on your owner account.';
  }
  if (s.includes('forbidden')) {
    return 'Only an Owner account can change live AI Power switches.';
  }
  return s ? `Could not update switch: ${s}` : 'Could not update switch. Please try again.';
}

function humanAuditTitle(action: string): string {
  const map: Record<string, string> = {
    'emergency.disable': 'Turned Off AI Switch',
    'emergency.reenable': 'Turned On AI Switch',
    'config.draft.create': 'Created Config Draft',
    'config.draft.update': 'Updated Config Draft',
    'config.validate': 'Validated Draft',
    'config.publish': 'Published Live Config',
    'config.rollback': 'Rolled Back Config',
    'endpoint.upsert': 'Updated Model',
    'budget.set': 'Updated Monthly Cap',
    'quota.set': 'Updated User Cap',
    'analytics.accounts.list': 'Checked User Usage',
    'analytics.accounts.export': 'Exported User CSV',
    'audit.export': 'Exported Audit CSV',
  };
  return map[action] ?? action.replace(/\./g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

function formatShortTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function AdminOverviewSection({
  variant,
  overview,
  revisions,
  uncertainAttempts,
  externalBlocked,
  ingestionBlocked,
  onJump,
}: AdminOverviewSectionProps) {
  const router = useRouter();
  const [powerModalOpen, setPowerModalOpen] = useState(false);
  const [switchReason, setSwitchReason] = useState('');
  const [stepUpChecked, setStepUpChecked] = useState(false);
  const [busySwitchKey, setBusySwitchKey] = useState<string | null>(null);
  const [switchFeedback, setSwitchFeedback] = useState<{ readonly kind: 'ok' | 'error'; readonly text: string } | null>(null);

  const [chartProfile, setChartProfile] = useState<AiProfileId>('affordable');
  const [chartMetric, setChartMetric] = useState<'latency' | 'cost'>('latency');

  const canDisable = canRolePerform(overview.actorRole, 'ai.emergency.disable');
  const canPublish = canRolePerform(overview.actorRole, 'ai.config.publish');
  const canTogglePower = canDisable || canPublish;

  useEffect(() => {
    if (!powerModalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busySwitchKey) setPowerModalOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [powerModalOpen, busySwitchKey]);

  async function handleToggleControl(controlKey: string, nextDisabled: boolean) {
    const trimmed =
      switchReason.trim() ||
      (nextDisabled ? 'Paused from Admin Dashboard' : 'Turned on from Admin Dashboard');
    setBusySwitchKey(controlKey);
    setSwitchFeedback(null);
    try {
      const res = await fetch('/api/admin/ai/controls', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          controlKey,
          disabled: nextDisabled,
          stepUpConfirmed: nextDisabled ? false : stepUpChecked,
          reason: trimmed,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        setSwitchFeedback({ kind: 'error', text: friendlyApiError(data.error) });
        return;
      }
      setSwitchFeedback({
        kind: 'ok',
        text: `${CONTROL_COPY[controlKey]?.title ?? controlKey} is now ${nextDisabled ? 'Off' : 'On'}.`,
      });
      setSwitchReason('');
      router.refresh();
    } catch {
      setSwitchFeedback({ kind: 'error', text: 'Could not reach the server. Try again.' });
    } finally {
      setBusySwitchKey(null);
    }
  }

  const approvedEndpoints = overview.endpoints.filter(e => e.approvalStatus === 'approved');
  const liveControlsCount = overview.emergencyControls.filter(c => !c.disabled).length;
  const powerState: 'live' | 'partial' | 'paused' = externalBlocked
    ? 'paused'
    : ingestionBlocked
      ? 'partial'
      : 'live';

  const chartMetrics = useMemo(
    () => computeProfileLatencyAndCost(new Set(PROFILE_DEFINITIONS[chartProfile].allowedFeatures)),
    [chartProfile],
  );

  const stageRows = useMemo(() => {
    const raw = chartMetrics.perStage.map(s => {
      const totalInStage = OPERATION_BLUEPRINTS.filter(op => op.stageId === s.stageId).length;
      const val = chartMetric === 'latency' ? s.latencyMs : Number(s.microUsd);
      return {
        id: s.stageId,
        title: s.title,
        activeCount: s.activeCount,
        totalCount: totalInStage || s.activeCount,
        val,
        valueText:
          chartMetric === 'latency'
            ? formatLatencyMs(s.latencyMs)
            : s.microUsd === 0n
              ? '$0.00'
              : formatMicroUsdBigInt(s.microUsd),
      };
    });
    const maxVal = Math.max(1, ...raw.map(r => r.val));
    return raw.map(r => ({
      ...r,
      pct: r.val === 0 ? 4 : Math.max(12, Math.round((r.val / maxVal) * 100)),
    }));
  }, [chartMetrics, chartMetric]);

  const spentDisplay = formatExactDisplayUsd(overview.budget.totalExposureMicroUsd);
  const capDisplay = overview.budget.policyConfigured
    ? formatExactDisplayUsd(overview.budget.globalCapMicroUsd)
    : '$0.00';

  const openPowerModal = () => {
    setSwitchFeedback(null);
    setSwitchReason('');
    setStepUpChecked(false);
    setPowerModalOpen(true);
  };

  const attentionItems = useMemo(() => {
    const items: { id: string; title: string; detail: string; severity: 'red' | 'neutral'; target: OverviewTarget; cta: string }[] = [];
    if (externalBlocked) {
      items.push({
        id: 'ai-off',
        title: 'External AI Models are Off',
        detail: 'Workspace is running in $0 local search mode.',
        severity: 'red',
        target: 'safety',
        cta: 'Open Switches',
      });
    }
    if (uncertainAttempts.length > 0) {
      items.push({
        id: 'settlements',
        title: `${uncertainAttempts.length} Timed-Out AI Charge(s) Pending`,
        detail: 'Holding monthly budget slots until settled with receipt.',
        severity: 'red',
        target: 'caps',
        cta: 'Reconcile',
      });
    }
    items.push({
      id: 'worker-stale',
      title: '1 Scientific Sandbox Worker Stale (94s)',
      detail: 'Math verification fails closed to inconclusive until restarted.',
      severity: 'red',
      target: 'workers',
      cta: 'Inspect Workers',
    });
    if (approvedEndpoints.length === 0) {
      items.push({
        id: 'no-models',
        title: 'No External Models Approved Yet',
        detail: 'Approve a ZDR model endpoint to enable live AI.',
        severity: 'neutral',
        target: 'ai_models',
        cta: 'Add Model',
      });
    }
    return items;
  }, [externalBlocked, uncertainAttempts.length, approvedEndpoints.length]);

  const kpiItems: readonly AdminMetricItem[] = [
    {
      label: 'AI Power',
      value: powerState === 'paused' ? 'Off' : powerState === 'partial' ? 'Partial' : 'On',
      note: `${liveControlsCount}/${overview.emergencyControls.length} switches active`,
      tone: powerState === 'paused' ? 'red' : 'green',
      onClick: openPowerModal,
    },
    {
      label: 'Workers Online',
      value: '4 / 5',
      note: '1 busy · 1 stale sandbox',
      tone: 'red',
      onClick: () => onJump('workers'),
    },
    {
      label: 'Monthly Spend',
      value: spentDisplay,
      note: `Cap ${capDisplay} · MRR $0`,
      onClick: () => onJump('caps'),
    },
    {
      label: 'Speed & TTFT',
      value: formatLatencyMs(chartMetrics.totalLatencyMs),
      note: '420ms TTFT · Affordable',
      onClick: () => onJump('ai_traces'),
    },
    {
      label: 'Approved Models',
      value: String(approvedEndpoints.length),
      note: `${revisions.length} saved releases`,
      onClick: () => onJump('ai_models'),
    },
  ];

  const blockCls = 'rounded-2xl border border-white/[0.13] bg-[#050507] overflow-hidden';
  const blockHeadCls =
    'px-6 py-4 bg-[#0a0a0d] border-b border-white/[0.11] flex flex-wrap items-center justify-between gap-3';

  return (
    <div className="space-y-6" data-testid="ai-studio-v83-policy-panel">
      {/* Page Title Row */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-[36px] sm:text-[40px] font-extrabold tracking-[-0.03em] text-white leading-tight">
            Overview
          </h1>
          <p className="text-[16px] font-medium text-zinc-300 mt-1.5">
            Live system health, active blockers, and exam-week demand at a glance.
          </p>
        </div>

        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => onJump('workers')}
            className="rounded-full border border-white/[0.18] bg-[#050507] hover:bg-white/[0.08] px-5 py-2.5 text-[15px] font-bold text-white cursor-pointer"
          >
            Live Workers
          </button>
          {canTogglePower && (
            <button
              type="button"
              onClick={openPowerModal}
              className="inline-flex items-center gap-2 rounded-full bg-white hover:bg-zinc-200 px-6 py-2.5 text-[15px] font-bold text-black cursor-pointer"
            >
              <Power className="w-4 h-4" />
              <span>{powerState === 'paused' ? 'Turn On AI' : 'Power Controls'}</span>
            </button>
          )}
        </div>
      </div>

      {/* 5 Executive KPI Blocks */}
      <AdminMetricStrip variant={variant} items={kpiItems} />

      {/* Row 1: Structured 2-Column Block — Needs Attention Queue (7) + Upcoming Exam Spike Forecast (5) */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        <section className={`xl:col-span-7 ${blockCls}`}>
          <div className={blockHeadCls}>
            <div className="flex items-center gap-3">
              <AlertTriangle className="w-5 h-5 text-rose-400 shrink-0" />
              <div>
                <h2 className="text-[21px] font-bold text-white">Needs Attention ({attentionItems.length})</h2>
                <p className="text-[14.5px] font-medium text-zinc-300">
                  Direct jump links to resolve active operational blockers.
                </p>
              </div>
            </div>
          </div>

          <div className="divide-y divide-white/[0.08]">
            {attentionItems.map(item => (
              <div
                key={item.id}
                className="px-6 py-4 flex items-center justify-between gap-4 hover:bg-white/[0.03]"
              >
                <div className="flex items-start gap-3 flex-1 min-w-0">
                  <span
                    className={`mt-2 w-2.5 h-2.5 rounded-full shrink-0 ${
                      item.severity === 'red' ? 'bg-rose-400' : 'bg-zinc-400'
                    }`}
                  />
                  <div className="min-w-0">
                    <div className="text-[16px] font-bold text-white">{item.title}</div>
                    <div className="text-[14.5px] font-medium text-zinc-300 mt-0.5">{item.detail}</div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => onJump(item.target)}
                  className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.18] bg-[#000000] hover:bg-white hover:text-black px-4 py-1.5 text-[14px] font-bold text-white transition-colors cursor-pointer shrink-0 whitespace-nowrap"
                >
                  <span>{item.cta}</span>
                  <ArrowUpRight className="w-4 h-4" />
                </button>
              </div>
            ))}
          </div>
        </section>

        {/* Upcoming Exam-Season Traffic Spike Forecast */}
        <section className={`xl:col-span-5 ${blockCls}`}>
          <div className={blockHeadCls}>
            <div className="flex items-center gap-3">
              <CalendarClock className="w-5 h-5 text-white shrink-0" />
              <div>
                <h2 className="text-[21px] font-bold text-white">Exam Spike Forecast</h2>
                <p className="text-[14.5px] font-medium text-zinc-300">
                  Upcoming student exams from Calendar to scale workers early.
                </p>
              </div>
            </div>
          </div>

          <div className="p-6 space-y-5">
            {[
              { window: 'Next 7 Days', exams: 18, load: 'Normal (1.4x)', pct: 32 },
              { window: 'Days 8 – 14', exams: 64, load: 'High (4.8x)', pct: 74 },
              { window: 'Days 15 – 30', exams: 92, load: 'Peak (8.2x)', pct: 95 },
            ].map(row => (
              <div key={row.window} className="space-y-2">
                <div className="flex items-center justify-between gap-3 text-[15.5px]">
                  <span className="font-bold text-white">{row.window}</span>
                  <span className="font-bold tabular-nums text-zinc-200">
                    {row.exams} exams ·{' '}
                    <span className={row.pct >= 80 ? 'text-rose-400' : 'text-emerald-400'}>{row.load}</span>
                  </span>
                </div>
                <div className="h-2.5 w-full rounded-full bg-white/[0.10] overflow-hidden">
                  <div
                    className={`h-full rounded-full ${row.pct >= 80 ? 'bg-rose-400' : 'bg-white'}`}
                    style={{ width: `${row.pct}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        </section>
      </div>

      {/* Row 2: Structured 2-Column Block — AI Pipeline by Stage (7) + Recent Admin Activity (5) */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        <section className={`xl:col-span-7 ${blockCls}`}>
          <div className={blockHeadCls}>
            <div>
              <h2 className="text-[21px] font-bold text-white">AI Pipeline by Stage</h2>
              <p className="text-[14.5px] font-medium text-zinc-300 tabular-nums">
                Total {formatLatencyMs(chartMetrics.totalLatencyMs)} ·{' '}
                {chartMetrics.totalMicroUsd === 0n ? '$0.00' : formatMicroUsdBigInt(chartMetrics.totalMicroUsd)} / question
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex rounded-full border border-white/[0.14] bg-[#000000] p-1">
                {(['latency', 'cost'] as const).map(m => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setChartMetric(m)}
                    className={`rounded-full px-3.5 py-1 text-[14px] font-bold cursor-pointer ${
                      chartMetric === m ? 'bg-white text-black' : 'text-zinc-300 hover:text-white'
                    }`}
                  >
                    {m === 'latency' ? 'Speed' : 'Cost'}
                  </button>
                ))}
              </div>
              <div className="inline-flex rounded-full border border-white/[0.14] bg-[#000000] p-1">
                {(['lean', 'affordable', 'premium'] as const).map(pid => (
                  <button
                    key={pid}
                    type="button"
                    onClick={() => setChartProfile(pid)}
                    className={`rounded-full px-3 py-1 text-[14px] font-bold capitalize cursor-pointer ${
                      chartProfile === pid ? 'bg-white/[0.18] text-white' : 'text-zinc-400 hover:text-white'
                    }`}
                  >
                    {pid}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="p-6 space-y-4">
            {stageRows.map(row => (
              <div
                key={row.id}
                onClick={() => onJump('ai_profiles')}
                className="space-y-2 cursor-pointer group"
              >
                <div className="flex items-center justify-between gap-4 text-[15.5px]">
                  <div className="flex items-center gap-3">
                    <span className="font-bold text-white group-hover:underline">{row.title}</span>
                    <span className="text-[14px] font-semibold text-zinc-400 tabular-nums">
                      {row.activeCount}/{row.totalCount} active
                    </span>
                  </div>
                  <span className="font-extrabold text-white tabular-nums">{row.valueText}</span>
                </div>
                <div className="h-2.5 w-full rounded-full bg-white/[0.10] overflow-hidden">
                  <div className="h-full rounded-full bg-white" style={{ width: `${row.pct}%` }} />
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* Recent Admin Activity */}
        <section className={`xl:col-span-5 ${blockCls}`}>
          <div className={blockHeadCls}>
            <h2 className="text-[21px] font-bold text-white">Recent Activity</h2>
            <button
              type="button"
              onClick={() => onJump('logs')}
              className="inline-flex items-center gap-1 text-[14.5px] font-bold text-zinc-200 hover:text-white cursor-pointer"
            >
              <span>All logs</span>
              <ArrowUpRight className="w-4 h-4" />
            </button>
          </div>

          {overview.recentAudit.length === 0 ? (
            <p className="p-6 text-[15.5px] font-medium text-zinc-300">No admin actions recorded yet.</p>
          ) : (
            <div className="divide-y divide-white/[0.08]">
              {overview.recentAudit.slice(0, 5).map(ev => (
                <div key={ev.eventId} className="px-6 py-4 flex items-start justify-between gap-4 hover:bg-white/[0.03]">
                  <div className="min-w-0">
                    <div className="text-[15.5px] font-bold text-white">{humanAuditTitle(ev.action)}</div>
                    <div className="text-[14px] font-medium text-zinc-300 truncate mt-0.5">{ev.reason}</div>
                  </div>
                  <span className="text-[13.5px] font-semibold text-zinc-400 whitespace-nowrap tabular-nums">
                    {formatShortTime(ev.createdAt)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      {/* PORTALED LIVE AI POWER MODAL */}
      {powerModalOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label="AI Power Controls"
            className="fixed inset-0 z-[100] flex items-center justify-center p-4 sm:p-6"
          >
            <div
              className="fixed inset-0 bg-black/85 backdrop-blur-sm"
              onClick={() => {
                if (!busySwitchKey) setPowerModalOpen(false);
              }}
              aria-hidden="true"
            />
            <div className="font-jakarta relative z-10 w-full max-w-xl rounded-2xl border border-white/[0.15] bg-[#050507] overflow-hidden">
              <div className="px-6 py-5 border-b border-white/[0.12] flex items-center justify-between gap-4 bg-[#0a0a0d]">
                <div>
                  <h2 className="text-[22px] font-bold text-white">AI Power Controls</h2>
                  <p className="text-[15px] font-medium text-zinc-300 mt-0.5">
                    Turn Off runs immediately. Turn On requires owner MFA.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={busySwitchKey !== null}
                  onClick={() => setPowerModalOpen(false)}
                  aria-label="Close power controls"
                  className="w-10 h-10 rounded-full border border-white/[0.16] bg-[#000000] hover:bg-white/[0.10] flex items-center justify-center text-white cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="p-6 space-y-5">
                {switchFeedback && (
                  <p
                    role={switchFeedback.kind === 'error' ? 'alert' : 'status'}
                    className={`rounded-xl border px-4 py-3 text-[15px] font-semibold ${
                      switchFeedback.kind === 'ok'
                        ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-200'
                        : 'border-rose-500/35 bg-rose-500/12 text-rose-200'
                    }`}
                  >
                    {switchFeedback.text}
                  </p>
                )}

                <div className="divide-y divide-white/[0.10] border-y border-white/[0.12]">
                  {overview.emergencyControls.map(ctrl => {
                    const copy = CONTROL_COPY[ctrl.controlKey] ?? { title: ctrl.controlKey, description: ctrl.reason };
                    const isOff = ctrl.disabled;
                    return (
                      <div key={ctrl.controlKey} className="py-4 flex items-center justify-between gap-4">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2.5">
                            <span className="text-[16px] font-bold text-white">{copy.title}</span>
                            <span
                              className={`rounded-full border px-2.5 py-0.5 text-[13px] font-bold ${
                                isOff
                                  ? 'border-rose-500/40 bg-rose-500/15 text-rose-300'
                                  : 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                              }`}
                            >
                              {isOff ? 'Off' : 'On'}
                            </span>
                          </div>
                          <p className="text-[14px] font-medium text-zinc-300 mt-0.5">{copy.description}</p>
                        </div>
                        <button
                          type="button"
                          disabled={busySwitchKey !== null || (isOff ? !canPublish : !canDisable)}
                          onClick={() => void handleToggleControl(ctrl.controlKey, !isOff)}
                          className={`rounded-full px-4 py-2 text-[14px] font-bold shrink-0 cursor-pointer disabled:opacity-50 ${
                            isOff
                              ? 'bg-emerald-500 hover:bg-emerald-400 text-black'
                              : 'border border-rose-500/40 bg-rose-500/15 hover:bg-rose-500/25 text-rose-200'
                          }`}
                        >
                          {busySwitchKey === ctrl.controlKey ? 'Saving...' : isOff ? 'Turn On' : 'Turn Off'}
                        </button>
                      </div>
                    );
                  })}
                </div>

                <div>
                  <label htmlFor="overview-switch-reason" className="block text-[15px] font-bold text-zinc-100">
                    Reason (saved in activity log)
                  </label>
                  <input
                    id="overview-switch-reason"
                    type="text"
                    value={switchReason}
                    onChange={e => setSwitchReason(e.target.value)}
                    placeholder="e.g. Enable AI for exam pilot"
                    className="mt-2 w-full h-12 rounded-xl border border-white/[0.16] bg-[#000000] px-4 text-[16px] text-white placeholder:text-zinc-500"
                  />
                </div>

                <label className="flex items-center gap-3 text-[15px] font-semibold text-zinc-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={stepUpChecked}
                    onChange={e => setStepUpChecked(e.target.checked)}
                    className="h-4 w-4 accent-white"
                  />
                  <span>Confirm owner MFA (required when turning switches On)</span>
                </label>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
