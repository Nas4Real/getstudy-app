'use client';

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Copy, Trash2, X } from 'lucide-react';
import { AdminMetricStrip, type AdminMetricItem } from './AdminMetricStrip';
import { AiStudioAnalyticsClient, type StudioAnalyticsSummary } from './AiStudioAnalyticsClient';
import { AiStudioOperationsClient } from './AiStudioOperationsClient';
import type {
  StageMetricsSummaryPayload,
  StudioBudgetItem,
  StudioEndpointItem,
  StudioUncertainAttemptItem,
} from './aiStudioTypes';

export type BusinessRouteView = 'plans' | 'spend' | 'simulator';

interface AdminBusinessPagesClientProps {
  readonly view: BusinessRouteView;
  readonly actorRole: string;
  readonly fetchedAtUtc: string;
  readonly endpoints: readonly StudioEndpointItem[];
  readonly budget: StudioBudgetItem;
  readonly uncertainAttempts: readonly StudioUncertainAttemptItem[];
  readonly analyticsSummary: StudioAnalyticsSummary | null;
  readonly stageMetrics?: StageMetricsSummaryPayload | null;
  readonly externalBlocked: boolean;
}

interface TierConfig {
  readonly key: 'free' | 'starter' | 'pro' | 'org';
  readonly name: string;
  readonly price: string;
  readonly aiProfile: string;
  readonly allowance: string;
  readonly pdfLimit: string;
  readonly queue: string;
  readonly actions: string;
}

const INITIAL_TIERS: readonly TierConfig[] = [
  {
    key: 'free',
    name: 'Free',
    price: '$0',
    aiProfile: 'Lean (Local)',
    allowance: '$0.00',
    pdfLimit: '10 · 15 MB',
    queue: 'Standard',
    actions: 'Off',
  },
  {
    key: 'starter',
    name: 'Starter',
    price: '$9 / $7',
    aiProfile: 'Affordable AI',
    allowance: '$1.50',
    pdfLimit: '60 · 30 MB',
    queue: 'Standard',
    actions: 'Off',
  },
  {
    key: 'pro',
    name: 'Pro',
    price: '$16 / $12',
    aiProfile: 'Premium AI',
    allowance: '$4.50',
    pdfLimit: 'Unlimited · 50 MB',
    queue: 'Priority',
    actions: 'On',
  },
  {
    key: 'org',
    name: 'Organisations',
    price: 'Custom',
    aiProfile: 'Custom',
    allowance: 'Custom Pool',
    pdfLimit: 'Unlimited',
    queue: 'Dedicated',
    actions: 'On + SSO',
  },
];

const POWER_USERS = [
  { name: 'Amine Ben Salem', tier: 'Pro ($16)', aiCost: '$9.40', marginPct: 41 },
  { name: 'Lina Ben Ali', tier: 'Pro ($16)', aiCost: '$3.10', marginPct: 81 },
  { name: 'Youssef Mansour', tier: 'Starter ($9)', aiCost: '$1.15', marginPct: 87 },
] as const;

const CARD_CLS =
  'rounded-2xl border border-white/[0.11] bg-[#07070A] shadow-[0_18px_36px_-15px_rgba(0,0,0,0.9),inset_0_1px_0_0_rgba(255,255,255,0.06)] overflow-hidden';

const SECTION_HEADING_CLS =
  'text-[26px] font-extrabold tracking-[-0.025em] text-white leading-tight';

export function AdminBusinessPagesClient({
  view,
  actorRole,
  fetchedAtUtc,
  endpoints,
  budget,
  uncertainAttempts,
  analyticsSummary,
  stageMetrics = null,
  externalBlocked,
}: AdminBusinessPagesClientProps) {
  const [notice, setNotice] = useState<string | null>(null);
  const [tiers, setTiers] = useState<readonly TierConfig[]>(INITIAL_TIERS);
  const [editingTierKey, setEditingTierKey] = useState<TierConfig['key'] | null>(null);
  const [tierDraft, setTierDraft] = useState<TierConfig | null>(null);

  const [softCapPct, setSoftCapPct] = useState('80');
  const [graceDays, setGraceDays] = useState('3');
  const [topUpEnabled, setTopUpEnabled] = useState(true);
  const [hardCapFallback, setHardCapFallback] = useState(true);
  const [couponCode, setCouponCode] = useState('');
  const [couponDiscount, setCouponDiscount] = useState('20% off');
  const [copiedCoupon, setCopiedCoupon] = useState<string | null>(null);
  const [coupons, setCoupons] = useState<readonly { id: string; code: string; discount: string; uses: string; active: boolean }[]>([
    { id: 'cp-1', code: 'EXAMS2026', discount: '25% off Pro (3 mo)', uses: '14 / 100', active: true },
    { id: 'cp-2', code: 'CAMPUS-TUNIS', discount: '14-day Pro trial', uses: '32 / 250', active: true },
  ]);

  useEffect(() => {
    if (!editingTierKey) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        setEditingTierKey(null);
        setTierDraft(null);
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [editingTierKey]);

  function openTierModal(tier: TierConfig) {
    setEditingTierKey(tier.key);
    setTierDraft({ ...tier });
  }

  function handleSaveTier() {
    if (!tierDraft) return;
    setTiers(prev => prev.map(t => (t.key === tierDraft.key ? tierDraft : t)));
    setNotice(`Updated ${tierDraft.name} plan entitlements.`);
    setEditingTierKey(null);
    setTierDraft(null);
  }

  function handleCopyCoupon(code: string) {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      navigator.clipboard.writeText(code).catch(() => {});
    }
    setCopiedCoupon(code);
    window.setTimeout(() => setCopiedCoupon(null), 1600);
  }

  // ==================== VIEW 1: PLANS & BILLING (/admin/business) ====================
  if (view === 'plans') {
    const kpis: readonly AdminMetricItem[] = [
      { label: 'Monthly Recurring (MRR)', value: '$0', note: 'Connect Stripe to activate', tone: 'yellow' },
      { label: 'Active Paid Plans', value: '0', note: 'Starter · Pro · Org', tone: 'neutral' },
      { label: 'Active Free Trials', value: '0', note: '3-day trial enabled', tone: 'green' },
      { label: 'Past-Due / Dunning', value: '0', note: `${graceDays}-day grace window`, tone: 'green' },
    ];

    const rows: readonly { label: string; field: keyof TierConfig }[] = [
      { label: 'Monthly / Yearly Price', field: 'price' },
      { label: 'Default AI Profile', field: 'aiProfile' },
      { label: 'Monthly AI Allowance', field: 'allowance' },
      { label: 'Max PDFs / File Size', field: 'pdfLimit' },
      { label: 'Compute Queue Priority', field: 'queue' },
      { label: 'AI Actions & Drive Sync', field: 'actions' },
    ];

    return (
      <div className="flex flex-col h-full w-full min-h-0 overflow-hidden">
        <header className="px-5 sm:px-8 pt-5 sm:pt-7 pb-4 sm:pb-5 shrink-0 flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/[0.08] bg-black/95 sticky top-0 z-20">
          <div>
            <h1 className="text-[30px] sm:text-[34px] font-extrabold tracking-[-0.025em] text-white leading-none mb-2">
              Plans &amp; Billing
            </h1>
            <p className="text-[15.5px] font-medium text-zinc-200 leading-snug">
              Subscription tiers, promo codes, and billing grace rules.
            </p>
          </div>
        </header>

        <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-5 sm:px-8 py-6 sm:py-8 pb-16 scrollbar-hide">
          <div className="mx-auto w-full max-w-[1440px] space-y-9">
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

            <AdminMetricStrip items={kpis} title="Subscription Health" />

            {/* Plan Entitlements Matrix */}
            <section className="space-y-4">
              <div className="flex flex-wrap items-baseline justify-between gap-3">
                <h2 className={SECTION_HEADING_CLS}>Plan Entitlements</h2>
                <span className="text-[15.5px] font-semibold text-zinc-300">Click any tier header to edit</span>
              </div>

              <div className={CARD_CLS}>
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-white/[0.08] bg-[#040406]">
                        <th className="py-4 px-6 text-[15px] font-bold text-zinc-200">Capability / Limit</th>
                        {tiers.map(t => (
                          <th key={t.key} className="py-4 px-5 whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => openTierModal(t)}
                              className={`inline-flex items-center gap-2 text-[16.5px] font-extrabold hover:underline cursor-pointer ${
                                t.key === 'pro' ? 'text-emerald-400' : 'text-white'
                              }`}
                            >
                              <span>{t.name}</span>
                              <span className="text-[13.5px] font-bold text-zinc-400">Edit</span>
                            </button>
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/[0.08]">
                      {rows.map(r => (
                        <tr key={r.field} className="hover:bg-white/[0.02] transition-colors">
                          <td className="py-5 px-6 text-[16.5px] font-extrabold text-white">{r.label}</td>
                          {tiers.map(t => (
                            <td
                              key={t.key}
                              className={`py-5 px-5 text-[16.5px] font-num whitespace-nowrap ${
                                t.key === 'pro'
                                  ? 'font-extrabold text-emerald-400'
                                  : t.key === 'free'
                                    ? 'font-semibold text-zinc-300'
                                    : 'font-bold text-white'
                              }`}
                            >
                              {t[r.field]}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </section>

            {/* Coupons & Billing Rules Side-by-Side */}
            <div className="grid grid-cols-1 xl:grid-cols-12 gap-8 items-start">
              <section className="xl:col-span-6 space-y-4">
                <div className="flex items-baseline justify-between gap-3">
                  <h2 className={SECTION_HEADING_CLS}>Promo Coupons</h2>
                  <span className="text-[17px] font-bold font-num text-emerald-400">
                    {coupons.filter(c => c.active).length} active
                  </span>
                </div>

                <div className={CARD_CLS}>
                  <div className="p-5 bg-[#09090D] border-b border-white/[0.09] flex flex-wrap sm:flex-nowrap gap-3">
                    <input
                      type="text"
                      value={couponCode}
                      onChange={e => setCouponCode(e.target.value.toUpperCase())}
                      placeholder="CODE (e.g. BAC2026)"
                      aria-label="New promo code"
                      className="flex-1 min-w-[140px] h-12 rounded-xl border border-white/[0.16] bg-[#000000] px-4 font-num text-[16.5px] font-bold text-white placeholder:text-zinc-400 focus:border-white/55 focus:outline-none"
                    />
                    <input
                      type="text"
                      value={couponDiscount}
                      onChange={e => setCouponDiscount(e.target.value)}
                      placeholder="Discount..."
                      aria-label="Promo discount"
                      className="w-36 h-12 rounded-xl border border-white/[0.16] bg-[#000000] px-3.5 text-[15.5px] font-semibold text-white placeholder:text-zinc-400 focus:border-white/55 focus:outline-none"
                    />
                    <button
                      type="button"
                      disabled={!couponCode.trim()}
                      onClick={() => {
                        if (!couponCode.trim()) return;
                        setCoupons(prev => [
                          {
                            id: `cp-${Date.now()}`,
                            code: couponCode.trim(),
                            discount: couponDiscount.trim() || '20% off',
                            uses: '0 / 100',
                            active: true,
                          },
                          ...prev,
                        ]);
                        setNotice(`Created promo code ${couponCode.trim()}.`);
                        setCouponCode('');
                      }}
                      className="h-12 rounded-xl bg-white hover:bg-zinc-200 px-5 text-[15px] font-extrabold text-black disabled:opacity-40 cursor-pointer shrink-0 transition-colors"
                    >
                      + Add
                    </button>
                  </div>

                  <div className="divide-y divide-white/[0.08]">
                    {coupons.map(c => (
                      <div key={c.id} className="px-6 py-4 flex flex-wrap items-center justify-between gap-3">
                        <div className="space-y-0.5 min-w-0">
                          <div className="flex items-center gap-2.5">
                            <span className="font-num text-[18px] font-extrabold text-white">{c.code}</span>
                            <span className={`text-[14px] font-extrabold ${c.active ? 'text-emerald-400' : 'text-zinc-400'}`}>
                              {c.active ? 'Active' : 'Paused'}
                            </span>
                          </div>
                          <div className="text-[15px] font-semibold text-zinc-300 font-num">
                            {c.discount} · {c.uses} used
                          </div>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={() => handleCopyCoupon(c.code)}
                            className="inline-flex items-center gap-1.5 h-10 rounded-xl border border-white/[0.15] bg-[#000000] hover:bg-white/[0.08] px-3.5 text-[14px] font-bold text-zinc-100 cursor-pointer"
                          >
                            {copiedCoupon === c.code ? (
                              <>
                                <Check className="w-3.5 h-3.5 text-emerald-400" />
                                <span className="text-emerald-300">Copied</span>
                              </>
                            ) : (
                              <>
                                <Copy className="w-3.5 h-3.5" />
                                <span>Copy</span>
                              </>
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setCoupons(prev =>
                                prev.map(x => (x.id === c.id ? { ...x, active: !x.active } : x)),
                              )
                            }
                            className="h-10 rounded-xl border border-white/[0.15] bg-[#000000] hover:bg-white/[0.08] px-3.5 text-[14px] font-bold text-zinc-100 cursor-pointer"
                          >
                            {c.active ? 'Pause' : 'Resume'}
                          </button>
                          <button
                            type="button"
                            onClick={() => setCoupons(prev => prev.filter(x => x.id !== c.id))}
                            aria-label={`Delete coupon ${c.code}`}
                            className="w-10 h-10 rounded-xl border border-white/[0.14] bg-[#000000] hover:border-red-400/45 hover:bg-red-500/15 hover:text-red-300 flex items-center justify-center text-zinc-400 cursor-pointer"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </section>

              <section className="xl:col-span-6 space-y-4">
                <div className="flex items-center justify-between gap-3">
                  <h2 className={SECTION_HEADING_CLS}>Billing &amp; Grace Rules</h2>
                  <button
                    type="button"
                    onClick={() => setNotice('Saved billing grace and cap rules.')}
                    className="h-10 rounded-xl bg-white hover:bg-zinc-200 px-5 text-[15px] font-extrabold text-black cursor-pointer transition-colors"
                  >
                    Save Rules
                  </button>
                </div>

                <div className={`${CARD_CLS} divide-y divide-white/[0.08]`}>
                  <div className="p-6 grid grid-cols-1 sm:grid-cols-2 gap-5">
                    <div className="space-y-2">
                      <label htmlFor="biz-soft-cap" className="block text-[16px] font-extrabold text-white">
                        Soft Cap Alert (%)
                      </label>
                      <div className="flex items-stretch h-12 rounded-xl border border-white/[0.16] bg-[#000000] overflow-hidden focus-within:border-white/55">
                        <input
                          id="biz-soft-cap"
                          type="text"
                          inputMode="numeric"
                          value={softCapPct}
                          onChange={e => setSoftCapPct(e.target.value.replace(/[^0-9]/g, ''))}
                          className="flex-1 min-w-0 bg-transparent px-4 font-num text-[18px] font-extrabold text-white focus:outline-none"
                        />
                        {['70', '80', '90'].map(p => (
                          <button
                            key={p}
                            type="button"
                            onClick={() => setSoftCapPct(p)}
                            className={`px-3 border-l border-white/[0.10] text-[14px] font-bold font-num cursor-pointer ${
                              softCapPct === p ? 'bg-white text-black' : 'text-zinc-300 hover:text-white'
                            }`}
                          >
                            {p}%
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="space-y-2">
                      <label htmlFor="biz-grace-days" className="block text-[16px] font-extrabold text-white">
                        Failed Card Grace (Days)
                      </label>
                      <div className="flex items-stretch h-12 rounded-xl border border-white/[0.16] bg-[#000000] overflow-hidden focus-within:border-white/55">
                        <input
                          id="biz-grace-days"
                          type="text"
                          inputMode="numeric"
                          value={graceDays}
                          onChange={e => setGraceDays(e.target.value.replace(/[^0-9]/g, ''))}
                          className="flex-1 min-w-0 bg-transparent px-4 font-num text-[18px] font-extrabold text-white focus:outline-none"
                        />
                        {['3', '5', '7'].map(d => (
                          <button
                            key={d}
                            type="button"
                            onClick={() => setGraceDays(d)}
                            className={`px-3 border-l border-white/[0.10] text-[14px] font-bold font-num cursor-pointer ${
                              graceDays === d ? 'bg-white text-black' : 'text-zinc-300 hover:text-white'
                            }`}
                          >
                            {d}d
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>

                  <div className="px-6 py-5 flex items-center justify-between gap-4">
                    <div>
                      <div className="text-[17.5px] font-extrabold text-white">Exam-Week Top-Ups ($5 Pack)</div>
                      <div className="text-[14.5px] font-semibold text-zinc-300">Allow Pro extra AI allowance</div>
                    </div>
                    <div className="inline-flex rounded-xl border border-white/[0.15] bg-[#000000] p-1 gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => setTopUpEnabled(true)}
                        className={`px-4 py-1.5 rounded-lg text-[14.5px] font-extrabold cursor-pointer ${
                          topUpEnabled ? 'bg-emerald-500/20 text-emerald-300' : 'text-zinc-300 hover:text-white'
                        }`}
                      >
                        Enabled
                      </button>
                      <button
                        type="button"
                        onClick={() => setTopUpEnabled(false)}
                        className={`px-4 py-1.5 rounded-lg text-[14.5px] font-extrabold cursor-pointer ${
                          !topUpEnabled ? 'bg-red-500/25 text-red-300' : 'text-zinc-300 hover:text-white'
                        }`}
                      >
                        Off
                      </button>
                    </div>
                  </div>

                  <div className="px-6 py-5 flex items-center justify-between gap-4">
                    <div>
                      <div className="text-[17.5px] font-extrabold text-white">Fallback at 100% Cap</div>
                      <div className="text-[14.5px] font-semibold text-zinc-300">Downgrade to $0 local search instead of lock</div>
                    </div>
                    <div className="inline-flex rounded-xl border border-white/[0.15] bg-[#000000] p-1 gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => setHardCapFallback(true)}
                        className={`px-4 py-1.5 rounded-lg text-[14.5px] font-extrabold cursor-pointer ${
                          hardCapFallback ? 'bg-emerald-500/20 text-emerald-300' : 'text-zinc-300 hover:text-white'
                        }`}
                      >
                        Enabled
                      </button>
                      <button
                        type="button"
                        onClick={() => setHardCapFallback(false)}
                        className={`px-4 py-1.5 rounded-lg text-[14.5px] font-extrabold cursor-pointer ${
                          !hardCapFallback ? 'bg-red-500/25 text-red-300' : 'text-zinc-300 hover:text-white'
                        }`}
                      >
                        Off
                      </button>
                    </div>
                  </div>
                </div>
              </section>
            </div>
          </div>
        </div>

        {/* Portaled Edit Tier Modal */}
        {editingTierKey &&
          tierDraft &&
          typeof document !== 'undefined' &&
          createPortal(
            <div
              role="dialog"
              aria-modal="true"
              aria-label={`Edit ${tierDraft.name} plan`}
              onClick={() => {
                setEditingTierKey(null);
                setTierDraft(null);
              }}
              className="fixed inset-0 z-[180] bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
            >
              <div
                onClick={e => e.stopPropagation()}
                className="w-full max-w-[560px] rounded-2xl border border-white/[0.15] bg-[#07070A] shadow-[0_32px_80px_rgba(0,0,0,0.96)] overflow-hidden"
              >
                <div className="px-7 py-5 bg-[#09090D] border-b border-white/[0.09] flex items-center justify-between gap-4">
                  <h3 className="text-[22px] font-extrabold text-white">Edit {tierDraft.name} Plan</h3>
                  <button
                    type="button"
                    onClick={() => {
                      setEditingTierKey(null);
                      setTierDraft(null);
                    }}
                    aria-label="Close plan editor"
                    className="w-10 h-10 rounded-xl border border-white/[0.15] bg-[#000000] hover:bg-white/[0.08] flex items-center justify-center text-zinc-200 hover:text-white cursor-pointer"
                  >
                    <X className="w-5 h-5" />
                  </button>
                </div>

                <div className="p-7 grid grid-cols-1 sm:grid-cols-2 gap-5">
                  {(
                    [
                      { key: 'price', label: 'Monthly / Yearly Price' },
                      { key: 'aiProfile', label: 'Default AI Profile' },
                      { key: 'allowance', label: 'Monthly AI Allowance' },
                      { key: 'pdfLimit', label: 'Max PDFs / Size' },
                      { key: 'queue', label: 'Queue Priority' },
                      { key: 'actions', label: 'AI Actions & Drive' },
                    ] as const
                  ).map(field => (
                    <div key={field.key} className="space-y-2">
                      <label htmlFor={`tier-edit-${field.key}`} className="block text-[15.5px] font-extrabold text-white">
                        {field.label}
                      </label>
                      <input
                        id={`tier-edit-${field.key}`}
                        type="text"
                        value={tierDraft[field.key]}
                        onChange={e => setTierDraft({ ...tierDraft, [field.key]: e.target.value })}
                        className="w-full h-12 rounded-xl border border-white/[0.16] bg-[#000000] px-4 text-[16px] font-bold font-num text-white focus:border-white/55 focus:outline-none"
                      />
                    </div>
                  ))}
                </div>

                <div className="px-7 py-4 bg-[#09090D] border-t border-white/[0.09] flex items-center justify-between gap-3">
                  <button
                    type="button"
                    onClick={() => {
                      setEditingTierKey(null);
                      setTierDraft(null);
                    }}
                    className="h-11 rounded-xl border border-white/[0.16] bg-[#000000] hover:bg-white/[0.08] px-5 text-[15.5px] font-bold text-white cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={handleSaveTier}
                    className="h-11 rounded-xl bg-white hover:bg-zinc-200 px-6 text-[15.5px] font-extrabold text-black cursor-pointer"
                  >
                    Save Plan
                  </button>
                </div>
              </div>
            </div>,
            document.body,
          )}
      </div>
    );
  }

  // ==================== VIEW 2: AI SPEND & CAPS (/admin/business/spend) ====================
  if (view === 'spend') {
    return (
      <div className="flex flex-col h-full w-full min-h-0 overflow-hidden">
        <header className="px-5 sm:px-8 pt-5 sm:pt-7 pb-4 sm:pb-5 shrink-0 border-b border-white/[0.08] bg-black/95 sticky top-0 z-20">
          <h1 className="text-[30px] sm:text-[34px] font-extrabold tracking-[-0.025em] text-white leading-none mb-2">
            AI Spend &amp; Caps
          </h1>
          <p className="text-[15.5px] font-medium text-zinc-200 leading-snug">
            Live spend ledger, model usage, monthly caps, and settlements.
          </p>
        </header>

        <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-5 sm:px-8 py-6 sm:py-8 pb-16 scrollbar-hide">
          <div className="mx-auto w-full max-w-[1440px] space-y-9">
            <AiStudioAnalyticsClient
              view="summary"
              variant="editorial"
              actorRole={actorRole}
              initialSummary={analyticsSummary}
              initialStageMetrics={stageMetrics}
              fetchedAtUtc={fetchedAtUtc}
            />

            <AiStudioOperationsClient
              view="budgets"
              variant="editorial"
              actorRole={actorRole}
              fetchedAtUtc={fetchedAtUtc}
              endpoints={endpoints}
              budget={budget}
              uncertainAttempts={uncertainAttempts}
              externalBlocked={externalBlocked}
            />
          </div>
        </div>
      </div>
    );
  }

  // ==================== VIEW 3: MARGIN & SIMULATOR (/admin/business/simulator) ====================
  return (
    <div className="flex flex-col h-full w-full min-h-0 overflow-hidden">
      <header className="px-5 sm:px-8 pt-5 sm:pt-7 pb-4 sm:pb-5 shrink-0 border-b border-white/[0.08] bg-black/95 sticky top-0 z-20">
        <h1 className="text-[30px] sm:text-[34px] font-extrabold tracking-[-0.025em] text-white leading-none mb-2">
          Margin &amp; Cost Simulator
        </h1>
        <p className="text-[15.5px] font-medium text-zinc-200 leading-snug">
          Heavy-user gross margin radar and zero-spend monthly cost estimator.
        </p>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-5 sm:px-8 py-6 sm:py-8 pb-16 scrollbar-hide">
        <div className="mx-auto w-full max-w-[1440px] space-y-9">
          {/* Power-User Margin Radar */}
          <section className="space-y-4">
            <div className="flex flex-wrap items-baseline justify-between gap-3">
              <h2 className={SECTION_HEADING_CLS}>Power-User Margin Radar</h2>
              <span className="text-[16.5px] font-extrabold font-num text-red-400">
                {POWER_USERS.filter(u => u.marginPct < 50).length} low margin
              </span>
            </div>

            <div className={CARD_CLS}>
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-white/[0.08] bg-[#040406] text-[15px] font-bold text-zinc-200">
                      <th className="py-4 px-6">Student</th>
                      <th className="py-4 px-4">Plan</th>
                      <th className="py-4 px-4 text-right">Monthly AI Cost</th>
                      <th className="py-4 px-6 text-right">Gross Margin</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.08]">
                    {POWER_USERS.map(u => (
                      <tr key={u.name} className="hover:bg-white/[0.02] transition-colors">
                        <td className="py-5 px-6 text-[17.5px] font-extrabold text-white">{u.name}</td>
                        <td className="py-5 px-4 text-[16px] font-bold text-zinc-200">{u.tier}</td>
                        <td className="py-5 px-4 text-right font-num text-[17.5px] font-extrabold text-white">
                          {u.aiCost}
                        </td>
                        <td className="py-5 px-6 text-right font-num">
                          <span
                            className={`text-[18px] font-extrabold ${
                              u.marginPct < 50 ? 'text-red-400' : 'text-emerald-400'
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
            </div>
          </section>

          <AiStudioAnalyticsClient
            view="simulator"
            variant="editorial"
            actorRole={actorRole}
            initialSummary={analyticsSummary}
            fetchedAtUtc={fetchedAtUtc}
            externalBlocked={externalBlocked}
          />
        </div>
      </div>
    </div>
  );
}
