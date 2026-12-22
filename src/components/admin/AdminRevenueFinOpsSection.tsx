'use client';

import { useState } from 'react';
import { CreditCard, Percent, ShieldAlert, TrendingUp } from 'lucide-react';
import { AdminMetricStrip, type AdminLayoutVariant } from './AdminMetricStrip';
import { AdminCollapsibleBlock } from './AdminCollapsibleBlock';
import { AiStudioAnalyticsClient, type StudioAnalyticsSummary } from './AiStudioAnalyticsClient';
import { AiStudioOperationsClient } from './AiStudioOperationsClient';
import { AdminGrowthSection } from './AdminGrowthSection';
import type {
  StudioBudgetItem,
  StudioEndpointItem,
  StudioUncertainAttemptItem,
} from './aiStudioTypes';

export type RevenueFinOpsTab = 'subscriptions' | 'finops' | 'growth';

interface PlanMatrixRow {
  readonly id: string;
  readonly metric: string;
  readonly free: string;
  readonly starter: string;
  readonly pro: string;
  readonly org: string;
}

const PLAN_ENTITLEMENTS: readonly PlanMatrixRow[] = [
  { id: 'price', metric: 'Monthly / Yearly Price', free: '$0', starter: '$9 / $7', pro: '$16 / $12', org: 'Custom' },
  { id: 'ai_plan', metric: 'Default AI Profile', free: 'Lean (Local)', starter: 'Affordable AI', pro: 'Premium AI', org: 'Custom' },
  { id: 'ai_allowance', metric: 'Monthly AI Allowance', free: '$0.00', starter: '$1.50', pro: '$4.50', org: 'Custom Pool' },
  { id: 'pdfs', metric: 'Max PDFs / File Size', free: '10 · 15 MB', starter: '60 · 30 MB', pro: 'Unlimited · 50 MB', org: 'Unlimited' },
  { id: 'queue', metric: 'Priority Compute Queue', free: 'Standard', starter: 'Standard', pro: 'Priority', org: 'Dedicated' },
  { id: 'actions', metric: 'AI Calendar & Drive Sync', free: 'Off', starter: 'Off', pro: 'On', org: 'On + SSO' },
];

const POWER_USERS: readonly {
  readonly name: string;
  readonly tier: string;
  readonly revenue: string;
  readonly aiCost: string;
  readonly marginPct: number;
}[] = [
  { name: 'Lina Ben Ali', tier: 'Pro ($16)', revenue: '$16.00', aiCost: '$3.80', marginPct: 76 },
  { name: 'Youssef Mansour', tier: 'Starter ($9)', revenue: '$9.00', aiCost: '$5.10', marginPct: 43 },
  { name: 'Sarra Haddad', tier: 'Pro ($16)', revenue: '$16.00', aiCost: '$2.15', marginPct: 87 },
];

interface AdminRevenueFinOpsSectionProps {
  readonly variant: AdminLayoutVariant;
  readonly activeTab?: RevenueFinOpsTab;
  readonly onChangeTab?: (tab: RevenueFinOpsTab) => void;
  readonly showGrowthTab?: boolean;
  readonly hideHeader?: boolean;
  readonly actorRole: string;
  readonly fetchedAtUtc: string;
  readonly endpoints: readonly StudioEndpointItem[];
  readonly budget: StudioBudgetItem;
  readonly uncertainAttempts: readonly StudioUncertainAttemptItem[];
  readonly analyticsSummary: StudioAnalyticsSummary | null;
  readonly externalBlocked: boolean;
  readonly timeframe: '7d' | '30d' | '90d';
  readonly onChangeTimeframe: (t: '7d' | '30d' | '90d') => void;
}

export function AdminRevenueFinOpsSection({
  variant,
  activeTab = 'subscriptions',
  onChangeTab,
  showGrowthTab = true,
  hideHeader = false,
  actorRole,
  fetchedAtUtc,
  endpoints,
  budget,
  uncertainAttempts,
  analyticsSummary,
  externalBlocked,
  timeframe,
  onChangeTimeframe,
}: AdminRevenueFinOpsSectionProps) {
  const [internalTab, setInternalTab] = useState<RevenueFinOpsTab>(activeTab);
  const currentTab = onChangeTab ? activeTab : internalTab;
  const setTab = (t: RevenueFinOpsTab) => {
    if (onChangeTab) onChangeTab(t);
    else setInternalTab(t);
  };

  const [softCapPct, setSoftCapPct] = useState('80');
  const [graceDays, setGraceDays] = useState('5');
  const [topUpEnabled, setTopUpEnabled] = useState(true);
  const [hardCapFallback, setHardCapFallback] = useState(true);
  const [couponCode, setCouponCode] = useState('');
  const [coupons, setCoupons] = useState<readonly { code: string; discount: string; uses: string; active: boolean }[]>([
    { code: 'EXAM2026', discount: '25% off', uses: '14 / 100', active: true },
    { code: 'CAMPUS-TUNIS', discount: '30 days Pro', uses: '8 / 50', active: true },
  ]);
  const [notice, setNotice] = useState<string | null>(null);

  const blockCls = 'rounded-2xl border border-white/[0.13] bg-[#050507] overflow-hidden';
  const blockHeadCls =
    'px-6 py-4 bg-[#0a0a0d] border-b border-white/[0.11] flex flex-wrap items-center justify-between gap-3';

  const tabs: readonly { id: RevenueFinOpsTab; label: string }[] = showGrowthTab
    ? [
        { id: 'subscriptions', label: 'Subscriptions & Plans' },
        {
          id: 'finops',
          label: uncertainAttempts.length > 0 ? `AI Spend & Caps (${uncertainAttempts.length})` : 'AI Spend & Caps',
        },
        { id: 'growth', label: 'Growth & Retention' },
      ]
    : [
        { id: 'subscriptions', label: 'Subscriptions & Plans' },
        {
          id: 'finops',
          label: uncertainAttempts.length > 0 ? `AI Spend & Caps (${uncertainAttempts.length})` : 'AI Spend & Caps',
        },
      ];

  return (
    <div className="space-y-6">
      {!hideHeader && (
        <div>
          <h1 className="text-[36px] sm:text-[40px] font-extrabold tracking-[-0.03em] text-white leading-tight">
            Revenue &amp; FinOps
          </h1>
          <p className="text-[16px] font-medium text-zinc-300 mt-1.5">
            Track plans, AI unit economics, spend caps, and student retention.
          </p>
        </div>
      )}

      <div
        role="tablist"
        aria-label="Revenue and FinOps tabs"
        className={
          variant === 'editorial'
            ? 'flex items-center gap-7 border-b border-white/[0.13] overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden'
            : 'inline-flex items-center rounded-full border border-white/[0.14] bg-[#050507] p-1.5 gap-1 overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden max-w-full'
        }
      >
        {tabs.map(tab => {
          const active = currentTab === tab.id;
          if (variant === 'editorial') {
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setTab(tab.id)}
                className={`relative pb-3.5 text-[16px] whitespace-nowrap cursor-pointer ${
                  active ? 'text-white font-bold' : 'text-zinc-400 hover:text-white font-semibold'
                }`}
              >
                {tab.label}
                {active && <span className="absolute left-0 right-0 bottom-0 h-[2px] bg-white" />}
              </button>
            );
          }
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setTab(tab.id)}
              className={`rounded-full px-5 py-2 text-[15px] font-bold whitespace-nowrap cursor-pointer ${
                active ? 'bg-white text-black' : 'text-zinc-300 hover:text-white'
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {notice && (
        <div
          role="status"
          className="rounded-xl border border-emerald-500/35 bg-emerald-500/12 px-5 py-3.5 text-[15.5px] font-semibold text-emerald-200 flex items-center justify-between gap-4"
        >
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice(null)} className="text-sm font-bold text-emerald-300 cursor-pointer">
            Dismiss
          </button>
        </div>
      )}

      {/* ==================== TAB 1: SUBSCRIPTIONS, PLAN MATRIX & TOP-UPS ==================== */}
      {currentTab === 'subscriptions' && (
        <div className="space-y-6">
          <AdminMetricStrip
            variant={variant}
            items={[
              { label: 'Monthly Recurring (MRR)', value: '$0', note: 'Connect Stripe to activate', tone: 'neutral' },
              { label: 'Active Paid Plans', value: '0', note: 'Starter · Pro · Org', tone: 'neutral' },
              { label: 'Active Free Trials', value: '0', note: '3-day trial enabled', tone: 'green' },
              { label: 'Past-Due / Failed', value: '0', note: `${graceDays}d dunning grace`, tone: 'green' },
            ]}
          />

          {/* Full-Width 4-Tier Plan Entitlements Matrix (Never cramped in Split!) */}
          <section className={blockCls}>
            <div className={blockHeadCls}>
              <div className="flex items-center gap-3">
                <CreditCard className="w-5 h-5 text-white shrink-0" />
                <div>
                  <h2 className="text-[21px] font-bold text-white">Plan Entitlements Matrix</h2>
                  <p className="text-[14.5px] font-medium text-zinc-300">
                    Exact tier limits aligned with GetStudy Pricing (Starter $9 · Pro $16 · Organisations).
                  </p>
                </div>
              </div>
              <span className="rounded-full border border-white/[0.15] bg-[#000000] px-3.5 py-1 text-[13.5px] font-bold text-zinc-300">
                Stripe Not Connected
              </span>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-white/[0.10] bg-[#0a0a0d] text-[13.5px] font-bold uppercase tracking-[0.06em] text-zinc-300">
                    <th className="py-3.5 px-5">Capability / Limit</th>
                    <th className="py-3.5 px-4">Free</th>
                    <th className="py-3.5 px-4">Starter ($9)</th>
                    <th className="py-3.5 px-4 text-white">Pro ($16)</th>
                    <th className="py-3.5 px-5">Organisations</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.08] text-[15.5px]">
                  {PLAN_ENTITLEMENTS.map(row => (
                    <tr key={row.id} className="hover:bg-white/[0.03]">
                      <td className="py-4 px-5 font-bold text-white">{row.metric}</td>
                      <td className="py-4 px-4 text-zinc-300">{row.free}</td>
                      <td className="py-4 px-4 font-semibold text-zinc-100">{row.starter}</td>
                      <td className="py-4 px-4 font-bold text-emerald-300">{row.pro}</td>
                      <td className="py-4 px-5 font-semibold text-zinc-100">{row.org}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* 2-Column Collapsible Dropdowns: Top-Up Packs & Cap Policy + Coupons & Referrals */}
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
            <AdminCollapsibleBlock
              className="xl:col-span-6"
              title="Credit Top-Ups & Cap Behavior"
              subtitle={`Soft cap ${softCapPct}% · ${graceDays}d grace · Top-ups ${topUpEnabled ? 'On' : 'Off'}`}
              defaultOpen={false}
              headerAction={
                <button
                  type="button"
                  onClick={() => setNotice('Saved billing cap & dunning policy (preview).')}
                  className="rounded-full bg-white hover:bg-zinc-200 px-4 py-1.5 text-[14px] font-bold text-black cursor-pointer"
                >
                  Save Rules
                </button>
              }
            >
              <div className="divide-y divide-white/[0.08]">
                <div className="p-6 grid grid-cols-2 gap-4">
                  <label className="text-[15px] font-bold text-zinc-100">
                    Soft Cap Warning (%)
                    <input
                      type="text"
                      inputMode="numeric"
                      value={softCapPct}
                      onChange={e => setSoftCapPct(e.target.value)}
                      className="mt-2 w-full h-11 rounded-xl border border-white/[0.16] bg-[#000000] px-4 font-mono text-[16px] text-white"
                    />
                  </label>
                  <label className="text-[15px] font-bold text-zinc-100">
                    Failed Payment Grace (Days)
                    <input
                      type="text"
                      inputMode="numeric"
                      value={graceDays}
                      onChange={e => setGraceDays(e.target.value)}
                      className="mt-2 w-full h-11 rounded-xl border border-white/[0.16] bg-[#000000] px-4 font-mono text-[16px] text-white"
                    />
                  </label>
                </div>

                <div className="px-6 py-4 flex items-center justify-between gap-3">
                  <div>
                    <div className="text-[15.5px] font-bold text-white">Exam-Week AI Credit Top-Ups ($5 pack)</div>
                    <div className="text-[14px] text-zinc-300">Allow Pro students to buy extra AI allowance</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setTopUpEnabled(p => !p)}
                    className={`rounded-full px-4 py-1.5 text-[14px] font-bold cursor-pointer ${
                      topUpEnabled ? 'bg-emerald-500 text-black' : 'border border-rose-500/40 bg-rose-500/15 text-rose-300'
                    }`}
                  >
                    {topUpEnabled ? 'On' : 'Off'}
                  </button>
                </div>

                <div className="px-6 py-4 flex items-center justify-between gap-3">
                  <div>
                    <div className="text-[15.5px] font-bold text-white">Graceful Fallback at 100% Cap</div>
                    <div className="text-[14px] text-zinc-300">Auto-downgrade to free Local search instead of locking chat</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setHardCapFallback(p => !p)}
                    className={`rounded-full px-4 py-1.5 text-[14px] font-bold cursor-pointer ${
                      hardCapFallback ? 'bg-emerald-500 text-black' : 'border border-rose-500/40 bg-rose-500/15 text-rose-300'
                    }`}
                  >
                    {hardCapFallback ? 'On' : 'Off'}
                  </button>
                </div>
              </div>
            </AdminCollapsibleBlock>

            <AdminCollapsibleBlock
              className="xl:col-span-6"
              title="Coupons & Campus Referrals"
              subtitle="Student promo codes and campus referral tracking."
              icon={<Percent className="w-5 h-5 text-white shrink-0" />}
              defaultOpen={false}
              summaryBadge={
                <span className="rounded-full border border-emerald-500/40 bg-emerald-500/15 px-3 py-1 text-[13.5px] font-bold text-emerald-300">
                  {coupons.length} active
                </span>
              }
            >
              <div className="p-6 space-y-4">
                <div className="flex gap-3">
                  <input
                    type="text"
                    value={couponCode}
                    onChange={e => setCouponCode(e.target.value.toUpperCase())}
                    placeholder="New promo code (e.g. BAC2026)..."
                    className="flex-1 h-11 rounded-xl border border-white/[0.16] bg-[#000000] px-4 font-mono text-[15.5px] text-white placeholder:text-zinc-500"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      if (!couponCode.trim()) return;
                      setCoupons(prev => [
                        { code: couponCode.trim(), discount: '20% off', uses: '0 / 100', active: true },
                        ...prev,
                      ]);
                      setCouponCode('');
                      setNotice(`Created promo code ${couponCode.trim()} (preview).`);
                    }}
                    className="rounded-full bg-white hover:bg-zinc-200 px-5 py-2 text-[14.5px] font-bold text-black cursor-pointer shrink-0"
                  >
                    Add Code
                  </button>
                </div>

                <div className="divide-y divide-white/[0.08] border-t border-white/[0.10]">
                  {coupons.map(c => (
                    <div key={c.code} className="py-3.5 flex items-center justify-between gap-4">
                      <div>
                        <div className="font-mono text-[16px] font-bold text-white">{c.code}</div>
                        <div className="text-[14px] text-zinc-300">
                          {c.discount} · {c.uses} redeemed
                        </div>
                      </div>
                      <span className="rounded-full border border-emerald-500/40 bg-emerald-500/15 px-3 py-1 text-[13.5px] font-bold text-emerald-300">
                        Active
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </AdminCollapsibleBlock>
          </div>
        </div>
      )}

      {/* ==================== TAB 2: AI FINOPS, GROSS MARGIN & LIVE BUDGET CAPS ==================== */}
      {currentTab === 'finops' && (
        <div className="space-y-8">
          {/* Live Spend & Speed (Real Supabase API) */}
          <AiStudioAnalyticsClient
            view="summary"
            variant={variant}
            actorRole={actorRole}
            initialSummary={analyticsSummary}
            fetchedAtUtc={fetchedAtUtc}
          />

          {/* Power-User Negative-Margin Radar (Collapsible Dropdown) */}
          <AdminCollapsibleBlock
            title="Power-User Margin Radar"
            subtitle="Flags heavy accounts whose monthly AI spend exceeds 50% of subscription revenue."
            icon={<ShieldAlert className="w-5 h-5 text-white shrink-0" />}
            defaultOpen={false}
            summaryBadge={
              <span className="rounded-full border border-rose-500/40 bg-rose-500/15 px-3.5 py-1 text-[13.5px] font-bold text-rose-300">
                {POWER_USERS.filter(u => u.marginPct < 50).length} low margin
              </span>
            }
          >
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-white/[0.10] bg-[#0a0a0d] text-[13.5px] font-bold uppercase tracking-[0.06em] text-zinc-300">
                    <th className="py-3.5 px-5">Student</th>
                    <th className="py-3.5 px-4">Plan</th>
                    <th className="py-3.5 px-4 text-right">Monthly AI Cost</th>
                    <th className="py-3.5 px-5 text-right">Gross Margin</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.08] text-[15.5px] tabular-nums">
                  {POWER_USERS.map(u => (
                    <tr key={u.name} className="hover:bg-white/[0.03]">
                      <td className="py-4 px-5 font-bold text-white">{u.name}</td>
                      <td className="py-4 px-4 text-zinc-300">{u.tier}</td>
                      <td className="py-4 px-4 text-right font-mono font-bold text-white">{u.aiCost}</td>
                      <td className="py-4 px-5 text-right">
                        <span
                          className={`inline-flex rounded-full border px-3.5 py-1 text-[14px] font-bold ${
                            u.marginPct < 50
                              ? 'border-rose-500/40 bg-rose-500/15 text-rose-300'
                              : 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                          }`}
                        >
                          {u.marginPct}%
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </AdminCollapsibleBlock>

          {/* Live Monthly Budget Caps & Settlements (Real Supabase API) */}
          <AiStudioOperationsClient
            view="budgets"
            variant={variant}
            actorRole={actorRole}
            fetchedAtUtc={fetchedAtUtc}
            endpoints={endpoints}
            budget={budget}
            uncertainAttempts={uncertainAttempts}
            externalBlocked={externalBlocked}
          />

          {/* Zero-Spend Cost & Speed Estimator */}
          <AiStudioAnalyticsClient
            view="simulator"
            variant={variant}
            actorRole={actorRole}
            initialSummary={analyticsSummary}
            fetchedAtUtc={fetchedAtUtc}
            externalBlocked={externalBlocked}
          />
        </div>
      )}

      {/* ==================== TAB 3: GROWTH, FUNNELS & AT-RISK RETENTION ==================== */}
      {currentTab === 'growth' && (
        <div className="space-y-6">
          <AdminGrowthSection
            variant={variant}
            timeframe={timeframe}
            onChangeTimeframe={onChangeTimeframe}
          />

          {/* At-Risk Paid Subscribers & Onboarding Funnel */}
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
            <section className={`xl:col-span-6 ${blockCls}`}>
              <div className={blockHeadCls}>
                <div className="flex items-center gap-3">
                  <TrendingUp className="w-5 h-5 text-white shrink-0" />
                  <h2 className="text-[21px] font-bold text-white">Onboarding-to-Paid Funnel</h2>
                </div>
              </div>
              <div className="p-6 space-y-4">
                {[
                  { label: 'Signed Up', pct: 100 },
                  { label: 'Completed Onboarding', pct: 84 },
                  { label: 'Uploaded 1st Course PDF', pct: 68 },
                  { label: 'Asked 1st AI Question', pct: 59 },
                  { label: 'Converted to Paid Plan', pct: 18 },
                ].map(step => (
                  <div key={step.label} className="space-y-1.5">
                    <div className="flex justify-between text-[15.5px]">
                      <span className="font-bold text-white">{step.label}</span>
                      <span className="font-extrabold text-zinc-200 tabular-nums">{step.pct}%</span>
                    </div>
                    <div className="h-2.5 w-full rounded-full bg-white/[0.10] overflow-hidden">
                      <div className="h-full rounded-full bg-white" style={{ width: `${step.pct}%` }} />
                    </div>
                  </div>
                ))}
              </div>
            </section>

            <section className={`xl:col-span-6 ${blockCls}`}>
              <div className={blockHeadCls}>
                <h2 className="text-[21px] font-bold text-white">At-Risk Paid Subscribers (14d Inactive)</h2>
                <span className="rounded-full border border-rose-500/40 bg-rose-500/15 px-3 py-1 text-[13.5px] font-bold text-rose-300">
                  2 At Risk
                </span>
              </div>
              <div className="divide-y divide-white/[0.08]">
                {[
                  { name: 'Amine Khelifi', plan: 'Pro Annual', idle: '18 days inactive' },
                  { name: 'Nour Ben Salem', plan: 'Starter Monthly', idle: '15 days inactive' },
                ].map(u => (
                  <div key={u.name} className="px-6 py-4 flex items-center justify-between gap-4">
                    <div>
                      <div className="text-[16px] font-bold text-white">{u.name}</div>
                      <div className="text-[14.5px] font-medium text-zinc-300">
                        {u.plan} · <span className="text-rose-400 font-bold">{u.idle}</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setNotice(`Queued gentle exam-prep check-in for ${u.name}.`)}
                      className="rounded-full border border-white/[0.18] hover:bg-white/[0.08] px-4 py-2 text-[14px] font-bold text-white cursor-pointer"
                    >
                      Re-engage
                    </button>
                  </div>
                ))}
              </div>
            </section>
          </div>
        </div>
      )}
    </div>
  );
}
