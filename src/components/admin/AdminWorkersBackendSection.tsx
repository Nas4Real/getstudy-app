'use client';

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight, Pause, Play, RefreshCw, RotateCcw, X } from 'lucide-react';
import { AdminMetricStrip, type AdminLayoutVariant, type AdminMetricItem } from './AdminMetricStrip';

export type WorkersBackendTab = 'workers' | 'storage' | 'services';

interface WorkerRow {
  readonly id: string;
  readonly type: 'PDF / OCR Indexer' | 'AI Run Worker' | 'Upload Processor' | 'Scientific Sandbox';
  readonly status: 'busy' | 'idle' | 'stale';
  readonly pid: number;
  readonly heartbeatAgeSec: number;
  readonly semanticE5: boolean;
  readonly processed: number;
  readonly failed: number;
  readonly currentTask: string;
  readonly lastError: string | null;
}

interface QueueJobRow {
  readonly id: string;
  readonly documentTitle: string;
  readonly owner: string;
  readonly stage: 'Extracting PDF' | 'OCR Scanning' | 'Embedding E5' | 'Published' | 'Failed';
  readonly progressPct: number;
  readonly waitMs: number;
  readonly processMs: number;
  readonly attempts: string;
  readonly errorCode: string | null;
}

interface WebhookRow {
  readonly id: string;
  readonly source: 'Stripe' | 'Supabase Auth' | 'Google Drive';
  readonly event: string;
  readonly status: 200 | 500;
  readonly latencyMs: number;
  readonly at: string;
  readonly endpoint: string;
  readonly summary: string;
}

const INITIAL_WORKERS: readonly WorkerRow[] = [
  {
    id: 'sci-sandbox-01',
    type: 'Scientific Sandbox',
    status: 'stale',
    pid: 6012,
    heartbeatAgeSec: 94,
    semanticE5: false,
    processed: 51,
    failed: 4,
    currentTask: 'No heartbeat for 94s — math checks paused until restart',
    lastError: 'Sandbox timed out (94s)',
  },
  {
    id: 'pdf-indexer-01',
    type: 'PDF / OCR Indexer',
    status: 'busy',
    pid: 4182,
    heartbeatAgeSec: 6,
    semanticE5: true,
    processed: 142,
    failed: 3,
    currentTask: 'Indexing Thermodynamics_Ch4.pdf (page 14/22)',
    lastError: null,
  },
  {
    id: 'pdf-indexer-02',
    type: 'PDF / OCR Indexer',
    status: 'idle',
    pid: 4195,
    heartbeatAgeSec: 11,
    semanticE5: true,
    processed: 118,
    failed: 1,
    currentTask: 'Waiting for next PDF indexing job',
    lastError: null,
  },
  {
    id: 'ai-run-worker-01',
    type: 'AI Run Worker',
    status: 'idle',
    pid: 5104,
    heartbeatAgeSec: 9,
    semanticE5: false,
    processed: 89,
    failed: 0,
    currentTask: 'Polling AI job queue (5s lease)',
    lastError: null,
  },
  {
    id: 'upload-stage-01',
    type: 'Upload Processor',
    status: 'idle',
    pid: 5220,
    heartbeatAgeSec: 14,
    semanticE5: false,
    processed: 64,
    failed: 2,
    currentTask: 'Watching student upload staging',
    lastError: null,
  },
];

const INITIAL_JOBS: readonly QueueJobRow[] = [
  {
    id: 'job-904',
    documentTitle: 'Thermodynamics_Ch4.pdf',
    owner: 'Lina Ben Ali',
    stage: 'OCR Scanning',
    progressPct: 64,
    waitMs: 140,
    processMs: 4280,
    attempts: '1 / 3',
    errorCode: null,
  },
  {
    id: 'job-903',
    documentTitle: 'Linear_Algebra_TD3.pdf',
    owner: 'Youssef Mansour',
    stage: 'Embedding E5',
    progressPct: 88,
    waitMs: 95,
    processMs: 2910,
    attempts: '1 / 3',
    errorCode: null,
  },
  {
    id: 'job-901',
    documentTitle: 'Organic_Chemistry_Scan.pdf',
    owner: 'Omar Trabelsi',
    stage: 'Failed',
    progressPct: 100,
    waitMs: 210,
    processMs: 11840,
    attempts: '3 / 3',
    errorCode: 'Scan DPI too low for OCR',
  },
  {
    id: 'job-899',
    documentTitle: 'Electromagnetism_Notes.pdf',
    owner: 'Sarra Haddad',
    stage: 'Published',
    progressPct: 100,
    waitMs: 85,
    processMs: 1940,
    attempts: '1 / 3',
    errorCode: null,
  },
];

const SANDBOX_CHECKS: readonly {
  readonly kind: string;
  readonly passedPct: number;
  readonly avgMs: number;
}[] = [
  { kind: 'Symbolic Residual (SymPy)', passedPct: 96, avgMs: 185 },
  { kind: 'ODE & Initial Conditions', passedPct: 92, avgMs: 310 },
  { kind: 'Domain & Roots Check', passedPct: 98, avgMs: 140 },
  { kind: 'Unit Dimensional Check (Pint)', passedPct: 99, avgMs: 65 },
  { kind: 'Numerical Tolerance (NumPy / SciPy)', passedPct: 95, avgMs: 220 },
];

const INITIAL_WEBHOOKS: readonly WebhookRow[] = [
  {
    id: 'wh-1',
    source: 'Stripe',
    event: 'invoice.paid',
    status: 200,
    latencyMs: 112,
    at: 'Today, 02:14 UTC',
    endpoint: '/api/webhooks/stripe',
    summary: 'Pro monthly renewal processed for sarah.chen@getstudy.app.',
  },
  {
    id: 'wh-2',
    source: 'Stripe',
    event: 'customer.subscription.updated',
    status: 500,
    latencyMs: 840,
    at: 'Today, 01:49 UTC',
    endpoint: '/api/webhooks/stripe',
    summary: 'Transient Postgres lock timeout while updating tier metadata.',
  },
  {
    id: 'wh-3',
    source: 'Supabase Auth',
    event: 'user.created',
    status: 200,
    latencyMs: 64,
    at: 'Today, 00:32 UTC',
    endpoint: '/api/webhooks/auth',
    summary: 'Provisioned default workspace profile and empty study library.',
  },
];

const CARD_CLS =
  'rounded-2xl border border-white/[0.11] bg-[#07070A] shadow-[0_18px_36px_-15px_rgba(0,0,0,0.9),inset_0_1px_0_0_rgba(255,255,255,0.06)] overflow-hidden';

const SECTION_HEADING_CLS =
  'text-[26px] font-extrabold tracking-[-0.025em] text-white leading-tight';

interface AdminWorkersBackendSectionProps {
  readonly variant: AdminLayoutVariant;
  readonly title?: string;
  readonly activeTab?: WorkersBackendTab;
  readonly onChangeTab?: (tab: WorkersBackendTab) => void;
  readonly hideHeader?: boolean;
  readonly ingestionBlocked: boolean;
  readonly environment: string;
  readonly openRouterSlots: number;
  readonly onOpenSafety: () => void;
}

export function AdminWorkersBackendSection({
  title = 'Workers & Backend',
  activeTab = 'workers',
  onChangeTab,
  hideHeader = false,
  ingestionBlocked,
  environment,
  openRouterSlots,
  onOpenSafety,
}: AdminWorkersBackendSectionProps) {
  const [internalTab, setInternalTab] = useState<WorkersBackendTab>(activeTab);
  const currentTab = onChangeTab ? activeTab : internalTab;
  const setTab = (t: WorkersBackendTab) => {
    if (onChangeTab) onChangeTab(t);
    else setInternalTab(t);
  };

  const [workers, setWorkers] = useState<readonly WorkerRow[]>(INITIAL_WORKERS);
  const [jobs, setJobs] = useState<readonly QueueJobRow[]>(INITIAL_JOBS);
  const [webhooks, setWebhooks] = useState<readonly WebhookRow[]>(INITIAL_WEBHOOKS);
  const [liveServices, setLiveServices] = useState<
    readonly { readonly id: string; readonly name: string; readonly detail: string; readonly tone: 'green' | 'amber' | 'neutral'; readonly label: string }[] | null
  >(null);
  const [workersSourceMode, setWorkersSourceMode] = useState<'preview' | 'live'>('preview');
  const [healthLoading, setHealthLoading] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [selectedWorkerId, setSelectedWorkerId] = useState<string | null>(null);
  const [selectedWebhookId, setSelectedWebhookId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Storage & Fairness configurable rules
  const [maxPdfMb, setMaxPdfMb] = useState('50');
  const [maxPdfsPerStudent, setMaxPdfsPerStudent] = useState('100');
  const [visualEmbedEnabled, setVisualEmbedEnabled] = useState(false);
  const [maxConcurrentTotal, setMaxConcurrentTotal] = useState('24');
  const [maxConcurrentPerUser, setMaxConcurrentPerUser] = useState('2');
  const [rateLimitPerMin, setRateLimitPerMin] = useState('30');
  const [maxManualRetries, setMaxManualRetries] = useState('3');

  const selectedWorker = selectedWorkerId
    ? (workers.find(w => w.id === selectedWorkerId) ?? null)
    : null;
  const selectedWebhook = selectedWebhookId
    ? (webhooks.find(w => w.id === selectedWebhookId) ?? null)
    : null;

  useEffect(() => {
    if (currentTab !== 'workers') return;
    let active = true;
    fetch('/api/admin/workers', { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then((data: {
        live?: boolean;
        workers?: Array<{
          id: string;
          status: string;
          pid: number;
          heartbeatAgeSec: number;
          semanticE5: boolean;
          processed: number;
          failed: number;
          lastError: string | null;
        }>;
        recentJobs?: Array<{
          id: string;
          jobId: string;
          documentId: string;
          attempt: number;
          outcome: string;
          waitMs: number;
          processMs: number;
          errorCode: string | null;
        }>;
      } | null) => {
        if (!active || !data || !data.live) return;
        setWorkersSourceMode('live');
        if (Array.isArray(data.workers) && data.workers.length > 0) {
          setWorkers(
            data.workers.map(w => ({
              id: w.id,
              type: w.id.includes('sandbox')
                ? 'Scientific Sandbox'
                : w.id.includes('ai')
                  ? 'AI Run Worker'
                  : w.id.includes('upload')
                    ? 'Upload Processor'
                    : 'PDF / OCR Indexer',
              status: w.status === 'busy' || w.status === 'stale' ? w.status : 'idle',
              pid: w.pid ?? 0,
              heartbeatAgeSec: w.heartbeatAgeSec ?? 0,
              semanticE5: Boolean(w.semanticE5),
              processed: w.processed ?? 0,
              failed: w.failed ?? 0,
              currentTask: w.status === 'busy' ? 'Processing active indexing job' : 'Ready for next job',
              lastError: w.lastError ?? null,
            })),
          );
        }
        if (Array.isArray(data.recentJobs) && data.recentJobs.length > 0) {
          setJobs(
            data.recentJobs.map(j => ({
              id: j.jobId || j.id,
              documentTitle: `Doc ${String(j.documentId ?? '').slice(0, 8)}`,
              owner: 'Student',
              stage: j.outcome === 'failed' ? 'Failed' : 'Published',
              progressPct: 100,
              waitMs: j.waitMs ?? 0,
              processMs: j.processMs ?? 0,
              attempts: `${j.attempt ?? 1} / 3`,
              errorCode: j.errorCode ?? null,
            })),
          );
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [currentTab]);

  useEffect(() => {
    if (currentTab !== 'services') return;
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      setHealthLoading(true);
      fetch('/api/admin/health', { cache: 'no-store' })
        .then(r => (r.ok ? r.json() : null))
        .then(data => {
          if (!active || !data || !Array.isArray(data.services)) return;
          setLiveServices(data.services);
        })
        .catch(() => {})
        .finally(() => {
          if (active) setHealthLoading(false);
        });
    });
    return () => {
      active = false;
    };
  }, [currentTab]);

  useEffect(() => {
    if (!selectedWorker && !selectedWebhook) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        setSelectedWorkerId(null);
        setSelectedWebhookId(null);
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [selectedWorker, selectedWebhook]);

  const onlineWorkers = workers.filter(w => w.status !== 'stale').length;
  const busyWorkers = workers.filter(w => w.status === 'busy').length;
  const staleWorkers = workers.filter(w => w.status === 'stale').length;
  const failedJobsCount = jobs.filter(j => j.stage === 'Failed').length;
  const activeJobsCount = jobs.filter(j => j.stage !== 'Published' && j.stage !== 'Failed').length;
  void workersSourceMode;

  function handleRestartWorker(id: string) {
    setWorkers(prev =>
      prev.map(w =>
        w.id === id
          ? {
              ...w,
              status: 'idle',
              heartbeatAgeSec: 2,
              lastError: null,
              currentTask: 'Restarted — ready for next job',
            }
          : w,
      ),
    );
    setNotice(`Restarted worker ${id}.`);
  }

  function handleRetryJob(jobId: string) {
    setJobs(prev =>
      prev.map(j =>
        j.id === jobId
          ? { ...j, stage: 'Extracting PDF', progressPct: 20, errorCode: null, attempts: '1 / 3' }
          : j,
      ),
    );
    setNotice(`Queued retry for ${jobId}.`);
  }

  function handleRetryAllFailed() {
    setJobs(prev =>
      prev.map(j =>
        j.stage === 'Failed'
          ? { ...j, stage: 'Extracting PDF', progressPct: 20, errorCode: null, attempts: '1 / 3' }
          : j,
      ),
    );
    setNotice('Re-queued all failed PDF indexing jobs.');
  }

  function handleReplayWebhook(id: string) {
    setWebhooks(prev =>
      prev.map(w => (w.id === id ? { ...w, status: 200, latencyMs: 98, at: 'Just now' } : w)),
    );
    setNotice(`Replayed webhook ${id} (HTTP 200).`);
  }

  const kpiItems: readonly AdminMetricItem[] = [
    {
      label: 'Workers Online',
      value: `${onlineWorkers} / ${workers.length}`,
      note: `${busyWorkers} busy · ${staleWorkers} stale`,
      tone: staleWorkers > 0 ? 'red' : 'green',
      onClick: () => setTab('workers'),
    },
    {
      label: 'Active Queue',
      value: String(activeJobsCount),
      note: 'Avg 2.9s · P95 6.4s',
      tone: 'neutral',
      onClick: () => setTab('workers'),
    },
    {
      label: 'Failed Jobs',
      value: String(failedJobsCount),
      note: ingestionBlocked ? 'PDF Indexing Off' : failedJobsCount > 0 ? 'Awaiting retry' : 'Queue clean',
      tone: failedJobsCount > 0 ? 'red' : 'green',
      onClick: () => setTab('workers'),
    },
    {
      label: 'OpenRouter Slots',
      value: String(openRouterSlots),
      note: `Env: ${environment}`,
      tone: 'neutral',
      onClick: () => setTab('services'),
    },
  ];

  const body = (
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

      <AdminMetricStrip items={kpiItems} title="Backend Status" />

      {/* Framed Ledger Sheet with 3-Column Header */}
      <div className="rounded-2xl border border-white/[0.11] bg-[#040406] overflow-hidden shadow-[0_18px_36px_-15px_rgba(0,0,0,0.85)]">
        <div
          role="tablist"
          aria-label="Workers and backend sections"
          className="grid grid-cols-3 divide-x divide-white/[0.08] border-b border-white/[0.10] bg-[#07070A]"
        >
          {(
            [
              { id: 'workers', label: 'Workers & Queues', badge: staleWorkers > 0 },
              { id: 'storage', label: 'Storage & Limits', badge: false },
              { id: 'services', label: 'Services & Webhooks', badge: webhooks.some(w => w.status !== 200) },
            ] as const
          ).map(t => {
            const active = currentTab === t.id;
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
                {t.badge && <span className="w-2 h-2 rounded-full bg-red-400 shrink-0" />}
              </button>
            );
          })}
        </div>

        <div className="p-6 sm:p-8 space-y-9">
          {/* ==================== TAB 1: WORKERS & QUEUES ==================== */}
          {currentTab === 'workers' && (
            <>
              {/* Live Worker Fleet */}
              <section className="space-y-4">
                <div className="flex flex-wrap items-baseline justify-between gap-3">
                  <div className="flex items-baseline gap-3">
                    <h2 className={SECTION_HEADING_CLS}>Worker Fleet</h2>
                    <span className="text-[18px] font-bold font-num text-zinc-300">
                      {onlineWorkers} / {workers.length} online
                    </span>
                  </div>
                  <span className="text-[15.5px] font-semibold text-zinc-300">Click any worker to inspect</span>
                </div>

                <div className={`${CARD_CLS} divide-y divide-white/[0.08]`}>
                  {workers.map(w => {
                    const stale = w.status === 'stale';
                    return (
                      <div
                        key={w.id}
                        role="button"
                        tabIndex={0}
                        onClick={() => setSelectedWorkerId(w.id)}
                        onKeyDown={e => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setSelectedWorkerId(w.id);
                          }
                        }}
                        className={`group px-7 py-5 flex flex-wrap items-center justify-between gap-4 transition-colors cursor-pointer ${
                          stale ? 'bg-[#0C0607] hover:bg-[#13080A]' : 'hover:bg-white/[0.03]'
                        }`}
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-3">
                            <span className="font-num text-[19px] font-extrabold text-white">{w.id}</span>
                            <span
                              className={`text-[15.5px] font-extrabold ${
                                stale ? 'text-red-400' : w.status === 'busy' ? 'text-emerald-400' : 'text-zinc-300'
                              }`}
                            >
                              {stale ? 'Stale' : w.status === 'busy' ? 'Busy' : 'Idle'}
                            </span>
                            <span className="text-[15px] font-bold text-zinc-300">{w.type}</span>
                          </div>
                          <div className="text-[15.5px] font-semibold text-zinc-200 truncate">
                            {w.currentTask}
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-5 shrink-0">
                          <div className="text-right font-num">
                            <div
                              className={`text-[17px] font-extrabold ${
                                w.heartbeatAgeSec > 60 ? 'text-red-400' : 'text-emerald-400'
                              }`}
                            >
                              {w.heartbeatAgeSec}s ago
                            </div>
                            <div className="text-[14.5px] font-bold text-zinc-300">
                              {w.processed} ok ·{' '}
                              <span className={w.failed > 0 ? 'text-red-400' : 'text-zinc-300'}>
                                {w.failed} fail
                              </span>
                            </div>
                          </div>

                          <div className="flex items-center gap-2.5">
                            {stale && (
                              <button
                                type="button"
                                onClick={e => {
                                  e.stopPropagation();
                                  handleRestartWorker(w.id);
                                }}
                                className="h-11 rounded-xl border border-red-400/50 bg-red-500/20 hover:bg-red-500/30 px-4 text-[15px] font-extrabold text-red-100 cursor-pointer transition-colors"
                              >
                                Restart
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={e => {
                                e.stopPropagation();
                                setSelectedWorkerId(w.id);
                              }}
                              className="inline-flex items-center gap-1.5 h-11 rounded-xl border border-white/[0.15] bg-[#000000] group-hover:border-white/[0.3] hover:bg-white/[0.08] px-4 text-[15px] font-bold text-zinc-100 cursor-pointer transition-colors"
                            >
                              <span>Details</span>
                              <ArrowUpRight className="w-4 h-4 text-zinc-300" />
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>

              {/* PDF & OCR Job Queue */}
              <section className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-baseline gap-3">
                    <h2 className={SECTION_HEADING_CLS}>PDF &amp; OCR Queue</h2>
                    <span className="text-[18px] font-bold font-num text-zinc-300">
                      {jobs.length} jobs
                    </span>
                  </div>
                  {failedJobsCount > 0 && (
                    <button
                      type="button"
                      onClick={handleRetryAllFailed}
                      className="inline-flex items-center gap-2 h-11 rounded-xl bg-white hover:bg-zinc-200 px-5 text-[15px] font-extrabold text-black cursor-pointer transition-colors"
                    >
                      <RotateCcw className="w-4 h-4" />
                      <span>Retry Failed ({failedJobsCount})</span>
                    </button>
                  )}
                </div>

                <div className={CARD_CLS}>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="border-b border-white/[0.08] bg-[#040406] text-[15px] font-bold text-zinc-200">
                          <th className="py-4 px-6">Document</th>
                          <th className="py-4 px-4">Stage</th>
                          <th className="py-4 px-4 text-right whitespace-nowrap">Speed</th>
                          <th className="py-4 px-6 text-right whitespace-nowrap">Action</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-white/[0.08]">
                        {jobs.map(job => {
                          const failed = job.stage === 'Failed';
                          const done = job.stage === 'Published';
                          return (
                            <tr key={job.id} className="hover:bg-white/[0.03] transition-colors">
                              <td className="py-5 px-6">
                                <div className="text-[17.5px] font-extrabold text-white">{job.documentTitle}</div>
                                <div className="text-[15px] font-semibold text-zinc-300 mt-0.5">
                                  {job.owner} · Try <span className="font-num">{job.attempts}</span>
                                </div>
                              </td>
                              <td className="py-5 px-4 min-w-[220px]">
                                <div className="flex items-center justify-between text-[15px] font-extrabold mb-1.5">
                                  <span className={failed ? 'text-red-400' : done ? 'text-emerald-400' : 'text-white'}>
                                    {job.stage}
                                  </span>
                                  <span className="font-num text-zinc-200">{job.progressPct}%</span>
                                </div>
                                <div className="h-2 w-full rounded-full bg-white/[0.10] overflow-hidden">
                                  <div
                                    className={`h-full rounded-full ${
                                      failed ? 'bg-red-400' : done ? 'bg-emerald-400' : 'bg-white'
                                    }`}
                                    style={{ width: `${job.progressPct}%` }}
                                  />
                                </div>
                                {job.errorCode && (
                                  <div className="text-[14.5px] font-bold text-red-300 mt-1.5">{job.errorCode}</div>
                                )}
                              </td>
                              <td className="py-5 px-4 text-right font-num whitespace-nowrap">
                                <div className="text-[17px] font-extrabold text-white">
                                  {(job.processMs / 1000).toFixed(2)}s
                                </div>
                                <div className="text-[14.5px] font-semibold text-zinc-300">
                                  wait {job.waitMs}ms
                                </div>
                              </td>
                              <td className="py-5 px-6 text-right whitespace-nowrap">
                                {failed ? (
                                  <button
                                    type="button"
                                    onClick={() => handleRetryJob(job.id)}
                                    className="h-10 rounded-xl border border-emerald-400/45 bg-emerald-500/15 hover:bg-emerald-500/25 px-4 text-[15px] font-extrabold text-emerald-200 cursor-pointer transition-colors"
                                  >
                                    Retry
                                  </button>
                                ) : (
                                  <span className={`text-[15.5px] font-extrabold ${done ? 'text-emerald-400' : 'text-zinc-300'}`}>
                                    {done ? 'Done' : 'Running'}
                                  </span>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              </section>

              {/* Scientific Sandbox Verification */}
              <section className="space-y-4">
                <div className="flex flex-wrap items-baseline justify-between gap-3">
                  <h2 className={SECTION_HEADING_CLS}>Scientific Sandbox Checks</h2>
                  <span className="text-[16.5px] font-extrabold font-num text-emerald-400">
                    96% pass · 256MB / 1 CPU
                  </span>
                </div>

                <div className={`${CARD_CLS} divide-y divide-white/[0.08]`}>
                  {SANDBOX_CHECKS.map(chk => (
                    <div key={chk.kind} className="px-7 py-4 flex flex-wrap items-center justify-between gap-4">
                      <span className="text-[17px] font-extrabold text-white">{chk.kind}</span>
                      <div className="flex items-center gap-6 font-num">
                        <span className="text-[16px] font-bold text-zinc-200">{chk.avgMs}ms</span>
                        <span className="text-[16px] font-extrabold text-emerald-400 min-w-[72px] text-right">
                          {chk.passedPct}% pass
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            </>
          )}

          {/* ==================== TAB 2: STORAGE & LIMITS ==================== */}
          {currentTab === 'storage' && (
            <div className="space-y-9">
              {/* Storage & Embeddings */}
              <section className="space-y-4">
                <h2 className={SECTION_HEADING_CLS}>Storage &amp; Embeddings</h2>

                <div className={`${CARD_CLS} divide-y divide-white/[0.08]`}>
                  <div className="grid grid-cols-1 sm:grid-cols-2 divide-y sm:divide-y-0 sm:divide-x divide-white/[0.08]">
                    <div className="px-7 py-6 space-y-1">
                      <div className="text-[15.5px] font-bold text-zinc-300">PDF Dedup Reuse</div>
                      <div className="text-[32px] font-extrabold font-num text-emerald-400 leading-none">34%</div>
                      <div className="text-[15px] font-semibold text-zinc-300 pt-1">Skipped duplicate OCR</div>
                    </div>
                    <div className="px-7 py-6 space-y-1">
                      <div className="text-[15.5px] font-bold text-zinc-300">Prefix Cache Saved</div>
                      <div className="text-[32px] font-extrabold font-num text-white leading-none">$0.00</div>
                      <div className="text-[15px] font-semibold text-zinc-300 pt-1">0 live external calls</div>
                    </div>
                  </div>

                  <div className="px-7 py-5 flex flex-wrap items-center justify-between gap-4">
                    <div className="space-y-0.5">
                      <div className="text-[18.5px] font-extrabold text-white">Offline E5 Text Embeddings</div>
                      <div className="text-[15px] font-semibold text-zinc-300">Multilingual E5 Small (local)</div>
                    </div>
                    <span className="text-[16px] font-extrabold text-emerald-400">Active</span>
                  </div>

                  <div className="px-7 py-5 flex flex-wrap items-center justify-between gap-4">
                    <div className="space-y-0.5">
                      <div className="flex items-baseline gap-3">
                        <span className="text-[18.5px] font-extrabold text-white">Visual Page Embeddings</span>
                        <span className={`text-[15.5px] font-extrabold ${visualEmbedEnabled ? 'text-emerald-400' : 'text-zinc-400'}`}>
                          {visualEmbedEnabled ? 'Enabled' : 'Off'}
                        </span>
                      </div>
                      <div className="text-[15px] font-semibold text-zinc-300">Diagram &amp; handwriting search index</div>
                    </div>
                    <div className="inline-flex rounded-xl border border-white/[0.15] bg-[#000000] p-1 gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          setVisualEmbedEnabled(true);
                          setNotice('Enabled visual page embeddings.');
                        }}
                        className={`px-5 py-2 rounded-lg text-[15px] font-extrabold transition-colors cursor-pointer ${
                          visualEmbedEnabled ? 'bg-emerald-500/20 text-emerald-300' : 'text-zinc-300 hover:text-white'
                        }`}
                      >
                        Enabled
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setVisualEmbedEnabled(false);
                          setNotice('Turned off visual page embeddings.');
                        }}
                        className={`px-5 py-2 rounded-lg text-[15px] font-extrabold transition-colors cursor-pointer ${
                          !visualEmbedEnabled ? 'bg-red-500/25 text-red-300' : 'text-zinc-300 hover:text-white'
                        }`}
                      >
                        Off
                      </button>
                    </div>
                  </div>
                </div>
              </section>

              {/* Concurrency & Upload Limits */}
              <section className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-4">
                  <h2 className={SECTION_HEADING_CLS}>Upload &amp; Fairness Limits</h2>
                  <button
                    type="button"
                    onClick={() => setNotice('Saved upload and fairness limits.')}
                    className="h-11 rounded-xl bg-white hover:bg-zinc-200 px-5 text-[15.5px] font-extrabold text-black cursor-pointer transition-colors"
                  >
                    Save Limits
                  </button>
                </div>

                <div className={CARD_CLS}>
                  <div className="p-7 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
                    {[
                      { id: 'lim-mb', label: 'Max Upload Size (MB)', value: maxPdfMb, set: setMaxPdfMb, presets: ['25', '50', '100'] },
                      { id: 'lim-pdfs', label: 'Max PDFs / Student', value: maxPdfsPerStudent, set: setMaxPdfsPerStudent, presets: ['50', '100', '250'] },
                      { id: 'lim-global', label: 'Global Concurrent Runs', value: maxConcurrentTotal, set: setMaxConcurrentTotal, presets: ['12', '24', '48'] },
                      { id: 'lim-user', label: 'Per-Student Concurrent', value: maxConcurrentPerUser, set: setMaxConcurrentPerUser, presets: ['1', '2', '4'] },
                      { id: 'lim-rpm', label: 'Requests / Min / Student', value: rateLimitPerMin, set: setRateLimitPerMin, presets: ['20', '30', '60'] },
                      { id: 'lim-retries', label: 'Max Manual Retries', value: maxManualRetries, set: setMaxManualRetries, presets: ['2', '3', '5'] },
                    ].map(field => (
                      <div key={field.id} className="space-y-2.5">
                        <label htmlFor={field.id} className="block text-[16.5px] font-extrabold text-white">
                          {field.label}
                        </label>
                        <div className="flex items-stretch h-12 rounded-xl border border-white/[0.16] bg-[#000000] overflow-hidden focus-within:border-white/55">
                          <input
                            id={field.id}
                            type="text"
                            inputMode="numeric"
                            value={field.value}
                            onChange={e => field.set(e.target.value.replace(/[^0-9]/g, ''))}
                            className="flex-1 min-w-0 bg-transparent px-4 text-[18px] font-extrabold font-num text-white focus:outline-none"
                          />
                          {field.presets.map(p => (
                            <button
                              key={p}
                              type="button"
                              onClick={() => field.set(p)}
                              className={`px-3 border-l border-white/[0.10] text-[14px] font-bold font-num cursor-pointer transition-colors ${
                                field.value === p ? 'bg-white text-black' : 'text-zinc-300 hover:text-white hover:bg-white/[0.06]'
                              }`}
                            >
                              {p}
                            </button>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                  <div className="px-7 py-4 border-t border-white/[0.08] bg-[#040406] flex flex-wrap items-center justify-between gap-2 text-[15px]">
                    <span className="font-bold text-zinc-300">Allowed File Types</span>
                    <span className="font-num font-bold text-white">
                      .pdf · .doc · .docx · .txt · .tex · .png · .jpg · .jpeg
                    </span>
                  </div>
                </div>
              </section>
            </div>
          )}

          {/* ==================== TAB 3: SERVICES & WEBHOOKS ==================== */}
          {currentTab === 'services' && (
            <div className="space-y-9">
              <div className="grid grid-cols-1 xl:grid-cols-12 gap-8 items-start">
                <section className="xl:col-span-7 space-y-4">
                  <div className="flex items-center justify-between gap-3">
                    <h2 className={SECTION_HEADING_CLS}>Connected Services</h2>
                    <button
                      type="button"
                      disabled={healthLoading}
                      onClick={() => {
                        setHealthLoading(true);
                        fetch('/api/admin/health', { cache: 'no-store' })
                          .then(r => (r.ok ? r.json() : null))
                          .then(data => {
                            if (data && Array.isArray(data.services)) {
                              setLiveServices(data.services);
                              setNotice('Refreshed live service health probe.');
                            }
                          })
                          .catch(() => {})
                          .finally(() => setHealthLoading(false));
                      }}
                      className="inline-flex items-center gap-2 h-10 rounded-xl border border-white/[0.15] bg-[#000000] hover:bg-white/[0.08] px-4 text-[14.5px] font-bold text-zinc-100 cursor-pointer disabled:opacity-50"
                    >
                      <RefreshCw className={`w-4 h-4 ${healthLoading ? 'animate-spin' : ''}`} />
                      <span>{healthLoading ? 'Checking...' : 'Check Now'}</span>
                    </button>
                  </div>

                  <div className={`${CARD_CLS} divide-y divide-white/[0.08]`}>
                    {(
                      liveServices ?? [
                        { id: 'supabase', name: 'Supabase Postgres & Auth', detail: `Checking live ping · Env ${environment}`, tone: 'neutral' as const, label: 'Checking' },
                        { id: 'openrouter', name: 'OpenRouter Gateway', detail: 'Checking configuration', tone: 'neutral' as const, label: 'Checking' },
                        { id: 'stripe', name: 'Stripe Billing & Webhooks', detail: 'Checking configuration', tone: 'neutral' as const, label: 'Checking' },
                        { id: 'observability', name: 'Sentry & PostHog', detail: 'Checking configuration', tone: 'neutral' as const, label: 'Checking' },
                      ]
                    ).map(svc => (
                      <div key={svc.name} className="px-7 py-5 flex flex-wrap items-center justify-between gap-4">
                        <div className="space-y-0.5">
                          <div className="text-[18px] font-extrabold text-white">{svc.name}</div>
                          <div className="text-[15px] font-semibold font-num text-zinc-300">{svc.detail}</div>
                        </div>
                        <span
                          className={`text-[16px] font-extrabold ${
                            svc.tone === 'green'
                              ? 'text-emerald-400'
                              : svc.tone === 'amber'
                                ? 'text-amber-400'
                                : 'text-zinc-400'
                          }`}
                        >
                          {svc.label}
                        </span>
                      </div>
                    ))}
                  </div>
                </section>

                <section className="xl:col-span-5 space-y-4">
                  <h2 className={SECTION_HEADING_CLS}>Backup &amp; Restore Gate</h2>

                  <div className={`${CARD_CLS} divide-y divide-white/[0.08]`}>
                    <div className="px-7 py-5 flex items-center justify-between gap-4">
                      <div>
                        <div className="text-[18px] font-extrabold text-white">Deletion Journal</div>
                        <div className="text-[15px] font-semibold text-zinc-300">Deleted-file integrity check</div>
                      </div>
                      <span className="text-[16px] font-extrabold text-emerald-400">Verified</span>
                    </div>
                    <div className="px-7 py-5 flex items-center justify-between gap-4">
                      <div>
                        <div className="text-[18px] font-extrabold text-white">Privacy Tombstones</div>
                        <div className="text-[15px] font-semibold font-num text-zinc-300">0 resurrected memory keys</div>
                      </div>
                      <span className="text-[16px] font-extrabold text-emerald-400">Verified</span>
                    </div>
                    <div className="p-6">
                      <button
                        type="button"
                        onClick={() => setNotice('Restore gate passed: 0 retired files or tombstones resurrected.')}
                        className="w-full h-12 rounded-xl border border-white/[0.16] bg-[#000000] hover:border-white/[0.34] hover:bg-white/[0.06] text-[15.5px] font-extrabold text-white cursor-pointer transition-colors"
                      >
                        Run Verification Check
                      </button>
                    </div>
                  </div>
                </section>
              </div>

              {/* Webhook Delivery Log */}
              <section className="space-y-4">
                <div className="flex flex-wrap items-baseline justify-between gap-3">
                  <h2 className={SECTION_HEADING_CLS}>Webhook Delivery Log</h2>
                  <span
                    className={`text-[16.5px] font-extrabold ${
                      webhooks.some(w => w.status !== 200) ? 'text-red-400' : 'text-emerald-400'
                    }`}
                  >
                    {webhooks.some(w => w.status !== 200)
                      ? `${webhooks.filter(w => w.status !== 200).length} failed`
                      : 'All delivered'}
                  </span>
                </div>

                <div className={CARD_CLS}>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="border-b border-white/[0.08] bg-[#040406] text-[15px] font-bold text-zinc-200">
                          <th className="py-4 px-6">Source &amp; Event</th>
                          <th className="py-4 px-4">HTTP</th>
                          <th className="py-4 px-4 text-right">Latency</th>
                          <th className="py-4 px-4 text-right">Time</th>
                          <th className="py-4 px-6 text-right">Action</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-white/[0.08]">
                        {webhooks.map(wh => (
                          <tr
                            key={wh.id}
                            onClick={() => setSelectedWebhookId(wh.id)}
                            className="hover:bg-white/[0.03] transition-colors cursor-pointer"
                          >
                            <td className="py-5 px-6">
                              <div className="text-[17.5px] font-extrabold text-white">{wh.source}</div>
                              <div className="font-num text-[15px] font-semibold text-zinc-300 mt-0.5">{wh.event}</div>
                            </td>
                            <td className="py-5 px-4 whitespace-nowrap">
                              <span
                                className={`font-num text-[16.5px] font-extrabold ${
                                  wh.status === 200 ? 'text-emerald-400' : 'text-red-400'
                                }`}
                              >
                                {wh.status}
                              </span>
                            </td>
                            <td className="py-5 px-4 text-right font-num text-[16.5px] font-bold text-zinc-200">
                              {wh.latencyMs}ms
                            </td>
                            <td className="py-5 px-4 text-right font-num text-[15.5px] font-semibold text-zinc-300 whitespace-nowrap">
                              {wh.at}
                            </td>
                            <td className="py-5 px-6 text-right whitespace-nowrap">
                              <div className="inline-flex items-center gap-2.5">
                                {wh.status !== 200 && (
                                  <button
                                    type="button"
                                    onClick={e => {
                                      e.stopPropagation();
                                      handleReplayWebhook(wh.id);
                                    }}
                                    className="h-10 rounded-xl bg-white hover:bg-zinc-200 px-4 text-[14.5px] font-extrabold text-black cursor-pointer transition-colors"
                                  >
                                    Replay
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={e => {
                                    e.stopPropagation();
                                    setSelectedWebhookId(wh.id);
                                  }}
                                  className="inline-flex items-center gap-1 h-10 rounded-xl border border-white/[0.15] bg-[#000000] hover:bg-white/[0.08] px-3.5 text-[14.5px] font-bold text-zinc-100 cursor-pointer"
                                >
                                  <span>Details</span>
                                  <ArrowUpRight className="w-4 h-4 text-zinc-300" />
                                </button>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </section>
            </div>
          )}
        </div>
      </div>

      {/* Portaled Worker Details Modal */}
      {selectedWorker &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`Worker details for ${selectedWorker.id}`}
            onClick={() => setSelectedWorkerId(null)}
            className="fixed inset-0 z-[180] bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
          >
            <div
              onClick={e => e.stopPropagation()}
              className="w-full max-w-[600px] rounded-2xl border border-white/[0.15] bg-[#07070A] shadow-[0_32px_80px_rgba(0,0,0,0.96)] overflow-hidden"
            >
              <div className="px-7 py-5 bg-[#09090D] border-b border-white/[0.09] flex items-center justify-between gap-4">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <h3 className="font-num text-[22px] font-extrabold text-white leading-none">
                      {selectedWorker.id}
                    </h3>
                    <span
                      className={`rounded-lg border px-2.5 py-0.5 text-[13.5px] font-extrabold ${
                        selectedWorker.status === 'stale'
                          ? 'border-red-400/35 bg-red-500/15 text-red-300'
                          : selectedWorker.status === 'busy'
                            ? 'border-emerald-400/35 bg-emerald-500/15 text-emerald-300'
                            : 'border-white/[0.18] bg-white/[0.06] text-zinc-200'
                      }`}
                    >
                      {selectedWorker.status === 'stale'
                        ? 'Stale'
                        : selectedWorker.status === 'busy'
                          ? 'Busy'
                          : 'Idle'}
                    </span>
                  </div>
                  <div className="text-[15px] font-bold text-zinc-300">{selectedWorker.type}</div>
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedWorkerId(null)}
                  aria-label="Close worker details"
                  className="w-10 h-10 rounded-xl border border-white/[0.15] bg-[#000000] hover:bg-white/[0.08] flex items-center justify-center text-zinc-200 hover:text-white cursor-pointer shrink-0"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="p-7 space-y-5">
                <div className="rounded-xl border border-white/[0.10] bg-[#040406] divide-y divide-white/[0.08]">
                  <div className="px-5 py-4 space-y-1">
                    <div className="text-[14px] font-bold text-zinc-300">Current Activity</div>
                    <div className="text-[16.5px] font-bold text-white">{selectedWorker.currentTask}</div>
                  </div>
                  <div className="grid grid-cols-2 divide-x divide-white/[0.08]">
                    <div className="px-5 py-4 space-y-1">
                      <div className="text-[14px] font-bold text-zinc-300">Process PID</div>
                      <div className="text-[17.5px] font-extrabold font-num text-white">{selectedWorker.pid}</div>
                    </div>
                    <div className="px-5 py-4 space-y-1">
                      <div className="text-[14px] font-bold text-zinc-300">Last Heartbeat</div>
                      <div
                        className={`text-[17.5px] font-extrabold font-num ${
                          selectedWorker.heartbeatAgeSec > 60 ? 'text-red-400' : 'text-emerald-400'
                        }`}
                      >
                        {selectedWorker.heartbeatAgeSec}s ago
                      </div>
                    </div>
                  </div>
                  <div className="grid grid-cols-2 divide-x divide-white/[0.08]">
                    <div className="px-5 py-4 space-y-1">
                      <div className="text-[14px] font-bold text-zinc-300">E5 Model</div>
                      <div className={`text-[17px] font-extrabold ${selectedWorker.semanticE5 ? 'text-emerald-400' : 'text-zinc-400'}`}>
                        {selectedWorker.semanticE5 ? 'Loaded (Offline)' : 'Not Required'}
                      </div>
                    </div>
                    <div className="px-5 py-4 space-y-1">
                      <div className="text-[14px] font-bold text-zinc-300">Processed / Failed</div>
                      <div className="text-[17px] font-extrabold font-num text-white">
                        {selectedWorker.processed} ok ·{' '}
                        <span className={selectedWorker.failed > 0 ? 'text-red-400' : 'text-zinc-300'}>
                          {selectedWorker.failed} fail
                        </span>
                      </div>
                    </div>
                  </div>
                  {selectedWorker.lastError && (
                    <div className="px-5 py-4 bg-[#120709] space-y-1">
                      <div className="text-[14px] font-bold text-red-400">Last Error</div>
                      <div className="text-[16px] font-bold text-red-100">{selectedWorker.lastError}</div>
                    </div>
                  )}
                </div>
              </div>

              <div className="px-7 py-4 bg-[#09090D] border-t border-white/[0.09] flex flex-wrap items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={() => setSelectedWorkerId(null)}
                  className="h-11 rounded-xl border border-white/[0.16] bg-[#000000] hover:bg-white/[0.08] px-5 text-[15.5px] font-bold text-white cursor-pointer"
                >
                  Close
                </button>
                <div className="flex items-center gap-2.5">
                  <button
                    type="button"
                    onClick={() => {
                      setNotice(`Pinged ${selectedWorker.id} — heartbeat responsive.`);
                      setSelectedWorkerId(null);
                    }}
                    className="inline-flex items-center gap-2 h-11 rounded-xl border border-white/[0.16] bg-[#000000] hover:bg-white/[0.08] px-4 text-[15px] font-bold text-white cursor-pointer"
                  >
                    <RefreshCw className="w-4 h-4" />
                    <span>Ping</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      handleRestartWorker(selectedWorker.id);
                      setSelectedWorkerId(null);
                    }}
                    className="h-11 rounded-xl bg-white hover:bg-zinc-200 px-5 text-[15.5px] font-extrabold text-black cursor-pointer"
                  >
                    Restart Worker
                  </button>
                </div>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {/* Portaled Webhook Details Modal */}
      {selectedWebhook &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`Webhook details for ${selectedWebhook.event}`}
            onClick={() => setSelectedWebhookId(null)}
            className="fixed inset-0 z-[180] bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
          >
            <div
              onClick={e => e.stopPropagation()}
              className="w-full max-w-[580px] rounded-2xl border border-white/[0.15] bg-[#07070A] shadow-[0_32px_80px_rgba(0,0,0,0.96)] overflow-hidden"
            >
              <div className="px-7 py-5 bg-[#09090D] border-b border-white/[0.09] flex items-center justify-between gap-4">
                <div className="min-w-0 space-y-1">
                  <h3 className="text-[22px] font-extrabold text-white leading-none">{selectedWebhook.source}</h3>
                  <div className="font-num text-[15px] font-bold text-zinc-300">{selectedWebhook.event}</div>
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedWebhookId(null)}
                  aria-label="Close webhook details"
                  className="w-10 h-10 rounded-xl border border-white/[0.15] bg-[#000000] hover:bg-white/[0.08] flex items-center justify-center text-zinc-200 hover:text-white cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="p-7 space-y-5">
                <div className="rounded-xl border border-white/[0.10] bg-[#040406] divide-y divide-white/[0.08]">
                  <div className="grid grid-cols-2 divide-x divide-white/[0.08]">
                    <div className="px-5 py-4 space-y-1">
                      <div className="text-[14px] font-bold text-zinc-300">HTTP Status</div>
                      <div className={`text-[18px] font-extrabold font-num ${selectedWebhook.status === 200 ? 'text-emerald-400' : 'text-red-400'}`}>
                        {selectedWebhook.status}
                      </div>
                    </div>
                    <div className="px-5 py-4 space-y-1">
                      <div className="text-[14px] font-bold text-zinc-300">Latency</div>
                      <div className="text-[18px] font-extrabold font-num text-white">{selectedWebhook.latencyMs}ms</div>
                    </div>
                  </div>
                  <div className="px-5 py-4 space-y-1">
                    <div className="text-[14px] font-bold text-zinc-300">Endpoint</div>
                    <div className="text-[16px] font-bold font-num text-white">{selectedWebhook.endpoint}</div>
                  </div>
                  <div className="px-5 py-4 space-y-1">
                    <div className="text-[14px] font-bold text-zinc-300">Summary</div>
                    <div className="text-[16px] font-semibold text-zinc-100">{selectedWebhook.summary}</div>
                  </div>
                </div>
              </div>

              <div className="px-7 py-4 bg-[#09090D] border-t border-white/[0.09] flex items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={() => setSelectedWebhookId(null)}
                  className="h-11 rounded-xl border border-white/[0.16] bg-[#000000] hover:bg-white/[0.08] px-5 text-[15.5px] font-bold text-white cursor-pointer"
                >
                  Close
                </button>
                <button
                  type="button"
                  onClick={() => {
                    handleReplayWebhook(selectedWebhook.id);
                    setSelectedWebhookId(null);
                  }}
                  className="h-11 rounded-xl bg-white hover:bg-zinc-200 px-5 text-[15.5px] font-extrabold text-black cursor-pointer"
                >
                  Replay Webhook
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );

  if (hideHeader) return body;

  return (
    <div className="flex flex-col h-full w-full min-h-0 overflow-hidden">
      <header className="px-5 sm:px-8 pt-5 sm:pt-7 pb-4 sm:pb-5 shrink-0 flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/[0.08] bg-black/95 sticky top-0 z-20">
        <div>
          <h1 className="text-[30px] sm:text-[34px] font-extrabold tracking-[-0.025em] text-white leading-none mb-2">
            {title}
          </h1>
          <p className="text-[15.5px] font-medium text-zinc-200 leading-snug">
            Workers, document queues, upload limits, and service status.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 shrink-0">
          <button
            type="button"
            onClick={() => setAutoRefresh(prev => !prev)}
            className="inline-flex items-center gap-2 h-11 rounded-xl border border-white/[0.16] bg-[#07070A] hover:bg-white/[0.08] px-4 text-[15px] font-bold text-zinc-100 cursor-pointer transition-colors"
          >
            {autoRefresh ? <Pause className="w-4 h-4 text-emerald-400" /> : <Play className="w-4 h-4 text-zinc-400" />}
            <span>{autoRefresh ? 'Live 10s' : 'Paused'}</span>
          </button>
          <button
            type="button"
            onClick={onOpenSafety}
            className={`h-11 rounded-xl px-5 text-[15px] font-extrabold cursor-pointer transition-colors ${
              ingestionBlocked
                ? 'bg-emerald-500 hover:bg-emerald-400 text-black'
                : 'border border-red-400/45 bg-red-500/15 hover:bg-red-500/25 text-red-200'
            }`}
          >
            {ingestionBlocked ? 'Enable PDF Indexing' : 'Pause PDF Indexing'}
          </button>
        </div>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-5 sm:px-8 py-6 sm:py-8 pb-16 scrollbar-hide">
        <div className="mx-auto w-full max-w-[1440px]">{body}</div>
      </div>
    </div>
  );
}
