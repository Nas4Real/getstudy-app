'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  ArrowUpRight,
  Calendar,
  Check,
  CheckSquare,
  FileText,
  Layers,
  Sparkles,
  X,
} from 'lucide-react';
import type { ProactiveCoachOffer, ProactiveMutationOffer } from '@/lib/ai/proactive-study-coach';
import { FOCUS_RING } from '../common/uiTokens';

interface ProactiveOfferCardProps {
  readonly offer: ProactiveCoachOffer;
  readonly onWorkspaceMutated?: (actionKind: string) => void;
  readonly onNotify?: (message: string, kind?: 'info' | 'error') => void;
}

type CardState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'busy'; readonly op: 'accept' | 'dismiss' | 'disable' }
  | { readonly phase: 'accepted'; readonly message: string }
  | { readonly phase: 'dismissed'; readonly disabledAll: boolean }
  | { readonly phase: 'error'; readonly message: string };

export function ProactiveOfferCard({
  offer: initialOffer,
  onWorkspaceMutated,
  onNotify,
}: ProactiveOfferCardProps) {
  const router = useRouter();
  const [activeOffer, setActiveOffer] = useState<ProactiveCoachOffer>(initialOffer);
  const [includeAttachment, setIncludeAttachment] = useState(true);
  const [conflictBanner, setConflictBanner] = useState<string | null>(null);
  const [state, setState] = useState<CardState>({ phase: 'idle' });

  if (state.phase === 'dismissed') {
    return (
      <div
        role="status"
        aria-live="polite"
        className="rounded-xl border border-white/[0.08] bg-black/70 px-4 py-2.5 text-[13.5px] text-zinc-400 flex items-center justify-between gap-2"
      >
        <span>
          {state.disabledAll
            ? 'Study suggestions paused. You can re-enable them anytime in Memory settings.'
            : 'Suggestion dismissed.'}
        </span>
      </div>
    );
  }

  async function handleAccept(mutOffer: ProactiveMutationOffer) {
    if (state.phase === 'busy' || state.phase === 'accepted') return;
    setState({ phase: 'busy', op: 'accept' });
    setConflictBanner(null);

    try {
      const res = await fetch('/api/assistant/proactive/accept', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({
          offerId: mutOffer.offerId,
          includeAttachment,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        receipt?: {
          actionKind?: string;
          attachmentStatus?: string;
          createdSubtaskIds?: string[];
        };
        error?: { code?: string };
        alternativeOffer?: ProactiveMutationOffer | null;
      };

      if (res.status === 409 && body.error?.code === 'slot_conflict') {
        if (body.alternativeOffer && body.alternativeOffer.kind === 'mutation') {
          setActiveOffer(body.alternativeOffer);
          setConflictBanner('That slot was just taken — here is the next open time:');
          setState({ phase: 'idle' });
          return;
        }
        setState({
          phase: 'error',
          message: 'That time slot is no longer available. Ask for another time if you still want to schedule it.',
        });
        return;
      }

      if (!res.ok) {
        const code = body.error?.code;
        const msg =
          code === 'offer_expired'
            ? 'This suggestion expired. Send a new message if you still want to schedule it.'
            : code === 'duplicate_exam_same_day'
              ? 'An exam for this subject is already on your calendar for that day.'
              : code === 'subtask_limit_exceeded'
                ? 'This task already reached the maximum number of checklist steps.'
                : code === 'target_task_unavailable'
                  ? 'That task is already completed or no longer exists.'
                  : code === 'busy_retry'
                    ? 'Your calendar was updating. Please try clicking again.'
                    : 'Could not complete this suggestion right now.';
        setState({ phase: 'error', message: msg });
        onNotify?.(msg, 'error');
        return;
      }

      const attStatus = body.receipt?.attachmentStatus;
      const stepCount = Array.isArray(body.receipt?.createdSubtaskIds)
        ? body.receipt.createdSubtaskIds.length
        : 0;
      let doneMsg = 'Added to your workspace.';
      if (mutOffer.actionKind === 'create_session' || mutOffer.actionKind === 'create_exam') {
        doneMsg =
          attStatus === 'attached'
            ? 'Scheduled on your calendar with PDF attached.'
            : attStatus === 'skipped_changed'
              ? 'Scheduled on your calendar (PDF changed or was removed, so it was skipped).'
              : 'Scheduled on your calendar.';
      } else if (mutOffer.actionKind === 'add_task_subtasks') {
        doneMsg = `Added ${stepCount || 3} linked checklist step(s) to your task.`;
      } else if (mutOffer.actionKind === 'create_task_with_subtasks') {
        doneMsg = `Created task with ${stepCount || 3} linked checklist step(s).`;
      }

      setState({ phase: 'accepted', message: doneMsg });
      onWorkspaceMutated?.(mutOffer.actionKind);
      onNotify?.(doneMsg, 'info');
    } catch {
      const msg = 'Connection interrupted. Try clicking again — duplicates are prevented automatically.';
      setState({ phase: 'error', message: msg });
      onNotify?.(msg, 'error');
    }
  }

  async function handleDismiss(disableAll: boolean) {
    if (state.phase === 'busy') return;
    setState({ phase: 'busy', op: disableAll ? 'disable' : 'dismiss' });
    try {
      const res = await fetch('/api/assistant/proactive/dismiss', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify(
          activeOffer.kind === 'mutation'
            ? { offerId: activeOffer.offerId, disableAll }
            : { navigationId: activeOffer.navigationId, disableAll },
        ),
      });
      if (disableAll && !res.ok) {
        const msg = 'Could not pause suggestions right now. Please try again.';
        setState({ phase: 'error', message: msg });
        onNotify?.(msg, 'error');
        return;
      }
    } catch {
      if (disableAll) {
        const msg = 'Could not pause suggestions right now. Please try again.';
        setState({ phase: 'error', message: msg });
        onNotify?.(msg, 'error');
        return;
      }
    }
    setState({ phase: 'dismissed', disabledAll: disableAll });
    if (disableAll) {
      onNotify?.('Proactive suggestions paused.', 'info');
    }
  }

  const Icon =
    activeOffer.kind === 'navigation'
      ? Layers
      : activeOffer.actionKind === 'add_task_subtasks' || activeOffer.actionKind === 'create_task_with_subtasks'
        ? CheckSquare
        : Calendar;

  const isBusy = state.phase === 'busy';

  return (
    <section
      aria-label="Study suggestion"
      data-testid="proactive-offer-card"
      data-offer-kind={activeOffer.kind}
      className="rounded-2xl border border-white/[0.12] bg-[#050507] p-4 sm:p-5 space-y-3.5"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0">
          <div className="w-9 h-9 rounded-xl bg-white/[0.06] border border-white/[0.10] flex items-center justify-center shrink-0 mt-0.5">
            <Icon className="w-4 h-4 text-sky-400" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-[11.5px] font-bold uppercase tracking-[0.08em] text-zinc-400">
              <Sparkles className="w-3 h-3 text-sky-400" aria-hidden="true" />
              <span>Suggestion</span>
            </div>
            <h3 className="text-[15.5px] font-bold text-white leading-snug mt-0.5 break-words">
              {activeOffer.title}
            </h3>
            <p className="text-[14px] text-zinc-300 mt-0.5 break-words">
              {activeOffer.subtitle}
            </p>
          </div>
        </div>
        {state.phase !== 'accepted' && (
          <button
            type="button"
            disabled={isBusy}
            onClick={() => void handleDismiss(false)}
            aria-label="Dismiss suggestion"
            className={`w-9 h-9 rounded-lg text-zinc-400 hover:text-white hover:bg-white/[0.08] flex items-center justify-center shrink-0 transition-colors cursor-pointer disabled:opacity-40 ${FOCUS_RING}`}
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        )}
      </div>

      {conflictBanner && (
        <div
          role="status"
          aria-live="polite"
          className="rounded-xl border border-amber-400/30 bg-amber-400/[0.08] px-3.5 py-2 text-[13.5px] text-amber-200"
        >
          {conflictBanner}
        </div>
      )}

      {activeOffer.kind === 'mutation' && activeOffer.details.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {activeOffer.details.map((detail, idx) => (
            <span
              key={idx}
              className="text-[12.5px] font-medium text-zinc-300 bg-white/[0.05] border border-white/[0.10] rounded-lg px-2.5 py-1"
            >
              {detail}
            </span>
          ))}
        </div>
      )}

      {activeOffer.kind === 'mutation' && activeOffer.steps && activeOffer.steps.length > 0 && (
        <ul className="space-y-1.5 pl-1">
          {activeOffer.steps.map((step, idx) => (
            <li key={idx} className="flex items-start gap-2.5 text-[14px] text-zinc-200">
              <span className="w-4 h-4 rounded border border-white/[0.22] mt-0.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 break-words">{step}</span>
            </li>
          ))}
        </ul>
      )}

      {activeOffer.kind === 'mutation' && activeOffer.attachmentPreview && state.phase !== 'accepted' && (
        <label className="flex items-center gap-2.5 rounded-xl border border-white/[0.10] bg-black px-3.5 py-2.5 text-[13.5px] text-zinc-200 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={includeAttachment}
            disabled={isBusy}
            onChange={(e) => setIncludeAttachment(e.target.checked)}
            className="w-4 h-4 rounded border-white/30 bg-black accent-sky-400 shrink-0"
          />
          <FileText className="w-4 h-4 text-sky-400 shrink-0" aria-hidden="true" />
          <span className="min-w-0 truncate">
            Attach <strong className="font-semibold text-white">{activeOffer.attachmentPreview.fileName}</strong>
          </span>
        </label>
      )}

      {state.phase === 'error' && (
        <div
          role="alert"
          aria-live="polite"
          className="rounded-xl border border-red-500/30 bg-red-500/10 px-3.5 py-2.5 text-[13.5px] text-red-200"
        >
          {state.message}
        </div>
      )}

      {state.phase === 'accepted' ? (
        <div
          role="status"
          aria-live="polite"
          data-testid="proactive-offer-confirmed"
          className="flex items-center gap-2 text-[14px] font-semibold text-emerald-400 pt-1"
        >
          <Check className="w-4 h-4 stroke-[2.5] shrink-0" aria-hidden="true" />
          <span>{state.message}</span>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2.5 pt-1">
          <div className="flex flex-wrap items-center gap-2">
            {activeOffer.kind === 'mutation' ? (
              <button
                type="button"
                disabled={isBusy}
                data-testid="proactive-offer-accept"
                onClick={() => void handleAccept(activeOffer)}
                className={`min-h-[44px] px-4 rounded-xl bg-white text-black hover:bg-zinc-200 font-bold text-[14px] inline-flex items-center gap-2 transition-colors cursor-pointer disabled:opacity-50 ${FOCUS_RING}`}
              >
                <span>{isBusy && state.op === 'accept' ? 'Saving…' : activeOffer.primaryCtaLabel}</span>
              </button>
            ) : (
              <button
                type="button"
                disabled={isBusy}
                data-testid="proactive-offer-navigate"
                onClick={() => router.push(activeOffer.targetHref)}
                className={`min-h-[44px] px-4 rounded-xl bg-white text-black hover:bg-zinc-200 font-bold text-[14px] inline-flex items-center gap-2 transition-colors cursor-pointer disabled:opacity-50 ${FOCUS_RING}`}
              >
                <span>{activeOffer.primaryCtaLabel}</span>
                <ArrowUpRight className="w-4 h-4" aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              disabled={isBusy}
              data-testid="proactive-offer-dismiss"
              onClick={() => void handleDismiss(false)}
              className={`min-h-[44px] px-3.5 rounded-xl border border-white/[0.14] bg-black hover:bg-white/[0.08] text-zinc-200 font-semibold text-[13.5px] transition-colors cursor-pointer disabled:opacity-50 ${FOCUS_RING}`}
            >
              Not now
            </button>
          </div>
          <button
            type="button"
            disabled={isBusy}
            data-testid="proactive-offer-disable"
            onClick={() => void handleDismiss(true)}
            className={`text-[12.5px] font-medium text-zinc-400 hover:text-zinc-200 underline underline-offset-4 py-2 cursor-pointer disabled:opacity-50 ${FOCUS_RING}`}
          >
            Pause suggestions
          </button>
        </div>
      )}
    </section>
  );
}
