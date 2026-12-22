'use client';

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useRouter } from 'next/navigation';
import { Trash2, X } from 'lucide-react';
import { AdminMetricStrip, type AdminLayoutVariant, type AdminMetricItem } from './AdminMetricStrip';
import { AdminDropdown } from './AdminDropdown';

export type ProductWebsiteTab = 'modules' | 'website' | 'announcements';

type ModuleAccess = 'on' | 'pro_only' | 'off';

interface WorkspaceModuleItem {
  readonly id: string;
  readonly name: string;
  readonly summary: string;
  readonly access: ModuleAccess;
}

const INITIAL_MODULES: readonly WorkspaceModuleItem[] = [
  { id: 'ai_assistant', name: 'AI Study Assistant', summary: 'Course chat, step-by-step solving, and citations', access: 'on' },
  { id: 'documents_ocr', name: 'Documents & PDF OCR', summary: 'PDF uploads, library, and diagram indexing', access: 'on' },
  { id: 'flashcards_srs', name: 'Flashcards & Spaced Repetition', summary: 'KaTeX decks, review queue, and mastery', access: 'on' },
  { id: 'tasks_planner', name: 'Tasks & Subtasks Planner', summary: 'Course problem sets, priorities, and deadlines', access: 'on' },
  { id: 'calendar_exams', name: 'Study Calendar & Exam Clocks', summary: 'Timetable engine and exam countdowns', access: 'on' },
  { id: 'ai_actions', name: 'AI Workspace Actions', summary: 'One-click drafts for tasks, sessions, and cards', access: 'pro_only' },
  { id: 'study_memory', name: 'Student Study Memory', summary: 'Personalized preferences with privacy reset', access: 'on' },
  { id: 'google_drive', name: 'Google Drive Sync', summary: 'Cloud backup and Drive file import', access: 'pro_only' },
  { id: 'data_export', name: 'Account & Source Export', summary: 'Download personal course data', access: 'on' },
];

const CARD_CLS =
  'rounded-2xl border border-white/[0.11] bg-[#07070A] shadow-[0_18px_36px_-15px_rgba(0,0,0,0.9),inset_0_1px_0_0_rgba(255,255,255,0.06)] overflow-hidden';

const SECTION_HEADING_CLS =
  'text-[26px] font-extrabold tracking-[-0.025em] text-white leading-tight';

interface AdminProductWebsiteSectionProps {
  readonly variant: AdminLayoutVariant;
  readonly activeTab?: ProductWebsiteTab;
  readonly onChangeTab?: (tab: ProductWebsiteTab) => void;
  readonly hideHeader?: boolean;
}

export function AdminProductWebsiteSection({
  activeTab = 'modules',
  onChangeTab,
  hideHeader = false,
}: AdminProductWebsiteSectionProps) {
  const router = useRouter();
  const [internalTab, setInternalTab] = useState<ProductWebsiteTab>(activeTab);
  const currentTab = onChangeTab ? activeTab : internalTab;
  const setTab = (t: ProductWebsiteTab) => {
    if (onChangeTab) {
      onChangeTab(t);
    } else {
      setInternalTab(t);
      router.replace(`/admin/product?tab=${t}`, { scroll: false });
    }
  };

  const [modules, setModules] = useState<readonly WorkspaceModuleItem[]>(INITIAL_MODULES);
  const [moduleFilter, setModuleFilter] = useState<'all' | ModuleAccess>('all');
  const [fsrs5Enabled, setFsrs5Enabled] = useState(false);
  const [groundedQuizEnabled, setGroundedQuizEnabled] = useState(false);
  const [aiRevisionPlanEnabled, setAiRevisionPlanEnabled] = useState(false);
  const [sessionCardLimit, setSessionCardLimit] = useState('200');
  const [allowOnboardingSkip, setAllowOnboardingSkip] = useState(true);

  // Public Website & Banners
  const [promoEnabled, setPromoEnabled] = useState(false);
  const [promoText, setPromoText] = useState('Exam Season: Save 25% on Pro Annual Plan');
  const [promoLink, setPromoLink] = useState('/#pricing');
  const [showYearlyDiscount, setShowYearlyDiscount] = useState(true);
  const [showTrialCta, setShowTrialCta] = useState(true);
  const [showScholarships, setShowScholarships] = useState(true);
  const [maintenanceMode, setMaintenanceMode] = useState(false);
  const [maintenanceMsg, setMaintenanceMsg] = useState('Scheduled upgrade in progress. Back in 15 minutes.');
  const [termsVersion, setTermsVersion] = useState('2026-12');

  // Announcements & Changelog
  const [broadcastTitle, setBroadcastTitle] = useState('');
  const [broadcastBody, setBroadcastBody] = useState('');
  const [broadcastAudience, setBroadcastAudience] = useState<'all' | 'starter' | 'pro' | 'at_risk'>('all');
  const [previewOpen, setPreviewOpen] = useState(false);
  const [changelogTitle, setChangelogTitle] = useState('');
  const [changelogItems, setChangelogItems] = useState<readonly { id: string; title: string; date: string }[]>([
    { id: 'cl-1', title: 'Faster PDF diagram reading & KaTeX flashcard review', date: 'Dec 15, 2026' },
    { id: 'cl-2', title: 'One-click AI study session drafts on Calendar', date: 'Dec 10, 2026' },
  ]);

  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!previewOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        setPreviewOpen(false);
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [previewOpen]);

  const activeModulesCount = modules.filter(m => m.access !== 'off').length;
  const experimentalCount = [fsrs5Enabled, groundedQuizEnabled, aiRevisionPlanEnabled].filter(Boolean).length;
  const visibleModules = moduleFilter === 'all' ? modules : modules.filter(m => m.access === moduleFilter);

  function setModuleAccess(id: string, next: ModuleAccess) {
    setModules(prev => prev.map(m => (m.id === id ? { ...m, access: next } : m)));
  }

  const kpiItems: readonly AdminMetricItem[] = [
    {
      label: 'Active Modules',
      value: `${activeModulesCount} / ${modules.length}`,
      note: `${modules.filter(m => m.access === 'pro_only').length} Pro only`,
      tone: 'green',
      onClick: () => setTab('modules'),
    },
    {
      label: 'Beta Engines',
      value: `${experimentalCount} / 3`,
      note: 'FSRS-5 · Quiz · Plan',
      tone: experimentalCount > 0 ? 'green' : 'neutral',
      onClick: () => setTab('modules'),
    },
    {
      label: 'Promo Banner',
      value: promoEnabled ? 'Live' : 'Off',
      note: promoEnabled ? promoLink : 'Hidden on site',
      tone: promoEnabled ? 'green' : 'neutral',
      onClick: () => setTab('website'),
    },
    {
      label: 'Maintenance Mode',
      value: maintenanceMode ? 'Active' : 'Off',
      note: maintenanceMode ? 'Student login paused' : 'Workspace open',
      tone: maintenanceMode ? 'red' : 'green',
      onClick: () => setTab('website'),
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

      <AdminMetricStrip items={kpiItems} title="Product Status" />

      {/* Framed 3-Column Ledger Sheet */}
      <div className="rounded-2xl border border-white/[0.11] bg-[#040406] overflow-hidden shadow-[0_18px_36px_-15px_rgba(0,0,0,0.85)]">
        <div
          role="tablist"
          aria-label="Product and website sections"
          className="grid grid-cols-3 divide-x divide-white/[0.08] border-b border-white/[0.10] bg-[#07070A]"
        >
          {(
            [
              { id: 'modules', label: 'Workspace Modules' },
              { id: 'website', label: 'Website & Banners' },
              { id: 'announcements', label: 'Announcements & Changelog' },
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
                className={`relative px-5 py-4 text-[16px] font-extrabold transition-colors cursor-pointer ${
                  active ? 'bg-[#040406] text-white' : 'text-zinc-300 hover:text-white hover:bg-white/[0.03]'
                }`}
              >
                {active && <span className="absolute top-0 left-0 right-0 h-[2px] bg-white" />}
                {t.label}
              </button>
            );
          })}
        </div>

        <div className="p-6 sm:p-8 space-y-9">
          {/* ==================== TAB 1: WORKSPACE MODULES ==================== */}
          {currentTab === 'modules' && (
            <div className="space-y-9">
              <section className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-4">
                  <div className="flex items-baseline gap-3">
                    <h2 className={SECTION_HEADING_CLS}>Workspace Modules</h2>
                    <span className="text-[18px] font-bold font-num text-zinc-300">
                      {visibleModules.length}
                    </span>
                  </div>

                  <div className="inline-flex rounded-xl border border-white/[0.15] bg-[#000000] p-1 gap-1">
                    {(
                      [
                        { id: 'all', label: 'All' },
                        { id: 'on', label: 'Live' },
                        { id: 'pro_only', label: 'Pro Only' },
                        { id: 'off', label: 'Off' },
                      ] as const
                    ).map(opt => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setModuleFilter(opt.id)}
                        className={`px-3.5 py-1.5 rounded-lg text-[14.5px] font-extrabold cursor-pointer transition-colors ${
                          moduleFilter === opt.id ? 'bg-white text-black' : 'text-zinc-300 hover:text-white'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className={`${CARD_CLS} divide-y divide-white/[0.08]`}>
                  {visibleModules.map(m => (
                    <div
                      key={m.id}
                      className="px-7 py-5 flex flex-wrap sm:flex-nowrap items-center justify-between gap-4 hover:bg-white/[0.02] transition-colors"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="text-[18.5px] font-extrabold text-white">{m.name}</div>
                        <div className="text-[15px] font-semibold text-zinc-300">{m.summary}</div>
                      </div>

                      <div
                        role="group"
                        aria-label={`${m.name} access tier`}
                        className="inline-flex rounded-xl border border-white/[0.15] bg-[#000000] p-1 gap-1 shrink-0"
                      >
                        {(
                          [
                            { key: 'off', label: 'Off', activeCls: 'bg-red-500/25 text-red-300' },
                            { key: 'pro_only', label: 'Pro', activeCls: 'bg-amber-500/25 text-amber-300' },
                            { key: 'on', label: 'All', activeCls: 'bg-emerald-500/20 text-emerald-300' },
                          ] as const
                        ).map(opt => (
                          <button
                            key={opt.key}
                            type="button"
                            aria-pressed={m.access === opt.key}
                            onClick={() => setModuleAccess(m.id, opt.key)}
                            className={`px-4 py-2 rounded-lg text-[15px] font-extrabold cursor-pointer transition-colors ${
                              m.access === opt.key ? opt.activeCls : 'text-zinc-300 hover:text-white'
                            }`}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </section>

              <div className="grid grid-cols-1 xl:grid-cols-12 gap-8 items-start">
                <section className="xl:col-span-7 space-y-4">
                  <div className="flex items-baseline justify-between gap-3">
                    <h2 className={SECTION_HEADING_CLS}>Experimental Study Engines</h2>
                    <span className="text-[16.5px] font-bold font-num text-zinc-300">
                      {experimentalCount} / 3 enabled
                    </span>
                  </div>

                  <div className={`${CARD_CLS} divide-y divide-white/[0.08]`}>
                    {[
                      {
                        title: 'FSRS-5 Spaced Repetition',
                        sub: 'Next-gen memory scheduler vs classic Leitner',
                        val: fsrs5Enabled,
                        set: setFsrs5Enabled,
                      },
                      {
                        title: 'Grounded Quiz + Rubric',
                        sub: 'Course-grounded quizzes with solution hiding',
                        val: groundedQuizEnabled,
                        set: setGroundedQuizEnabled,
                      },
                      {
                        title: 'AI Exam Revision Plan Builder',
                        sub: 'Timezone-safe study schedule proposals',
                        val: aiRevisionPlanEnabled,
                        set: setAiRevisionPlanEnabled,
                      },
                    ].map(item => (
                      <div key={item.title} className="px-7 py-5 flex flex-wrap items-center justify-between gap-4">
                        <div className="space-y-0.5 min-w-0">
                          <div className="flex items-baseline gap-3">
                            <span className="text-[18px] font-extrabold text-white">{item.title}</span>
                            <span className={`text-[15px] font-extrabold ${item.val ? 'text-emerald-400' : 'text-zinc-400'}`}>
                              {item.val ? 'Enabled' : 'Off'}
                            </span>
                          </div>
                          <div className="text-[15px] font-semibold text-zinc-300">{item.sub}</div>
                        </div>

                        <div className="inline-flex rounded-xl border border-white/[0.15] bg-[#000000] p-1 gap-1 shrink-0">
                          <button
                            type="button"
                            onClick={() => item.set(true)}
                            className={`px-4 py-2 rounded-lg text-[15px] font-extrabold cursor-pointer transition-colors ${
                              item.val ? 'bg-emerald-500/20 text-emerald-300' : 'text-zinc-300 hover:text-white'
                            }`}
                          >
                            Enabled
                          </button>
                          <button
                            type="button"
                            onClick={() => item.set(false)}
                            className={`px-4 py-2 rounded-lg text-[15px] font-extrabold cursor-pointer transition-colors ${
                              !item.val ? 'bg-red-500/25 text-red-300' : 'text-zinc-300 hover:text-white'
                            }`}
                          >
                            Off
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>

                <section className="xl:col-span-5 space-y-4">
                  <div className="flex items-center justify-between gap-3">
                    <h2 className={SECTION_HEADING_CLS}>Student Defaults</h2>
                    <button
                      type="button"
                      onClick={() => setNotice('Saved student workspace defaults.')}
                      className="h-10 rounded-xl bg-white hover:bg-zinc-200 px-4 text-[15px] font-extrabold text-black cursor-pointer transition-colors"
                    >
                      Save
                    </button>
                  </div>

                  <div className={`${CARD_CLS} divide-y divide-white/[0.08]`}>
                    <div className="p-7 space-y-3">
                      <label htmlFor="prod-session-cards" className="block text-[17px] font-extrabold text-white">
                        Max Cards per Session
                      </label>
                      <div className="flex items-stretch h-12 rounded-xl border border-white/[0.16] bg-[#000000] overflow-hidden focus-within:border-white/55">
                        <input
                          id="prod-session-cards"
                          type="text"
                          inputMode="numeric"
                          value={sessionCardLimit}
                          onChange={e => setSessionCardLimit(e.target.value.replace(/[^0-9]/g, ''))}
                          placeholder="∞"
                          className="flex-1 min-w-0 bg-transparent px-4 text-[18px] font-extrabold font-num text-white placeholder:text-zinc-500 focus:outline-none"
                        />
                        {['50', '100', '200'].map(preset => (
                          <button
                            key={preset}
                            type="button"
                            onClick={() => setSessionCardLimit(preset)}
                            className={`px-3.5 border-l border-white/[0.10] text-[14.5px] font-bold font-num cursor-pointer transition-colors ${
                              sessionCardLimit === preset ? 'bg-white text-black' : 'text-zinc-300 hover:text-white hover:bg-white/[0.06]'
                            }`}
                          >
                            {preset}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="px-7 py-5 flex items-center justify-between gap-4">
                      <div>
                        <div className="text-[17.5px] font-extrabold text-white">Skip Onboarding</div>
                        <div className="text-[14.5px] font-semibold text-zinc-300">Allow direct entry to Dashboard</div>
                      </div>
                      <div className="inline-flex rounded-xl border border-white/[0.15] bg-[#000000] p-1 gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => setAllowOnboardingSkip(true)}
                          className={`px-4 py-2 rounded-lg text-[14.5px] font-extrabold cursor-pointer ${
                            allowOnboardingSkip ? 'bg-emerald-500/20 text-emerald-300' : 'text-zinc-300 hover:text-white'
                          }`}
                        >
                          Allow
                        </button>
                        <button
                          type="button"
                          onClick={() => setAllowOnboardingSkip(false)}
                          className={`px-4 py-2 rounded-lg text-[14.5px] font-extrabold cursor-pointer ${
                            !allowOnboardingSkip ? 'bg-amber-500/25 text-amber-300' : 'text-zinc-300 hover:text-white'
                          }`}
                        >
                          Required
                        </button>
                      </div>
                    </div>
                  </div>
                </section>
              </div>
            </div>
          )}

          {/* ==================== TAB 2: WEBSITE & BANNERS ==================== */}
          {currentTab === 'website' && (
            <div className="grid grid-cols-1 xl:grid-cols-12 gap-8 items-start">
              <section className="xl:col-span-7 space-y-4">
                <div className="flex items-center justify-between gap-4">
                  <h2 className={SECTION_HEADING_CLS}>Landing &amp; Pricing</h2>
                  <button
                    type="button"
                    onClick={() => setNotice('Saved public website settings.')}
                    className="h-11 rounded-xl bg-white hover:bg-zinc-200 px-5 text-[15px] font-extrabold text-black cursor-pointer transition-colors"
                  >
                    Save Config
                  </button>
                </div>

                <div className={`${CARD_CLS} divide-y divide-white/[0.08]`}>
                  <div className="px-7 py-5 flex flex-wrap items-center justify-between gap-4">
                    <div className="flex items-baseline gap-3">
                      <span className="text-[18.5px] font-extrabold text-white">Top Promo Banner</span>
                      <span className={`text-[15.5px] font-extrabold ${promoEnabled ? 'text-emerald-400' : 'text-zinc-400'}`}>
                        {promoEnabled ? 'Live' : 'Off'}
                      </span>
                    </div>
                    <div className="inline-flex rounded-xl border border-white/[0.15] bg-[#000000] p-1 gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => setPromoEnabled(true)}
                        className={`px-5 py-2 rounded-lg text-[15px] font-extrabold cursor-pointer ${
                          promoEnabled ? 'bg-emerald-500/20 text-emerald-300' : 'text-zinc-300 hover:text-white'
                        }`}
                      >
                        Live
                      </button>
                      <button
                        type="button"
                        onClick={() => setPromoEnabled(false)}
                        className={`px-5 py-2 rounded-lg text-[15px] font-extrabold cursor-pointer ${
                          !promoEnabled ? 'bg-red-500/25 text-red-300' : 'text-zinc-300 hover:text-white'
                        }`}
                      >
                        Off
                      </button>
                    </div>
                  </div>

                  <div className="p-7 grid grid-cols-1 sm:grid-cols-3 gap-5">
                    <div className="sm:col-span-2 space-y-2.5">
                      <label htmlFor="promo-msg" className="block text-[16.5px] font-extrabold text-white">
                        Banner Message
                      </label>
                      <input
                        id="promo-msg"
                        type="text"
                        value={promoText}
                        onChange={e => setPromoText(e.target.value)}
                        className="w-full h-[52px] rounded-xl border border-white/[0.16] bg-[#000000] px-4 text-[16.5px] font-semibold text-white focus:border-white/55 focus:outline-none"
                      />
                    </div>
                    <div className="space-y-2.5">
                      <label htmlFor="promo-link" className="block text-[16.5px] font-extrabold text-white">
                        Target Link
                      </label>
                      <input
                        id="promo-link"
                        type="text"
                        value={promoLink}
                        onChange={e => setPromoLink(e.target.value)}
                        className="w-full h-[52px] rounded-xl border border-white/[0.16] bg-[#000000] px-4 text-[16.5px] font-semibold font-num text-white focus:border-white/55 focus:outline-none"
                      />
                    </div>
                  </div>

                  {[
                    { label: 'Yearly Discount Toggle', val: showYearlyDiscount, set: setShowYearlyDiscount },
                    { label: '3-Day Free Trial CTA', val: showTrialCta, set: setShowTrialCta },
                    { label: 'Scholarships FAQ Section', val: showScholarships, set: setShowScholarships },
                  ].map(item => (
                    <div key={item.label} className="px-7 py-5 flex items-center justify-between gap-4">
                      <span className="text-[18px] font-extrabold text-white">{item.label}</span>
                      <div className="inline-flex rounded-xl border border-white/[0.15] bg-[#000000] p-1 gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => item.set(true)}
                          className={`px-4 py-1.5 rounded-lg text-[14.5px] font-extrabold cursor-pointer ${
                            item.val ? 'bg-emerald-500/20 text-emerald-300' : 'text-zinc-300 hover:text-white'
                          }`}
                        >
                          Shown
                        </button>
                        <button
                          type="button"
                          onClick={() => item.set(false)}
                          className={`px-4 py-1.5 rounded-lg text-[14.5px] font-extrabold cursor-pointer ${
                            !item.val ? 'bg-red-500/25 text-red-300' : 'text-zinc-300 hover:text-white'
                          }`}
                        >
                          Hidden
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </section>

              <section className="xl:col-span-5 space-y-4">
                <h2 className={SECTION_HEADING_CLS}>Maintenance &amp; Legal</h2>

                <div className={`${CARD_CLS} divide-y divide-white/[0.08]`}>
                  <div
                    className={`px-7 py-5 flex flex-wrap items-center justify-between gap-4 ${
                      maintenanceMode ? 'bg-[#120709]' : ''
                    }`}
                  >
                    <div className="space-y-0.5">
                      <div className="flex items-baseline gap-3">
                        <span className={`text-[18.5px] font-extrabold ${maintenanceMode ? 'text-red-300' : 'text-white'}`}>
                          Maintenance Mode
                        </span>
                        <span className={`text-[15px] font-extrabold ${maintenanceMode ? 'text-red-400' : 'text-emerald-400'}`}>
                          {maintenanceMode ? 'Active' : 'Off'}
                        </span>
                      </div>
                      <div className="text-[14.5px] font-semibold text-zinc-300">Pauses student login · /admin stays online</div>
                    </div>
                    <div className="inline-flex rounded-xl border border-white/[0.15] bg-[#000000] p-1 gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => setMaintenanceMode(false)}
                        className={`px-4 py-2 rounded-lg text-[14.5px] font-extrabold cursor-pointer ${
                          !maintenanceMode ? 'bg-emerald-500/20 text-emerald-300' : 'text-zinc-300 hover:text-white'
                        }`}
                      >
                        Off
                      </button>
                      <button
                        type="button"
                        onClick={() => setMaintenanceMode(true)}
                        className={`px-4 py-2 rounded-lg text-[14.5px] font-extrabold cursor-pointer ${
                          maintenanceMode ? 'bg-red-500/25 text-red-300' : 'text-zinc-300 hover:text-white'
                        }`}
                      >
                        Active
                      </button>
                    </div>
                  </div>

                  <div className="p-7 space-y-5">
                    <div className="space-y-2.5">
                      <label htmlFor="maint-msg" className="block text-[16.5px] font-extrabold text-white">
                        Maintenance Message
                      </label>
                      <textarea
                        id="maint-msg"
                        rows={2}
                        value={maintenanceMsg}
                        onChange={e => setMaintenanceMsg(e.target.value)}
                        className="w-full rounded-xl border border-white/[0.16] bg-[#000000] p-4 text-[16px] font-semibold text-white focus:border-white/55 focus:outline-none resize-none"
                      />
                    </div>
                    <div className="space-y-2.5">
                      <label htmlFor="terms-ver" className="block text-[16.5px] font-extrabold text-white">
                        Terms &amp; Privacy Version
                      </label>
                      <input
                        id="terms-ver"
                        type="text"
                        value={termsVersion}
                        onChange={e => setTermsVersion(e.target.value)}
                        className="w-full h-[52px] rounded-xl border border-white/[0.16] bg-[#000000] px-4 text-[17px] font-bold font-num text-white focus:border-white/55 focus:outline-none"
                      />
                    </div>
                  </div>
                </div>
              </section>
            </div>
          )}

          {/* ==================== TAB 3: ANNOUNCEMENTS & CHANGELOG ==================== */}
          {currentTab === 'announcements' && (
            <div className="grid grid-cols-1 xl:grid-cols-12 gap-8 items-start">
              <section className="xl:col-span-6 space-y-4">
                <h2 className={SECTION_HEADING_CLS}>Send Announcement</h2>

                <div className={CARD_CLS}>
                  <div className="p-7 space-y-5">
                    <div className="grid grid-cols-1 sm:grid-cols-12 gap-4">
                      <input
                        type="text"
                        value={broadcastTitle}
                        onChange={e => setBroadcastTitle(e.target.value)}
                        placeholder="Announcement title..."
                        aria-label="Announcement title"
                        className="sm:col-span-7 h-[52px] rounded-xl border border-white/[0.16] bg-[#000000] px-4 text-[17px] font-bold text-white placeholder:text-zinc-400 focus:border-white/55 focus:outline-none"
                      />
                      <div className="sm:col-span-5">
                        <AdminDropdown
                          ariaLabel="Announcement audience"
                          value={broadcastAudience}
                          onChange={v => setBroadcastAudience(v as 'all' | 'starter' | 'pro' | 'at_risk')}
                          fullWidth
                          roundedClass="rounded-xl"
                          options={[
                            { value: 'all', label: 'All students' },
                            { value: 'starter', label: 'Starter plan' },
                            { value: 'pro', label: 'Pro plan' },
                            { value: 'at_risk', label: 'Inactive 14d+' },
                          ]}
                        />
                      </div>
                    </div>

                    <textarea
                      rows={4}
                      value={broadcastBody}
                      onChange={e => setBroadcastBody(e.target.value)}
                      placeholder="Write a clear message..."
                      aria-label="Announcement body"
                      className="w-full rounded-xl border border-white/[0.16] bg-[#000000] p-4 text-[16.5px] font-medium text-white placeholder:text-zinc-400 focus:border-white/55 focus:outline-none resize-y"
                    />

                    <div className="flex items-center justify-between gap-3 pt-1">
                      <button
                        type="button"
                        disabled={!broadcastTitle.trim()}
                        onClick={() => setPreviewOpen(true)}
                        className="h-11 rounded-xl border border-white/[0.16] bg-[#000000] hover:bg-white/[0.08] px-5 text-[15px] font-bold text-white disabled:opacity-40 cursor-pointer transition-colors"
                      >
                        Preview
                      </button>
                      <button
                        type="button"
                        disabled={!broadcastTitle.trim()}
                        onClick={() => {
                          if (!broadcastTitle.trim()) return;
                          setNotice(`Queued announcement "${broadcastTitle.trim()}" for ${broadcastAudience}.`);
                          setBroadcastTitle('');
                          setBroadcastBody('');
                        }}
                        className="h-11 rounded-xl bg-white hover:bg-zinc-200 px-6 text-[15.5px] font-extrabold text-black disabled:opacity-40 cursor-pointer transition-colors"
                      >
                        Send Announcement
                      </button>
                    </div>
                  </div>
                </div>
              </section>

              <section className="xl:col-span-6 space-y-4">
                <div className="flex items-baseline justify-between gap-3">
                  <h2 className={SECTION_HEADING_CLS}>In-App Changelog</h2>
                  <span className="text-[17px] font-bold font-num text-zinc-300">
                    {changelogItems.length} entries
                  </span>
                </div>

                <div className={CARD_CLS}>
                  <div className="p-5 bg-[#09090D] border-b border-white/[0.09] flex gap-3">
                    <input
                      type="text"
                      value={changelogTitle}
                      onChange={e => setChangelogTitle(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Enter' && changelogTitle.trim()) {
                          e.preventDefault();
                          setChangelogItems(prev => [
                            { id: `cl-${Date.now()}`, title: changelogTitle.trim(), date: 'Just now' },
                            ...prev,
                          ]);
                          setChangelogTitle('');
                          setNotice('Published changelog update.');
                        }
                      }}
                      placeholder="New release note..."
                      aria-label="New changelog entry"
                      className="flex-1 h-12 rounded-xl border border-white/[0.16] bg-[#000000] px-4 text-[16.5px] font-semibold text-white placeholder:text-zinc-400 focus:border-white/55 focus:outline-none"
                    />
                    <button
                      type="button"
                      disabled={!changelogTitle.trim()}
                      onClick={() => {
                        if (!changelogTitle.trim()) return;
                        setChangelogItems(prev => [
                          { id: `cl-${Date.now()}`, title: changelogTitle.trim(), date: 'Just now' },
                          ...prev,
                        ]);
                        setChangelogTitle('');
                        setNotice('Published changelog update.');
                      }}
                      className="h-12 rounded-xl bg-white hover:bg-zinc-200 px-5 text-[15.5px] font-extrabold text-black disabled:opacity-40 cursor-pointer shrink-0 transition-colors"
                    >
                      Publish
                    </button>
                  </div>

                  <div className="divide-y divide-white/[0.08]">
                    {changelogItems.map(item => (
                      <div key={item.id} className="px-6 py-4 flex items-center justify-between gap-4 hover:bg-white/[0.02]">
                        <div className="min-w-0 space-y-0.5">
                          <div className="text-[16.5px] font-extrabold text-white">{item.title}</div>
                          <div className="text-[14.5px] font-bold font-num text-zinc-400">{item.date}</div>
                        </div>
                        <button
                          type="button"
                          onClick={() => setChangelogItems(prev => prev.filter(x => x.id !== item.id))}
                          aria-label={`Delete ${item.title}`}
                          className="w-9 h-9 rounded-xl border border-white/[0.12] bg-[#000000] hover:border-red-400/45 hover:bg-red-500/15 hover:text-red-300 flex items-center justify-center text-zinc-400 cursor-pointer shrink-0 transition-colors"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              </section>
            </div>
          )}
        </div>
      </div>

      {/* Portaled Announcement Preview Modal */}
      {previewOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Announcement preview"
            onClick={() => setPreviewOpen(false)}
            className="fixed inset-0 z-[180] bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
          >
            <div
              onClick={e => e.stopPropagation()}
              className="w-full max-w-[540px] rounded-2xl border border-white/[0.15] bg-[#07070A] shadow-[0_32px_80px_rgba(0,0,0,0.96)] overflow-hidden"
            >
              <div className="px-7 py-5 bg-[#09090D] border-b border-white/[0.09] flex items-center justify-between gap-4">
                <h3 className="text-[22px] font-extrabold text-white">Student Preview</h3>
                <button
                  type="button"
                  onClick={() => setPreviewOpen(false)}
                  aria-label="Close preview"
                  className="w-10 h-10 rounded-xl border border-white/[0.15] bg-[#000000] hover:bg-white/[0.08] flex items-center justify-center text-zinc-200 hover:text-white cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
              <div className="p-7">
                <div className="rounded-xl border border-white/[0.12] bg-[#040406] p-6 space-y-2.5">
                  <div className="text-[13.5px] font-extrabold text-emerald-400 uppercase tracking-wider">
                    Audience: {broadcastAudience}
                  </div>
                  <div className="text-[20px] font-extrabold text-white">{broadcastTitle}</div>
                  <p className="text-[16px] font-medium text-zinc-200 leading-relaxed whitespace-pre-wrap">
                    {broadcastBody || 'No body message entered.'}
                  </p>
                </div>
              </div>
              <div className="px-7 py-4 bg-[#09090D] border-t border-white/[0.09] flex justify-end">
                <button
                  type="button"
                  onClick={() => setPreviewOpen(false)}
                  className="h-11 rounded-xl bg-white hover:bg-zinc-200 px-5 text-[15.5px] font-extrabold text-black cursor-pointer"
                >
                  Close Preview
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
            Product &amp; Website
          </h1>
          <p className="text-[15.5px] font-medium text-zinc-200 leading-snug">
            Workspace modules, study engines, public banners, and announcements.
          </p>
        </div>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-5 sm:px-8 py-6 sm:py-8 pb-16 scrollbar-hide">
        <div className="mx-auto w-full max-w-[1440px]">{body}</div>
      </div>
    </div>
  );
}
