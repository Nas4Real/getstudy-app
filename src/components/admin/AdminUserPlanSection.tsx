'use client';

import { AdminDropdown } from './AdminDropdown';
import { AI_PROFILE_IDS, PROFILE_DEFINITIONS, type AiProfileId } from './aiStudioV83Helpers';
import { formatExactDisplayUsd } from './aiStudioTypes';
import type { SubscriptionTier } from './AdminUserDetailView';

const CARD_CLS =
  'rounded-2xl border border-white/[0.11] bg-[#07070A] shadow-[0_18px_36px_-15px_rgba(0,0,0,0.9),inset_0_1px_0_0_rgba(255,255,255,0.06)] overflow-hidden';

const SECTION_HEADING_CLS =
  'text-[26px] sm:text-[28px] font-extrabold tracking-[-0.025em] text-white leading-tight';

const TIER_LABELS: Record<SubscriptionTier, string> = {
  free: 'Free',
  starter: 'Starter ($9/mo)',
  pro: 'Pro ($16/mo)',
  scholarship: 'Scholarship (Free Pro)',
  organisation: 'Campus Seat',
};

const TIER_SHORT: Record<SubscriptionTier, { readonly name: string; readonly price: string }> = {
  free: { name: 'Free', price: '$0' },
  starter: { name: 'Starter', price: '$9/mo' },
  pro: { name: 'Pro', price: '$16/mo' },
  scholarship: { name: 'Scholarship', price: 'Free Pro' },
  organisation: { name: 'Campus', price: 'Org' },
};

const AI_PROFILE_HINT: Record<AiProfileId, string> = {
  lean: 'Free search',
  affordable: 'Everyday',
  premium: 'Deep + V2',
  adaptive: 'Auto',
  custom: 'Manual',
};

function shortPlanLabel(profile: AiProfileId): string {
  return PROFILE_DEFINITIONS[profile].label
    .replace(' (Local-First)', '')
    .replace(' Studio Profile', '')
    .replace(' AI', '');
}

function aiPlanOptionLabel(profile: AiProfileId): string {
  if (profile === 'lean') return 'Lean — Free Search';
  return shortPlanLabel(profile);
}

function formatCompactMoney(micro: number): string {
  if (micro <= 0) return '$0.00';
  const dollars = micro / 1_000_000;
  return dollars >= 0.01 ? `$${dollars.toFixed(2)}` : formatExactDisplayUsd(micro);
}

function addDaysToIsoDate(baseIso: string | null, days: number): string {
  const now = new Date();
  const todayUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  let anchor = todayUtc;
  if (baseIso && /^\d{4}-\d{2}-\d{2}$/.test(baseIso)) {
    const parsed = new Date(`${baseIso}T00:00:00Z`);
    if (!Number.isNaN(parsed.getTime()) && parsed.getTime() >= todayUtc.getTime()) {
      anchor = parsed;
    }
  }
  const next = new Date(anchor.getTime() + days * 86_400_000);
  return next.toISOString().slice(0, 10);
}

function formatTrialDate(iso: string | null): string {
  if (!iso) return 'None';
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    const parsed = new Date(`${iso}T00:00:00Z`);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toLocaleDateString('en-US', {
        month: 'short',
        day: '2-digit',
        year: 'numeric',
        timeZone: 'UTC',
      });
    }
  }
  return iso;
}

export interface AdminUserPlanSectionProps {
  readonly editTier: SubscriptionTier;
  readonly setEditTier: (next: SubscriptionTier) => void;
  readonly editProfile: AiProfileId;
  readonly setEditProfile: (next: AiProfileId) => void;
  readonly editCreditUsd: string;
  readonly setEditCreditUsd: (next: string) => void;
  readonly parsedCreditMicro: number;
  readonly nudgeCreditUsd: (deltaDollars: number) => void;
  readonly editTrialEnds: string;
  readonly setEditTrialEnds: (updater: string | ((prev: string) => string)) => void;
  readonly editCapUsd: string;
  readonly setEditCapUsd: (next: string) => void;
  readonly capStatusMeta: { readonly label: string; readonly cls: string };
  readonly editDailyLimitText: string;
  readonly setEditDailyLimitText: (next: string) => void;
  readonly dailyStatusMeta: { readonly label: string; readonly cls: string };
  readonly editAiPaused: boolean;
  readonly setEditAiPaused: (updater: boolean | ((prev: boolean) => boolean)) => void;
  readonly editBetaAccess: boolean;
  readonly setEditBetaAccess: (updater: boolean | ((prev: boolean) => boolean)) => void;
}

export function AdminUserPlanSection({
  editTier,
  setEditTier,
  editProfile,
  setEditProfile,
  editCreditUsd,
  setEditCreditUsd,
  parsedCreditMicro,
  nudgeCreditUsd,
  editTrialEnds,
  setEditTrialEnds,
  editCapUsd,
  setEditCapUsd,
  capStatusMeta,
  editDailyLimitText,
  setEditDailyLimitText,
  dailyStatusMeta,
  editAiPaused,
  setEditAiPaused,
  editBetaAccess,
  setEditBetaAccess,
}: AdminUserPlanSectionProps) {
  const hasCreditValue =
    editCreditUsd.trim() !== '' && editCreditUsd.trim() !== '0' && editCreditUsd.trim() !== '0.00';
  const hasTrialValue = editTrialEnds.trim() !== '';

  return (
    <div className="space-y-9">
      {/* ==================== 1. SUBSCRIPTION & AI PLAN (Locked: Split) ==================== */}
      <div id="user-subscription-plan" className="space-y-4 scroll-mt-4">
        <h2 className={SECTION_HEADING_CLS}>Subscription &amp; AI Plan</h2>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-stretch">
          <div className={`${CARD_CLS} lg:col-span-5 p-7 flex flex-col justify-between gap-5`}>
            <div>
              <div className="text-[15.5px] font-bold text-zinc-300">Subscription</div>
              <div className="flex items-baseline justify-between gap-3 mt-1">
                <span className="text-[34px] font-extrabold tracking-[-0.025em] text-white leading-none">
                  {TIER_SHORT[editTier].name}
                </span>
                <span className="text-[20px] font-bold font-num text-zinc-200">
                  {TIER_SHORT[editTier].price}
                </span>
              </div>
            </div>

            <div className="pt-5 border-t border-white/[0.08]">
              <div className="text-[15.5px] font-bold text-zinc-300">AI Plan</div>
              <div className="flex items-baseline justify-between gap-3 mt-1">
                <span className="text-[30px] font-extrabold tracking-[-0.025em] text-emerald-400 leading-none">
                  {shortPlanLabel(editProfile)}
                </span>
                <span className="text-[17px] font-bold text-zinc-200">
                  {AI_PROFILE_HINT[editProfile]}
                </span>
              </div>
            </div>
          </div>

          <div className={`${CARD_CLS} lg:col-span-7 p-7 flex flex-col justify-center gap-6`}>
            <div className="space-y-2.5">
              <label htmlFor="user-sub-tier" className="block text-[17.5px] font-extrabold text-white">
                Subscription Plan
              </label>
              <AdminDropdown
                id="user-sub-tier"
                ariaLabel="Subscription Plan"
                value={editTier}
                onChange={v => setEditTier(v as SubscriptionTier)}
                fullWidth
                roundedClass="rounded-xl"
                options={(Object.keys(TIER_LABELS) as SubscriptionTier[]).map(k => ({
                  value: k,
                  label: TIER_LABELS[k],
                }))}
              />
            </div>

            <div className="space-y-2.5">
              <label htmlFor="user-edit-profile" className="block text-[17.5px] font-extrabold text-white">
                AI Plan
              </label>
              <AdminDropdown
                id="user-edit-profile"
                ariaLabel="AI Plan"
                value={editProfile}
                onChange={v => setEditProfile(v as AiProfileId)}
                fullWidth
                roundedClass="rounded-xl"
                options={AI_PROFILE_IDS.map(id => ({
                  value: id,
                  label: aiPlanOptionLabel(id),
                }))}
              />
            </div>
          </div>
        </div>
      </div>

      {/* ==================== 2. CREDITS & TRIAL (Locked: Bar) ==================== */}
      <div className="space-y-4">
        <h2 className={SECTION_HEADING_CLS}>Credits &amp; Trial</h2>

        <div className={`${CARD_CLS} grid grid-cols-1 lg:grid-cols-2 divide-y lg:divide-y-0 lg:divide-x divide-white/[0.09]`}>
          <div className="p-7 space-y-4">
            <div className="flex items-baseline justify-between gap-2">
              <label htmlFor="user-bonus-credit" className="text-[18px] font-extrabold text-white">
                Bonus Credit
              </label>
              <span
                className={`text-[30px] font-bold font-num leading-none ${
                  parsedCreditMicro > 0 ? 'text-emerald-400' : 'text-zinc-200'
                }`}
              >
                {formatCompactMoney(parsedCreditMicro)}
              </span>
            </div>
            <div className="flex h-14 rounded-xl border border-white/[0.16] bg-[#000000] divide-x divide-white/[0.10] overflow-hidden focus-within:border-white/55">
              <div className="relative flex-1 min-w-0 flex items-center">
                <span className="pointer-events-none absolute left-4 font-num text-[20px] font-bold text-zinc-300">
                  $
                </span>
                <input
                  id="user-bonus-credit"
                  type="text"
                  inputMode="decimal"
                  value={editCreditUsd}
                  onChange={e => setEditCreditUsd(e.target.value)}
                  placeholder="0.00"
                  className="w-full h-full bg-transparent pl-9 pr-3 font-num text-[22px] font-bold text-white placeholder:text-zinc-400 focus:outline-none"
                />
              </div>
              {[1, 5, 10].map(amt => (
                <button
                  key={amt}
                  type="button"
                  onClick={() => nudgeCreditUsd(amt)}
                  className="px-4 text-[16px] font-bold font-num text-zinc-100 hover:bg-white/[0.08] hover:text-white transition-colors cursor-pointer shrink-0"
                >
                  +${amt}
                </button>
              ))}
            </div>
            {hasCreditValue && (
              <button
                type="button"
                onClick={() => setEditCreditUsd('')}
                className="text-[15.5px] font-extrabold text-red-400 hover:text-red-300 cursor-pointer"
              >
                Clear credit
              </button>
            )}
          </div>

          <div className="p-7 space-y-4">
            <div className="flex items-baseline justify-between gap-2">
              <label htmlFor="user-trial-date" className="text-[18px] font-extrabold text-white">
                Trial End Date
              </label>
              <span
                className={`text-[24px] font-bold font-num leading-none ${
                  hasTrialValue ? 'text-amber-400' : 'text-zinc-300'
                }`}
              >
                {hasTrialValue ? formatTrialDate(editTrialEnds) : 'None'}
              </span>
            </div>
            <div className="flex h-14 rounded-xl border border-white/[0.16] bg-[#000000] divide-x divide-white/[0.10] overflow-hidden focus-within:border-white/55">
              <input
                id="user-trial-date"
                type="date"
                value={editTrialEnds}
                onChange={e => setEditTrialEnds(e.target.value)}
                style={{ colorScheme: 'dark' }}
                className="flex-1 min-w-0 h-full bg-transparent px-3.5 font-num text-[17.5px] font-bold text-white focus:outline-none"
              />
              {[7, 14, 30].map(days => (
                <button
                  key={days}
                  type="button"
                  onClick={() => setEditTrialEnds(prev => addDaysToIsoDate(prev || null, days))}
                  className="px-3.5 text-[16px] font-bold font-num text-zinc-100 hover:bg-white/[0.08] hover:text-white transition-colors cursor-pointer shrink-0"
                >
                  +{days}d
                </button>
              ))}
            </div>
            {hasTrialValue && (
              <button
                type="button"
                onClick={() => setEditTrialEnds('')}
                className="text-[15.5px] font-extrabold text-red-400 hover:text-red-300 cursor-pointer"
              >
                End trial
              </button>
            )}
          </div>
        </div>
      </div>

      {/* ==================== 3. USAGE LIMITS (Locked: Bar) ==================== */}
      <div id="user-usage-limits" className="space-y-4 scroll-mt-4">
        <h2 className={SECTION_HEADING_CLS}>Usage Limits</h2>

        <div className={`${CARD_CLS} grid grid-cols-1 lg:grid-cols-2 divide-y lg:divide-y-0 lg:divide-x divide-white/[0.09]`}>
          <div className="p-7 space-y-4">
            <div className="flex items-baseline justify-between gap-2">
              <label htmlFor="user-edit-cap" className="text-[18px] font-extrabold text-white">
                Monthly AI Limit
              </label>
              <span className={`text-[28px] font-bold font-num leading-none ${capStatusMeta.cls}`}>
                {capStatusMeta.label}
              </span>
            </div>
            <div className="flex h-14 rounded-xl border border-white/[0.16] bg-[#000000] divide-x divide-white/[0.10] overflow-hidden focus-within:border-white/55">
              <div className="relative flex-1 min-w-0 flex items-center">
                <span className="pointer-events-none absolute left-4 font-num text-[20px] font-bold text-zinc-300">
                  $
                </span>
                <input
                  id="user-edit-cap"
                  type="text"
                  inputMode="decimal"
                  value={editCapUsd}
                  onChange={e => setEditCapUsd(e.target.value)}
                  placeholder="Unlimited"
                  className="w-full h-full bg-transparent pl-9 pr-3 font-num text-[22px] font-bold text-white placeholder:text-zinc-400 focus:outline-none"
                />
              </div>
              <button
                type="button"
                onClick={() => setEditCapUsd('')}
                className={`px-4 text-[15.5px] font-extrabold transition-colors cursor-pointer shrink-0 ${
                  editCapUsd.trim() === ''
                    ? 'bg-emerald-500/20 text-emerald-300'
                    : 'text-zinc-200 hover:bg-white/[0.08] hover:text-white'
                }`}
              >
                Unlimited
              </button>
              <button
                type="button"
                onClick={() => setEditCapUsd('0.00')}
                className={`px-4 text-[15.5px] font-extrabold transition-colors cursor-pointer shrink-0 ${
                  editCapUsd.trim() === '0.00' || editCapUsd.trim() === '0'
                    ? 'bg-red-500/25 text-red-300'
                    : 'text-red-400 hover:bg-red-500/15'
                }`}
              >
                Block
              </button>
            </div>
          </div>

          <div className="p-7 space-y-4">
            <div className="flex items-baseline justify-between gap-2">
              <label htmlFor="user-daily-queries" className="text-[18px] font-extrabold text-white">
                Daily Question Limit
              </label>
              <span className={`text-[28px] font-bold font-num leading-none ${dailyStatusMeta.cls}`}>
                {dailyStatusMeta.label}
              </span>
            </div>
            <div className="flex h-14 rounded-xl border border-white/[0.16] bg-[#000000] divide-x divide-white/[0.10] overflow-hidden focus-within:border-white/55">
              <input
                id="user-daily-queries"
                type="text"
                inputMode="numeric"
                value={editDailyLimitText}
                onChange={e => setEditDailyLimitText(e.target.value.replace(/[^\d]/g, ''))}
                placeholder="Unlimited"
                className="flex-1 min-w-0 h-full bg-transparent px-4 font-num text-[22px] font-bold text-white placeholder:text-zinc-400 focus:outline-none"
              />
              <button
                type="button"
                onClick={() => setEditDailyLimitText('')}
                className={`px-4 text-[15.5px] font-extrabold transition-colors cursor-pointer shrink-0 ${
                  editDailyLimitText.trim() === ''
                    ? 'bg-emerald-500/20 text-emerald-300'
                    : 'text-zinc-200 hover:bg-white/[0.08] hover:text-white'
                }`}
              >
                Unlimited
              </button>
              <button
                type="button"
                onClick={() => setEditDailyLimitText('0')}
                className={`px-4 text-[15.5px] font-extrabold transition-colors cursor-pointer shrink-0 ${
                  editDailyLimitText.trim() === '0'
                    ? 'bg-red-500/25 text-red-300'
                    : 'text-red-400 hover:bg-red-500/15'
                }`}
              >
                Block
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* ==================== 4. ACCESS (Locked: Cards) ==================== */}
      <div className="space-y-4">
        <h2 className={SECTION_HEADING_CLS}>Access</h2>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
          <div className={`${CARD_CLS} p-7 flex flex-col justify-between gap-5`}>
            <div className="space-y-1.5">
              <div className="text-[17.5px] font-bold text-zinc-200">AI Access</div>
              <div
                className={`text-[34px] font-extrabold tracking-[-0.025em] leading-none ${
                  editAiPaused ? 'text-amber-400' : 'text-emerald-400'
                }`}
              >
                {editAiPaused ? 'AI Off' : 'Enabled'}
              </div>
            </div>
            <div className="grid grid-cols-2 rounded-xl border border-white/[0.15] bg-[#000000] p-1 gap-1">
              <button
                type="button"
                onClick={() => setEditAiPaused(false)}
                className={`py-2.5 rounded-lg text-[16px] font-extrabold transition-colors cursor-pointer ${
                  !editAiPaused ? 'bg-emerald-500/20 text-emerald-300' : 'text-zinc-300 hover:text-white'
                }`}
              >
                Enabled
              </button>
              <button
                type="button"
                onClick={() => setEditAiPaused(true)}
                className={`py-2.5 rounded-lg text-[16px] font-extrabold transition-colors cursor-pointer ${
                  editAiPaused ? 'bg-amber-500/25 text-amber-300' : 'text-zinc-300 hover:text-white'
                }`}
              >
                AI Off
              </button>
            </div>
          </div>

          <div className={`${CARD_CLS} p-7 flex flex-col justify-between gap-5`}>
            <div className="space-y-1.5">
              <div className="text-[17.5px] font-bold text-zinc-200">Early Access</div>
              <div
                className={`text-[34px] font-extrabold tracking-[-0.025em] leading-none ${
                  editBetaAccess ? 'text-emerald-400' : 'text-zinc-200'
                }`}
              >
                {editBetaAccess ? 'Beta On' : 'Standard'}
              </div>
            </div>
            <div className="grid grid-cols-2 rounded-xl border border-white/[0.15] bg-[#000000] p-1 gap-1">
              <button
                type="button"
                onClick={() => setEditBetaAccess(true)}
                className={`py-2.5 rounded-lg text-[16px] font-extrabold transition-colors cursor-pointer ${
                  editBetaAccess ? 'bg-emerald-500/20 text-emerald-300' : 'text-zinc-300 hover:text-white'
                }`}
              >
                Enabled
              </button>
              <button
                type="button"
                onClick={() => setEditBetaAccess(false)}
                className={`py-2.5 rounded-lg text-[16px] font-extrabold transition-colors cursor-pointer ${
                  !editBetaAccess ? 'bg-white/[0.14] text-white' : 'text-zinc-300 hover:text-white'
                }`}
              >
                Off
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
