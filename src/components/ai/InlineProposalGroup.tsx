'use client';

import { useState } from 'react';
import {
  AlertTriangle,
  Check,
  ListTree,
  RotateCw,
  Square,
  X,
} from 'lucide-react';
import type { InlineActionProposal } from '@/lib/workspace/assistant';
import { LatexMath, RichMathText } from '../common/LatexMath';
import { FOCUS_RING } from '../common/uiTokens';
import {
  buildProposalDisplayFields,
  extractDateParts,
  formatActionKindLabel,
  formatActionKindShortTag,
  formatBatchItemMeta,
  formatDifficultyMeta,
  formatDueDateShort,
  formatDurationLabel,
  formatPriorityMeta,
  formatRelativeDayLabel,
  formatSessionKindLabel,
  resolveProposalAccentColor,
  resolveProposalSubject,
  type ProposalSubjectRef,
} from './proposalDisplay';

export type ProposalOutcome = 'confirmed' | 'cancelled' | 'expired';

interface InlineProposalGroupProps {
  readonly groupKey: string;
  readonly proposals: readonly InlineActionProposal[];
  readonly warnings?: readonly string[];
  readonly subjects: readonly ProposalSubjectRef[];
  readonly busyProposalId: string | null;
  readonly busyBatchKey: string | null;
  readonly busyDecision?: 'confirm' | 'cancel' | null;
  readonly proposalOutcomeById: Readonly<Record<string, ProposalOutcome>>;
  readonly proposalErrorById: Readonly<Record<string, string>>;
  readonly onDecision: (proposal: InlineActionProposal, decision: 'confirm' | 'cancel') => void;
  readonly onBatchDecision: (
    groupKey: string,
    proposals: readonly InlineActionProposal[],
    decision: 'confirm' | 'cancel',
  ) => void;
}

function StatusLabel({ outcome }: { readonly outcome?: ProposalOutcome }) {
  if (outcome === 'confirmed') {
    return (
      <span className="inline-flex items-center gap-1.5 text-[14px] font-bold text-emerald-400 shrink-0">
        <Check className="w-4 h-4 stroke-[2.5]" aria-hidden="true" />
        Applied
      </span>
    );
  }
  if (outcome === 'cancelled' || outcome === 'expired') {
    return (
      <span className="text-[14px] font-semibold text-zinc-500 shrink-0">
        {outcome === 'cancelled' ? 'Cancelled' : 'Expired'}
      </span>
    );
  }
  return <span className="text-[14px] font-bold text-amber-300 shrink-0">Pending</span>;
}

function DecisionButtons({
  outcome,
  isBusy,
  isLocked,
  busyDecision,
  confirmLabel = 'Confirm',
  compact = false,
  onConfirm,
  onCancel,
}: {
  readonly outcome?: ProposalOutcome;
  readonly isBusy: boolean;
  readonly isLocked: boolean;
  readonly busyDecision: 'confirm' | 'cancel' | null;
  readonly confirmLabel?: string;
  readonly compact?: boolean;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}) {
  if (outcome) return <StatusLabel outcome={outcome} />;
  return (
    <div className="flex items-center gap-2.5 shrink-0">
      <button
        type="button"
        disabled={isLocked}
        onClick={onConfirm}
        className={`${compact ? 'h-10 px-4 text-[14px]' : 'h-11 px-5 text-[14.5px]'} rounded-full bg-white hover:bg-zinc-200 text-black font-bold inline-flex items-center gap-1.5 transition-colors disabled:opacity-50 cursor-pointer ${FOCUS_RING}`}
      >
        <Check className="w-4 h-4 stroke-[2.5]" aria-hidden="true" />
        <span>{isBusy && busyDecision === 'confirm' ? 'Applying…' : confirmLabel}</span>
      </button>
      <button
        type="button"
        disabled={isLocked}
        onClick={onCancel}
        className={`${compact ? 'h-10 px-3.5 text-[14px]' : 'h-11 px-4 text-[14.5px]'} rounded-full border border-white/[0.16] bg-black hover:bg-white/[0.06] text-zinc-200 hover:text-white font-semibold transition-colors disabled:opacity-50 cursor-pointer ${FOCUS_RING}`}
      >
        {isBusy && busyDecision === 'cancel' ? 'Cancelling…' : 'Cancel'}
      </button>
    </div>
  );
}

function getProposalTitle(prop: InlineActionProposal): string {
  const p = prop.payload;
  if (prop.actionKind === 'create_subject' && typeof p.name === 'string' && p.name.trim()) {
    return p.name.trim();
  }
  if (prop.actionKind === 'create_flashcard' && typeof p.front === 'string' && p.front.trim()) {
    return p.front.trim();
  }
  if (typeof p.title === 'string' && p.title.trim()) {
    return p.title.trim();
  }
  if (typeof p.parentTitle === 'string' && p.parentTitle.trim()) {
    return p.parentTitle.trim();
  }
  return prop.summary?.trim() || formatActionKindLabel(prop.actionKind);
}

function FlashcardInteractiveCard({
  prop,
  subjects,
  outcome,
  isBusy,
  isLocked,
  busyDecision,
  inlineError,
  onConfirm,
  onCancel,
}: {
  readonly prop: InlineActionProposal;
  readonly subjects: readonly ProposalSubjectRef[];
  readonly outcome?: ProposalOutcome;
  readonly isBusy: boolean;
  readonly isLocked: boolean;
  readonly busyDecision: 'confirm' | 'cancel' | null;
  readonly inlineError?: string;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}) {
  const [flipped, setFlipped] = useState(false);
  const front = typeof prop.payload.front === 'string' ? prop.payload.front.trim() : getProposalTitle(prop);
  const back = typeof prop.payload.back === 'string' ? prop.payload.back.trim() : '';
  const formula = typeof prop.payload.formula === 'string' ? prop.payload.formula.trim() : '';
  const subj = resolveProposalSubject(prop.payload, subjects);
  const chapterNumber = typeof prop.payload.chapterNumber === 'number' ? prop.payload.chapterNumber : null;
  const footerLabel = [
    subj.name,
    chapterNumber !== null ? `Ch. ${chapterNumber}` : null,
  ].filter(Boolean).join(' · ');

  return (
    <div className="space-y-4">
      <button
        type="button"
        onClick={() => setFlipped((f) => !f)}
        aria-pressed={flipped}
        className={`w-full text-left rounded-2xl border border-white/[0.18] bg-[#050507] hover:border-white/35 p-6 sm:p-7 min-h-[200px] flex flex-col justify-between transition-colors cursor-pointer ${FOCUS_RING}`}
      >
        <div className="flex items-center justify-between gap-3">
          <span className="text-[13.5px] font-bold uppercase tracking-[0.08em] text-violet-400">
            {flipped ? 'Back · Answer' : 'Front · Question'}
          </span>
          <span className="inline-flex items-center gap-1.5 text-[13.5px] font-semibold text-zinc-400">
            <RotateCw className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Click to flip</span>
          </span>
        </div>

        <div className="py-5">
          {flipped ? (
            <div className="space-y-3 text-center">
              {formula && (
                <div className="text-[19px] overflow-x-auto">
                  <LatexMath math={formula} displayMode />
                </div>
              )}
              {back && (
                <p dir="auto" className="text-[16.5px] text-zinc-200 leading-relaxed whitespace-pre-wrap">
                  <RichMathText text={back} />
                </p>
              )}
              {!formula && !back && (
                <p className="text-[16px] text-zinc-400">No back answer specified.</p>
              )}
            </div>
          ) : (
            <p dir="auto" className="text-[20px] sm:text-[21px] font-extrabold text-white text-center leading-snug whitespace-pre-wrap">
              <RichMathText text={front} />
            </p>
          )}
        </div>

        <div className="flex items-center justify-between gap-3">
          <span
            className="text-[14px] font-semibold"
            style={subj.color ? { color: subj.color } : undefined}
          >
            {footerLabel || 'Flashcard'}
          </span>
          {outcome && <StatusLabel outcome={outcome} />}
        </div>
      </button>

      {inlineError && (
        <p role="alert" className="text-[14px] font-semibold text-red-300 bg-red-500/[0.10] border border-red-500/35 rounded-xl px-4 py-2.5">
          {inlineError}
        </p>
      )}

      {!outcome && (
        <div className="flex justify-end">
          <DecisionButtons
            outcome={outcome}
            isBusy={isBusy}
            isLocked={isLocked}
            busyDecision={busyDecision}
            confirmLabel="Save Flashcard"
            onConfirm={onConfirm}
            onCancel={onCancel}
          />
        </div>
      )}
    </div>
  );
}

export function InlineProposalGroup({
  groupKey,
  proposals,
  warnings,
  subjects,
  busyProposalId,
  busyBatchKey,
  busyDecision = null,
  proposalOutcomeById,
  proposalErrorById,
  onDecision,
  onBatchDecision,
}: InlineProposalGroupProps) {
  if (proposals.length === 0) return null;

  const pendingProposals = proposals.filter((p) => {
    const outcome = proposalOutcomeById[p.proposalId];
    return !outcome && p.status === 'pending';
  });
  const isLocked = busyProposalId !== null || busyBatchKey !== null;
  const isThisBatchBusy = busyBatchKey === groupKey;

  const warningsBanner =
    warnings && warnings.length > 0 ? (
      <div className="rounded-xl border border-amber-400/35 bg-amber-400/[0.06] px-5 py-3.5 text-[15px] text-amber-200 flex items-start gap-2.5">
        <AlertTriangle className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" aria-hidden="true" />
        <div className="space-y-1">
          {warnings.map((w, idx) => (
            <p key={idx}>{w}</p>
          ))}
        </div>
      </div>
    ) : null;

  // MULTI-ACTION BATCH → Chosen "Unified Queue"
  if (proposals.length > 1) {
    return (
      <div className="mt-5 space-y-3">
        {warningsBanner}
        <div className="rounded-2xl border border-white/[0.15] bg-[#050507] overflow-hidden">
          <div className="px-6 py-4 bg-black border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-3">
            <span className="text-[16px] font-bold text-white font-space tabular-nums">
              {pendingProposals.length > 0
                ? `${pendingProposals.length} ${pendingProposals.length === 1 ? 'action' : 'actions'} ready to apply`
                : 'All actions handled'}
            </span>
            {pendingProposals.length > 1 && (
              <DecisionButtons
                isBusy={isThisBatchBusy}
                isLocked={isLocked}
                busyDecision={busyDecision}
                confirmLabel={`Confirm All (${pendingProposals.length})`}
                compact
                onConfirm={() => onBatchDecision(groupKey, pendingProposals, 'confirm')}
                onCancel={() => onBatchDecision(groupKey, pendingProposals, 'cancel')}
              />
            )}
          </div>

          <div className="divide-y divide-white/[0.08]">
            {proposals.map((prop) => {
              const outcome =
                proposalOutcomeById[prop.proposalId] ??
                (prop.status !== 'pending' ? (prop.status as ProposalOutcome) : undefined);
              const isItemBusy = busyProposalId === prop.proposalId || isThisBatchBusy;
              const inlineError = proposalErrorById[prop.proposalId];
              const title = getProposalTitle(prop);
              const kindTag = formatActionKindShortTag(prop.actionKind);
              const meta = formatBatchItemMeta(prop.actionKind, prop.payload, subjects);
              const { color: kindColor } = resolveProposalAccentColor(prop.actionKind, prop.payload, subjects);

              return (
                <div key={prop.proposalId} className="px-6 py-4 space-y-2">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-baseline gap-2.5 min-w-0">
                        <span
                          className="text-[13px] font-bold uppercase tracking-[0.07em] shrink-0"
                          style={{ color: kindColor }}
                        >
                          {kindTag}
                        </span>
                        <span className="text-[17px] font-bold text-white truncate">
                          {title}
                        </span>
                      </div>
                      {meta && (
                        <p className="text-[15px] text-zinc-300 font-space tabular-nums truncate">
                          {meta}
                        </p>
                      )}
                    </div>

                    {!outcome ? (
                      <div className="flex items-center gap-2 shrink-0 self-end sm:self-center">
                        <button
                          type="button"
                          disabled={isLocked}
                          onClick={() => onDecision(prop, 'confirm')}
                          className={`h-9 px-4 rounded-full bg-white hover:bg-zinc-200 text-black text-[13.5px] font-bold transition-colors disabled:opacity-50 cursor-pointer ${FOCUS_RING}`}
                        >
                          {isItemBusy && busyDecision === 'confirm' ? 'Applying…' : 'Confirm'}
                        </button>
                        <button
                          type="button"
                          disabled={isLocked}
                          onClick={() => onDecision(prop, 'cancel')}
                          aria-label={`Cancel ${title}`}
                          className={`w-9 h-9 rounded-full border border-white/[0.15] text-zinc-300 hover:text-white hover:bg-white/[0.06] flex items-center justify-center transition-colors disabled:opacity-50 cursor-pointer ${FOCUS_RING}`}
                        >
                          <X className="w-4 h-4" aria-hidden="true" />
                        </button>
                      </div>
                    ) : (
                      <StatusLabel outcome={outcome} />
                    )}
                  </div>

                  {inlineError && (
                    <p role="alert" className="text-[13.5px] font-semibold text-red-300">
                      {inlineError}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    );
  }

  // SINGLE PROPOSAL → Purpose-built chosen variant per action kind
  const prop = proposals[0]!;
  const outcome =
    proposalOutcomeById[prop.proposalId] ??
    (prop.status !== 'pending' ? (prop.status as ProposalOutcome) : undefined);
  const isItemBusy = busyProposalId === prop.proposalId || isThisBatchBusy;
  const inlineError = proposalErrorById[prop.proposalId];
  const tz = typeof prop.payload.timeZone === 'string' ? prop.payload.timeZone : undefined;
  const subj = resolveProposalSubject(prop.payload, subjects);
  const { color: accentColor } = resolveProposalAccentColor(prop.actionKind, prop.payload, subjects);
  const title = getProposalTitle(prop);
  const onConfirm = () => onDecision(prop, 'confirm');
  const onCancel = () => onDecision(prop, 'cancel');

  const errorBlock = inlineError ? (
    <p
      role="alert"
      className="text-[14px] font-semibold text-red-300 bg-red-500/[0.10] border border-red-500/35 rounded-xl px-4 py-2.5"
    >
      {inlineError}
    </p>
  ) : null;

  // 1. NEW EXAM → Chosen "Calendar Row"
  if (prop.actionKind === 'create_exam') {
    const start = extractDateParts(prop.payload.startsAt, tz);
    const end = extractDateParts(prop.payload.endsAt, tz);
    const timeRange = start ? (end ? `${start.time} – ${end.time}` : start.time) : null;
    const room = typeof prop.payload.room === 'string' ? prop.payload.room.trim() : '';
    const subline = [timeRange, room].filter(Boolean).join(' · ');

    return (
      <div className="mt-5 space-y-3">
        {warningsBanner}
        <div className="rounded-2xl border border-white/[0.15] bg-[#050507] overflow-hidden flex flex-col sm:flex-row sm:items-stretch">
          <div className="sm:w-[112px] bg-black sm:border-r border-b sm:border-b-0 border-white/[0.08] py-4 px-5 flex sm:flex-col items-center justify-center gap-2 sm:gap-0.5 shrink-0">
            <span className="text-[13px] font-bold uppercase tracking-[0.1em] text-rose-400">
              {start ? start.month : 'EXAM'}
            </span>
            <span className="text-[28px] font-space font-extrabold text-white leading-none tabular-nums">
              {start ? start.day : '—'}
            </span>
            {start && <span className="text-[13px] text-zinc-400">{start.weekday}</span>}
          </div>
          <div className="flex-1 p-5 sm:px-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="space-y-1 min-w-0">
              <span
                className="block text-[14.5px] font-semibold"
                style={{ color: subj.color ?? '#FB7185' }}
              >
                {subj.name ?? 'Exam'}
              </span>
              <h3 className="text-[20px] font-extrabold text-white leading-snug break-words">
                {title}
              </h3>
              {subline && (
                <p className="text-[15.5px] font-space text-zinc-300 tabular-nums">
                  {subline}
                </p>
              )}
            </div>
            <DecisionButtons
              outcome={outcome}
              isBusy={isItemBusy}
              isLocked={isLocked}
              busyDecision={busyDecision}
              onConfirm={onConfirm}
              onCancel={onCancel}
            />
          </div>
        </div>
        {errorBlock}
      </div>
    );
  }

  // 2. STUDY SESSION → Chosen "Timeline"
  if (prop.actionKind === 'create_session') {
    const start = extractDateParts(prop.payload.startsAt, tz);
    const dur = formatDurationLabel(prop.payload.startsAt, prop.payload.endsAt);
    const dayLabel = formatRelativeDayLabel(prop.payload.startsAt, tz);
    const sessionKind = formatSessionKindLabel(prop.payload.kind);
    const room = typeof prop.payload.room === 'string' ? prop.payload.room.trim() : '';
    const leftSub = [dur, dayLabel].filter(Boolean).join(' · ');
    const topMeta = [subj.name, sessionKind, room].filter(Boolean).join(' · ');

    return (
      <div className="mt-5 space-y-3">
        {warningsBanner}
        <div className="rounded-2xl border border-white/[0.15] bg-[#050507] p-6 flex flex-col sm:flex-row sm:items-center gap-5">
          <div className="sm:w-[132px] shrink-0 sm:border-r sm:border-white/[0.10] sm:pr-5">
            <div className="text-[22px] font-space font-extrabold text-white tabular-nums leading-none">
              {start ? start.time : '—'}
            </div>
            {leftSub && (
              <div className="text-[14px] text-zinc-400 font-space mt-1.5">
                {leftSub}
              </div>
            )}
          </div>
          <div className="flex-1 min-w-0 space-y-1">
            <div
              className="text-[14.5px] font-semibold"
              style={{ color: subj.color ?? accentColor }}
            >
              {topMeta || 'Study Session'}
            </div>
            <h3 className="text-[20px] font-extrabold text-white leading-snug break-words">
              {title}
            </h3>
          </div>
          <DecisionButtons
            outcome={outcome}
            isBusy={isItemBusy}
            isLocked={isLocked}
            busyDecision={busyDecision}
            onConfirm={onConfirm}
            onCancel={onCancel}
          />
        </div>
        {errorBlock}
      </div>
    );
  }

  // 3. NEW TASK / REFINE TASK → Chosen "Checklist Row"
  if (prop.actionKind === 'create_task' || prop.actionKind === 'refine_task') {
    const description =
      typeof prop.payload.description === 'string' ? prop.payload.description.trim() : '';
    const due = formatDueDateShort(prop.payload.dueDate);
    const prio = formatPriorityMeta(prop.payload.priority);
    const confirmLabel = prop.actionKind === 'refine_task' ? 'Update Task' : 'Add Task';

    return (
      <div className="mt-5 space-y-3">
        {warningsBanner}
        <div className="rounded-2xl border border-white/[0.15] bg-[#050507] p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-5">
          <div className="flex items-start gap-4 min-w-0">
            <Square className="w-5 h-5 text-zinc-400 mt-1 shrink-0" aria-hidden="true" />
            <div className="space-y-1.5 min-w-0">
              <h3 className="text-[20px] font-extrabold text-white leading-snug break-words">
                {title}
              </h3>
              {description && (
                <p className="text-[15.5px] text-zinc-300 leading-relaxed break-words">
                  {description}
                </p>
              )}
              {(subj.name || due || prio) && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[14.5px] pt-0.5">
                  {subj.name && (
                    <span className="font-semibold" style={{ color: subj.color ?? accentColor }}>
                      {subj.name}
                    </span>
                  )}
                  {subj.name && (due || prio) && <span className="text-zinc-600">·</span>}
                  {due && <span className="font-space font-semibold text-white">Due {due}</span>}
                  {due && prio && <span className="text-zinc-600">·</span>}
                  {prio && <span className={`font-bold ${prio.className}`}>{prio.label}</span>}
                </div>
              )}
            </div>
          </div>
          <DecisionButtons
            outcome={outcome}
            isBusy={isItemBusy}
            isLocked={isLocked}
            busyDecision={busyDecision}
            confirmLabel={confirmLabel}
            onConfirm={onConfirm}
            onCancel={onCancel}
          />
        </div>
        {errorBlock}
      </div>
    );
  }

  // 4. BREAK DOWN TASK → Chosen "Numbered Plan"
  if (prop.actionKind === 'decompose_task') {
    const rawSubtasks = Array.isArray(prop.payload.subtasks) ? prop.payload.subtasks : [];
    const steps = rawSubtasks
      .map((item) => {
        if (!item || typeof item !== 'object') return null;
        const rec = item as Record<string, unknown>;
        const stepTitle = typeof rec.title === 'string' ? rec.title.trim() : '';
        if (!stepTitle) return null;
        return {
          title: stepTitle,
          due: formatDueDateShort(rec.dueDate ?? rec.due_date),
        };
      })
      .filter((s): s is { title: string; due: string | null } => s !== null);

    return (
      <div className="mt-5 space-y-3">
        {warningsBanner}
        <div className="rounded-2xl border border-white/[0.15] bg-[#050507] p-6 space-y-5">
          <div className="flex items-center justify-between gap-3">
            <div>
              <span className="inline-flex items-center gap-2 text-[13.5px] font-bold uppercase tracking-[0.07em] text-emerald-400">
                <ListTree className="w-4 h-4" aria-hidden="true" />
                Task Breakdown · {steps.length} {steps.length === 1 ? 'step' : 'steps'}
              </span>
              <h3 className="text-[20px] font-extrabold text-white mt-1 break-words">
                {title}
              </h3>
            </div>
            <StatusLabel outcome={outcome} />
          </div>

          {steps.length > 0 && (
            <ol className="divide-y divide-white/[0.08]">
              {steps.map((s, idx) => (
                <li key={idx} className="py-3.5 flex items-baseline justify-between gap-4">
                  <div className="flex items-baseline gap-3.5 min-w-0">
                    <span className="text-[14px] font-space font-bold text-zinc-400 tabular-nums shrink-0">
                      {String(idx + 1).padStart(2, '0')}
                    </span>
                    <span className="text-[16.5px] font-semibold text-white break-words">
                      {s.title}
                    </span>
                  </div>
                  {s.due && (
                    <span className="text-[14px] font-space text-zinc-400 tabular-nums shrink-0">
                      {s.due}
                    </span>
                  )}
                </li>
              ))}
            </ol>
          )}

          {errorBlock}

          {!outcome && (
            <div className="pt-1 flex justify-end">
              <DecisionButtons
                outcome={outcome}
                isBusy={isItemBusy}
                isLocked={isLocked}
                busyDecision={busyDecision}
                confirmLabel={steps.length > 0 ? `Add ${steps.length} Subtasks` : 'Confirm'}
                onConfirm={onConfirm}
                onCancel={onCancel}
              />
            </div>
          )}
        </div>
      </div>
    );
  }

  // 5. NEW SUBJECT → Chosen "Coeff Block"
  if (prop.actionKind === 'create_subject') {
    const coeff =
      prop.payload.coefficient !== undefined && prop.payload.coefficient !== null
        ? String(prop.payload.coefficient)
        : '1';
    const professor =
      typeof prop.payload.professor === 'string' ? prop.payload.professor.trim() : '';

    return (
      <div className="mt-5 space-y-3">
        {warningsBanner}
        <div className="rounded-2xl border border-white/[0.15] bg-[#050507] overflow-hidden flex flex-col sm:flex-row sm:items-stretch">
          <div className="sm:w-[104px] bg-black sm:border-r border-b sm:border-b-0 border-white/[0.08] py-4 px-5 flex sm:flex-col items-center justify-center gap-2 sm:gap-0.5 shrink-0">
            <span
              className="text-[12.5px] font-bold uppercase tracking-[0.1em]"
              style={{ color: accentColor }}
            >
              COEFF
            </span>
            <span className="text-[28px] font-space font-extrabold text-white leading-none tabular-nums">
              {coeff}
            </span>
          </div>
          <div className="flex-1 p-5 sm:px-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="space-y-1 min-w-0">
              <span
                className="block text-[13.5px] font-bold uppercase tracking-[0.07em]"
                style={{ color: accentColor }}
              >
                New Subject
              </span>
              <h3 className="text-[20px] font-extrabold text-white leading-snug break-words">
                {title}
              </h3>
              {professor && <p className="text-[15.5px] text-zinc-300">{professor}</p>}
            </div>
            <DecisionButtons
              outcome={outcome}
              isBusy={isItemBusy}
              isLocked={isLocked}
              busyDecision={busyDecision}
              confirmLabel="Add Subject"
              onConfirm={onConfirm}
              onCancel={onCancel}
            />
          </div>
        </div>
        {errorBlock}
      </div>
    );
  }

  // 6. NEW CHAPTER → Chosen "Syllabus Row"
  if (prop.actionKind === 'create_chapter') {
    const chNum =
      typeof prop.payload.number === 'number'
        ? `Ch. ${String(prop.payload.number).padStart(2, '0')}`
        : 'Ch. —';
    const diff = formatDifficultyMeta(prop.payload.difficulty);

    return (
      <div className="mt-5 space-y-3">
        {warningsBanner}
        <div className="rounded-2xl border border-white/[0.15] bg-[#050507] p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-5">
          <div className="flex items-baseline gap-4 min-w-0">
            <span className="text-[20px] font-space font-extrabold text-zinc-400 tabular-nums shrink-0">
              {chNum}
            </span>
            <div className="space-y-1 min-w-0">
              <h3 className="text-[20px] font-extrabold text-white leading-snug break-words">
                {title}
              </h3>
              {(subj.name || diff) && (
                <p className="text-[15.5px] font-semibold">
                  {subj.name && (
                    <span style={{ color: subj.color ?? accentColor }}>{subj.name}</span>
                  )}
                  {subj.name && diff && <span className="text-zinc-600 mx-2">·</span>}
                  {diff && <span className={diff.className}>{diff.label}</span>}
                </p>
              )}
            </div>
          </div>
          <DecisionButtons
            outcome={outcome}
            isBusy={isItemBusy}
            isLocked={isLocked}
            busyDecision={busyDecision}
            confirmLabel="Add Chapter"
            onConfirm={onConfirm}
            onCancel={onCancel}
          />
        </div>
        {errorBlock}
      </div>
    );
  }

  // 7. FLASHCARD → Chosen "Interactive Flip"
  if (prop.actionKind === 'create_flashcard') {
    return (
      <div className="mt-5 space-y-3">
        {warningsBanner}
        <FlashcardInteractiveCard
          prop={prop}
          subjects={subjects}
          outcome={outcome}
          isBusy={isItemBusy}
          isLocked={isLocked}
          busyDecision={busyDecision}
          inlineError={inlineError}
          onConfirm={onConfirm}
          onCancel={onCancel}
        />
      </div>
    );
  }

  // Fallback for any future action kind
  const fields = buildProposalDisplayFields(prop.actionKind, prop.payload, subjects);
  return (
    <div className="mt-5 space-y-3">
      {warningsBanner}
      <div className="rounded-2xl border border-white/[0.15] bg-[#050507] p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-5">
        <div className="space-y-1.5 min-w-0">
          <span
            className="text-[13.5px] font-bold uppercase tracking-[0.07em]"
            style={{ color: accentColor }}
          >
            {formatActionKindLabel(prop.actionKind)}
          </span>
          <h3 className="text-[20px] font-extrabold text-white break-words">{title}</h3>
          {fields.length > 0 && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[15px] text-zinc-300">
              {fields.slice(0, 4).map((f) => (
                <span key={f.key}>
                  <span className="text-zinc-400">{f.label}: </span>
                  <span className="font-semibold text-white">{f.value}</span>
                </span>
              ))}
            </div>
          )}
        </div>
        <DecisionButtons
          outcome={outcome}
          isBusy={isItemBusy}
          isLocked={isLocked}
          busyDecision={busyDecision}
          onConfirm={onConfirm}
          onCancel={onCancel}
        />
      </div>
      {errorBlock}
    </div>
  );
}
