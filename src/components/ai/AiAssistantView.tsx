'use client';

// Presentation imported from Desktop/web/src/components/ai/AiAssistantView.tsx.
// Only live workspace actions are connected. No showcase chats or simulated replies.
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUpRight,
  BookOpen,
  Calendar,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  FileText,
  Flag,
  History,
  Plus,
  SlidersHorizontal,
} from 'lucide-react';
import {
  deriveV83VerificationLabelFromSummary,
  formatScopedVerificationLabel,
  formatTutorBlockPlainText,
  getV83VerificationBadgeInfo,
} from '@/lib/ai/tutor-types';
import {
  formatV83RunProgressLabel,
  isV83RunInFlight,
  V83ConversationRunGuard,
  type V83StudentRunSnapshot,
} from '@/lib/ai/v83-run-recovery';
import { shouldInheritConversationDocument } from '@/lib/ai/page-reference';
import {
  ASK_WIRE_LIMITS,
  buildBoundedAskHistory,
  createImmutableRetryPayload,
  createTransientStreamGuard,
  formatProgressStageLabel,
  reconcileComposerSourceWithWorkingSet,
  resolveComposerWorkingSetAction,
  resolveRetryScope,
  type ImmutableAskRetryPayload,
  type TransientStreamGuard,
} from '@/lib/ai/ask-client-contract';
import type {
  AskSkillOverride,
  Citation,
  InlineActionProposal,
  SuggestedMemoryChip,
} from '@/lib/workspace/assistant';
import { browserSupabase } from '@/lib/supabase/client';
import {
  readDocumentsIndexStatus,
  resolveAttachmentUiStatus,
  retryDocumentIndex,
  type AttachmentUiStatusPresentation,
} from '@/lib/workspace/documents';
import { shiftDate, workspaceToday, zonedDateTimeToIso } from '@/lib/workspace/dates';
import { FOCUS_RING } from '../common/uiTokens';
import { NotificationBell } from '../notifications/NotificationBell';
import { LatexMath, RichMathText, RichTutorMarkdown } from '../common/LatexMath';
import { formatFormulaUnitsForRichText } from '../common/rich-text-scanner';
import { useWorkspace } from '../workspace/WorkspaceContext';
import { useChats, type Message, type Source } from './ChatProvider';
import { AiChatComposer, type AiChatComposerHandle } from './AiChatComposer';
import { AiHistorySidebar } from './AiHistorySidebar';
import { ask, openCitation } from './ask';
import { InlineProposalGroup, type ProposalOutcome } from './InlineProposalGroup';
import { InlinePracticeDrill } from './InlinePracticeDrill';
import { ProactiveOfferCard } from './ProactiveOfferCard';
import {
  StemPlotBlock,
  StemTableBlock,
  StemVariationTableBlock,
} from './StemVisualBlocks';
import {
  formatDueDateShort,
  formatProposalConfirmError,
  resolveSafeHexColor,
  type ProposalSubjectRef,
} from './proposalDisplay';

const SourcePicker = lazy(() => import('./SourcePicker').then(m => ({ default: m.SourcePicker })));
const TutorMemoryDrawer = lazy(() => import('./TutorMemoryDrawer').then(m => ({ default: m.TutorMemoryDrawer })));

const STARTER_PROMPTS = [
  {
    prompt: "What's on my schedule this week?",
    Icon: Calendar,
  },
  {
    prompt: 'Summarize the key formulas from my latest chapter',
    Icon: BookOpen,
  },
  {
    prompt: 'Schedule a 90-minute revision session tonight',
    Icon: Clock,
  },
] as const;

function time() {
  return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function parseSnapshotRailMeta(meta?: string | null): {
  readonly top: string;
  readonly bottom: string;
  readonly urgent: boolean;
} {
  const raw = (meta ?? '').trim();
  if (!raw) return { top: 'ITEM', bottom: '—', urgent: false };

  const overdueMatch = /^Overdue\s*·\s*(.+)$/i.exec(raw);
  if (overdueMatch) {
    return {
      top: 'OVERDUE',
      bottom: formatDueDateShort(overdueMatch[1]) ?? overdueMatch[1]!.trim(),
      urgent: true,
    };
  }

  const dueMatch = /^Due\s+(.+)$/i.exec(raw);
  if (dueMatch) {
    return {
      top: 'DUE',
      bottom: formatDueDateShort(dueMatch[1]) ?? dueMatch[1]!.trim(),
      urgent: false,
    };
  }

  if (/^pdf$/i.test(raw)) {
    return { top: 'LIBRARY', bottom: 'PDF', urgent: false };
  }

  if (/no due date/i.test(raw)) {
    return { top: 'TASK', bottom: 'Anytime', urgent: false };
  }

  const timeMatch = /(\d{1,2}:\d{2}(?:\s*[AP]M)?)/i.exec(raw);
  if (timeMatch) {
    const timeStr = timeMatch[1]!.trim();
    const datePart = raw
      .replace(timeMatch[0], '')
      .replace(/^[A-Za-zÀ-ÿ]{2,4}\.?,?\s+/, '')
      .replace(/[·,]+$/g, '')
      .replace(/^\s*[·,]+\s*/, '')
      .trim();
    return {
      top: (datePart || 'TODAY').toUpperCase(),
      bottom: timeStr,
      urgent: false,
    };
  }

  return { top: 'SCHEDULE', bottom: raw, urgent: false };
}

function splitSnapshotSubtitle(
  subtitle: string | null | undefined,
  subjects: readonly ProposalSubjectRef[],
): {
  readonly lead: string | null;
  readonly leadColor: string | null;
  readonly tail: string | null;
} {
  const raw = (subtitle ?? '').trim();
  if (!raw) return { lead: null, leadColor: null, tail: null };
  const parts = raw.split('·').map((p) => p.trim()).filter(Boolean);
  const first = parts[0] ?? '';
  const tail = parts.length > 1 ? parts.slice(1).join(' · ') : null;
  const matched = subjects.find((s) => s.name.toLowerCase() === first.toLowerCase());
  return {
    lead: first || null,
    leadColor: resolveSafeHexColor(matched?.color),
    tail,
  };
}

function snapshotBadgeClass(badge?: string | null): string {
  const b = (badge ?? '').trim().toLowerCase();
  if (b === 'exam' || b === 'high' || b === 'failed') return 'text-rose-400';
  if (b === 'revision' || b === 'indexing') return 'text-sky-400';
  if (b === 'pending') return 'text-amber-400';
  if (b === 'class' || b === 'task' || b === 'ready') return 'text-emerald-400';
  return 'text-zinc-400';
}

function resolveRetryButtonMeta(msg: Message) {
  const disp = msg.retryDisposition ?? (msg.retryPayload ? 'uncertain_replay' : 'proven_unbilled');
  const isUncertainReplay = disp === 'uncertain_replay' && Boolean(msg.retryPayload);
  const isBilledNewAttempt =
    disp === 'billed_explicit_new_attempt' || disp === 'billed_unrecoverable_new_attempt';
  const label =
    disp === 'billed_unrecoverable_new_attempt'
      ? 'Generate new answer'
      : disp === 'billed_explicit_new_attempt'
        ? 'Try a new answer'
        : isUncertainReplay
          ? 'Check / Retry'
          : 'Retry';
  return { disp, isUncertainReplay, isBilledNewAttempt, label };
}

export function AiAssistantView() {
  const { notify, subjects, zone, invalidateCache, refreshReminders, refreshSubjects } = useWorkspace();
  const {
    conversations,
    setConversations,
    activeConvId,
    setActiveConvId,
    proposalOutcomeById,
    setProposalOutcomeById,
  } = useChats();
  const [isHistorySidebarOpen, setIsHistorySidebarOpen] = useState(false);
  const [isMemoryDrawerOpen, setIsMemoryDrawerOpen] = useState(false);
  const [skillOverrideByConv, setSkillOverrideByConv] = useState<Readonly<Record<string, AskSkillOverride>>>({});
  const skillOverride: AskSkillOverride = skillOverrideByConv[activeConvId || '__new__'] ?? 'auto';
  const setSkillOverride = useCallback(
    (next: AskSkillOverride) => {
      const convKey = activeConvId || '__new__';
      setSkillOverrideByConv((prev) => ({ ...prev, [convKey]: next }));
    },
    [activeConvId],
  );
  const [busyProposalId, setBusyProposalId] = useState<string | null>(null);
  const [busyBatchKey, setBusyBatchKey] = useState<string | null>(null);
  const [busyDecision, setBusyDecision] = useState<'confirm' | 'cancel' | null>(null);
  const [draftingForMsgId, setDraftingForMsgId] = useState<string | null>(null);
  const [proposalErrorById, setProposalErrorById] = useState<Readonly<Record<string, string>>>({});
  const [pendingRestoredProposals, setPendingRestoredProposals] = useState<InlineActionProposal[]>([]);
  const [pendingStripExpanded, setPendingStripExpanded] = useState(false);
  const [expandedExcerptsByMsgId, setExpandedExcerptsByMsgId] = useState<Readonly<Record<string, boolean>>>({});
  const [memoryChipStateById, setMemoryChipStateById] = useState<Readonly<Record<string, 'saved' | 'dismissed' | 'undone'>>>({});
  const [picker, setPicker] = useState<Source['kind'] | 'upload'>();
  const [draftSource, setDraftSource] = useState<Source>();
  const [attachedStatusState, setAttachedStatusState] = useState<{
    readonly sourceId: string;
    readonly presentation: AttachmentUiStatusPresentation;
  } | null>(null);
  const [statusPollNonce, setStatusPollNonce] = useState(0);
  const [retryingAttachment, setRetryingAttachment] = useState(false);
  const [copiedMessageId, setCopiedMessageId] = useState('');
  const [reportingMessageId, setReportingMessageId] = useState<string | null>(null);
  const [reportText, setReportText] = useState('');
  const [reportedIds, setReportedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [submittingReport, setSubmittingReport] = useState(false);
  const [isThinking, setIsThinking] = useState(false);
  const [transientStream, setTransientStream] = useState<{
    readonly conversationId: string;
    readonly stage: string | null;
    readonly citations: readonly Citation[];
  } | null>(null);
  const proposalActionInFlightRef = useRef(false);
  const postAnswerDraftInFlightRef = useRef(false);
  const request = useRef<AbortController | null>(null);
  const activeConvIdRef = useRef(activeConvId);
  const explicitDetachForConvRef = useRef<string | null>(null);
  const explicitAttachForConvRef = useRef<{ readonly convId: string | null; readonly sourceKey: string } | null>(null);
  const streamGuardRef = useRef<TransientStreamGuard<Citation> | null>(null);
  const [v83Guard] = useState(() => new V83ConversationRunGuard());
  const [activeV83Run, setActiveV83Run] = useState<V83StudentRunSnapshot | null>(null);
  const [cancellingV83RunId, setCancellingV83RunId] = useState<string | null>(null);
  useEffect(() => {
    activeConvIdRef.current = activeConvId;
  }, [activeConvId]);
  const copiedTimerRef = useRef<number | null>(null);
  const composerRef = useRef<AiChatComposerHandle>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const active = conversations.find(item => item.id === activeConvId);
  const activeId = active?.id;
  const visibleMessages = active?.messages ?? [];
  const isStarterState = !active;
  const source = active ? active.source : draftSource;
  const attachedDocId = source?.kind === 'document' ? source.id : null;
  const attachedStatus =
    attachedDocId && attachedStatusState?.sourceId === attachedDocId
      ? attachedStatusState.presentation
      : null;

  useEffect(() => {
    if (!attachedDocId) return;
    let activeEffect = true;
    let timerId: number | null = null;

    async function refreshAttachedStatus() {
      try {
        const map = await readDocumentsIndexStatus(browserSupabase(), [attachedDocId!]);
        if (!activeEffect) return;
        const row = map[attachedDocId!];
        const presentation = resolveAttachmentUiStatus(row, { checked: true });
        setAttachedStatusState({ sourceId: attachedDocId!, presentation });
        if (!presentation.isTerminal) {
          timerId = window.setTimeout(() => {
            if (activeEffect) void refreshAttachedStatus();
          }, 4000);
        }
      } catch {
        if (!activeEffect) return;
        const presentation = resolveAttachmentUiStatus(null, { lookupError: true });
        setAttachedStatusState({ sourceId: attachedDocId!, presentation });
        timerId = window.setTimeout(() => {
          if (activeEffect) void refreshAttachedStatus();
        }, 8000);
      }
    }

    void refreshAttachedStatus();
    const onVisibility = () => {
      if (document.visibilityState === 'visible' && activeEffect) {
        if (timerId !== null) window.clearTimeout(timerId);
        void refreshAttachedStatus();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      activeEffect = false;
      if (timerId !== null) window.clearTimeout(timerId);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [attachedDocId, statusPollNonce]);

  // Cross-tab / cross-device durable V8.3 run recovery strictly fenced to activeId.
  // Gated behind explicit V8.3 feature flag so idle conversations do not poll when V8.3 workflows are inactive (PR 1).
  useEffect(() => {
    const captured = v83Guard.selectConversation(activeId ?? null);
    if (!activeId || process.env.NEXT_PUBLIC_GETSTUDY_V83_ENABLED !== 'true') return;

    let activeEffect = true;
    let pollTimer: number | null = null;
    const controller = new AbortController();

    async function recoverConversationRuns() {
      try {
        const res = await fetch(
          `/api/assistant/v83-runs?conversationId=${encodeURIComponent(activeId!)}`,
          { cache: 'no-store', signal: controller.signal },
        );
        if (!activeEffect) return;
        if (!res.ok) {
          setActiveV83Run(null);
          return;
        }
        const body = (await res.json()) as { runs?: V83StudentRunSnapshot[] };
        const accepted = v83Guard.acceptRuns(captured, Array.isArray(body.runs) ? body.runs : []);
        if (!accepted || !activeEffect) return;
        const latestInFlight = accepted.find((r) => isV83RunInFlight(r.studentVisibleState)) ?? null;
        setActiveV83Run(latestInFlight);
        if (latestInFlight) {
          pollTimer = window.setTimeout(() => {
            if (activeEffect) void recoverConversationRuns();
          }, 4000);
        }
      } catch {
        if (activeEffect && !controller.signal.aborted) {
          setActiveV83Run(null);
        }
      }
    }

    void recoverConversationRuns();
    const onVisibility = () => {
      if (document.visibilityState === 'visible' && activeEffect) {
        if (pollTimer !== null) window.clearTimeout(pollTimer);
        void recoverConversationRuns();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      activeEffect = false;
      controller.abort();
      if (pollTimer !== null) window.clearTimeout(pollTimer);
      document.removeEventListener('visibilitychange', onVisibility);
      setActiveV83Run(null);
    };
  }, [activeId, v83Guard]);

  async function handleCancelV83Run(runId: string) {
    if (!runId || cancellingV83RunId) return;
    setCancellingV83RunId(runId);
    try {
      const res = await fetch(`/api/assistant/v83-runs/${encodeURIComponent(runId)}/cancel`, {
        method: 'POST',
        cache: 'no-store',
      });
      if (!res.ok) {
        notify('Could not cancel run right now.', 'error');
        return;
      }
      const data = (await res.json().catch(() => ({}))) as {
        cancelled?: boolean;
        alreadyPublished?: boolean;
      };
      setActiveV83Run((prev) => (prev && prev.runId === runId ? null : prev));
      if (data.alreadyPublished) {
        notify('Answer was already completed and published.');
      } else if (data.cancelled) {
        notify('Verification run cancelled.');
      } else {
        notify('Verification run already finished.');
      }
    } catch {
      notify('Could not cancel run right now.', 'error');
    } finally {
      setCancellingV83RunId(null);
    }
  }

  async function handleRetryAttachment() {
    if (!attachedDocId || retryingAttachment) return;
    setRetryingAttachment(true);
    try {
      const result = await retryDocumentIndex(browserSupabase(), attachedDocId);
      if (result.ok) {
        setAttachedStatusState({
          sourceId: attachedDocId,
          presentation: resolveAttachmentUiStatus({
            status: 'queued',
            attemptCount: 0,
            canRetry: false,
            retriesRemaining: result.retriesRemaining,
          }),
        });
        setStatusPollNonce((n) => n + 1);
        notify('Document re-queued for indexing');
      } else {
        notify(
          result.error === 'retry_limit_reached'
            ? 'Indexing retry limit reached for this file.'
            : 'Could not restart indexing right now.',
          'error',
        );
      }
    } catch {
      notify('Could not restart indexing right now.', 'error');
    } finally {
      setRetryingAttachment(false);
    }
  }

  const visibleThreadProposalIds = new Set<string>();
  for (const m of visibleMessages) {
    if (m.actionProposal?.proposalId) visibleThreadProposalIds.add(m.actionProposal.proposalId);
    if (m.actionProposals) {
      for (const p of m.actionProposals) visibleThreadProposalIds.add(p.proposalId);
    }
  }

  const unshownPendingProposals = pendingRestoredProposals.filter(
    (p) =>
      p.status === 'pending' &&
      !proposalOutcomeById[p.proposalId] &&
      !visibleThreadProposalIds.has(p.proposalId),
  );

  const clearActiveStreamGuard = useCallback((reason?: string) => {
    streamGuardRef.current?.clear(reason);
    streamGuardRef.current = null;
    setTransientStream(null);
  }, []);

  useEffect(() => () => {
    request.current?.abort();
    request.current = null;
    streamGuardRef.current?.clear('unmount');
    streamGuardRef.current = null;
    if (copiedTimerRef.current !== null) {
      window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = null;
    }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/assistant/proposals?limit=10', { method: 'GET', cache: 'no-store', signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) return;
        const json = (await res.json()) as { items?: InlineActionProposal[]; proposals?: InlineActionProposal[] };
        const rows = Array.isArray(json.items) ? json.items : Array.isArray(json.proposals) ? json.proposals : [];
        setPendingRestoredProposals(rows.filter((p) => p.status === 'pending'));
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ block: 'nearest' });
  }, [activeConvId, visibleMessages.length, isThinking]);

  function selectSource(next?: Source) {
    if (next) {
      explicitDetachForConvRef.current = null;
      explicitAttachForConvRef.current = {
        convId: active?.id ?? null,
        sourceKey: `${next.kind}:${next.id}`,
      };
    } else {
      explicitAttachForConvRef.current = null;
      if (active?.id) {
        explicitDetachForConvRef.current = active.id;
      }
    }
    if (!active) setDraftSource(next);
    else setConversations(list => list.map(c => c.id === active.id ? { ...c, source: next } : c));
  }

  function selectChat(id: string) {
    request.current?.abort();
    request.current = null;
    clearActiveStreamGuard('conversation_switched');
    setIsThinking(false);
    composerRef.current?.clear();
    setDraftSource(undefined);
    explicitAttachForConvRef.current = null;
    explicitDetachForConvRef.current = null;
    activeConvIdRef.current = id;
    setActiveConvId(id);
    setIsHistorySidebarOpen(false);
  }

  function handleCreateNewChat() { selectChat(''); }

  function handleDeleteConversation(id: string) {
    const targetIndex = conversations.findIndex((chat) => chat.id === id);
    const targetChat = targetIndex >= 0 ? conversations[targetIndex] : null;
    if (id === activeConvId) selectChat('');
    setConversations(list => list.filter(chat => chat.id !== id));
    if (targetChat) {
      notify('Conversation deleted', {
        kind: 'delete',
        subtitle: targetChat.title,
        undo: {
          restoredMessage: 'Conversation restored',
          onUndo: () => {
            setConversations((list) => {
              if (list.some((c) => c.id === targetChat.id)) return list;
              const next = [...list];
              next.splice(Math.min(targetIndex, next.length), 0, targetChat);
              return next;
            });
          },
        },
      });
    }
  }

  async function handleSubmitFeedback(msg: Message) {
    if (submittingReport) return;
    const summary = reportText.trim() || `Issue reported on AI reply (${msg.question?.slice(0, 80) ?? 'response'})`;
    setSubmittingReport(true);
    try {
      const res = await fetch('/api/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({
          kind: 'thumbs_down',
          summary: summary.slice(0, 240),
          detail: msg.question ? `Question: ${msg.question.slice(0, 300)}` : '',
        }),
      });
      if (res.ok) {
        setReportedIds((prev) => new Set(prev).add(msg.id));
        setReportingMessageId(null);
        setReportText('');
        notify('Feedback sent to review queue.');
      } else {
        notify('Could not send feedback right now.', 'error');
      }
    } catch {
      notify('Could not send feedback right now.', 'error');
    } finally {
      setSubmittingReport(false);
    }
  }

  async function handleCopyMessage(msg: Message) {
    try {
      const generatedLines = msg.generation?.mode === 'generated'
        ? msg.generation.blocks.length > 0
          ? msg.generation.blocks.map((block) => {
              if (block.type === 'text_block') return block.text;
              if (block.type === 'formula_block') return block.units ? `${block.latex} (${block.units})` : block.latex;
              if (block.type === 'steps_block') return block.steps.map((s, i) => `${i + 1}. ${s}`).join('\n');
              if (block.type === 'callout_block') return `${block.title}: ${block.text}`;
              return formatTutorBlockPlainText(block);
            })
          : msg.generation.abstentionReason
            ? [msg.generation.abstentionReason]
            : []
        : [];
      const excerpts = msg.citations?.map(c => {
        const before = c.continuations?.filter(k => k.position === 'before').map(k => k.excerpt) ?? [];
        const after = c.continuations?.filter(k => k.position === 'after').map(k => k.excerpt) ?? [];
        return c.title + ' · p. ' + c.page + '\n' + [...before, c.excerpt, ...after].join('\n');
      }) ?? [];
      const headerText = msg.generation?.mode === 'generated' ? '' : msg.text;
      await navigator.clipboard.writeText([headerText, ...generatedLines, ...excerpts].filter(Boolean).join('\n\n'));
      setCopiedMessageId(msg.id);
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => {
        copiedTimerRef.current = null;
        setCopiedMessageId(id => id === msg.id ? '' : id);
      }, 2000);
    } catch { notify('Copy unavailable. Select the passage to copy it manually.', 'error'); }
  }

  function markProposalState(proposalId: string, nextState: ProposalOutcome) {
    setProposalOutcomeById((prev) => ({ ...prev, [proposalId]: nextState }));
    setPendingRestoredProposals((prev) => prev.filter((p) => p.proposalId !== proposalId));
    setConversations((list) =>
      list.map((c) => ({
        ...c,
        messages: c.messages.map((m) => {
          let changed = false;
          let nextSingle = m.actionProposal;
          if (nextSingle && nextSingle.proposalId === proposalId && nextSingle.status !== nextState) {
            nextSingle = { ...nextSingle, status: nextState };
            changed = true;
          }
          let nextBatch = m.actionProposals;
          if (nextBatch && nextBatch.some((p) => p.proposalId === proposalId && p.status !== nextState)) {
            nextBatch = nextBatch.map((p) =>
              p.proposalId === proposalId ? { ...p, status: nextState } : p,
            );
            changed = true;
          }
          return changed
            ? {
                ...m,
                actionProposal: nextSingle,
                actionProposals: nextBatch,
                ...(nextState !== 'confirmed' ? { followUpPrompt: undefined } : {}),
              }
            : m;
        }),
      })),
    );
  }

  function flushCachesForActionKinds(appliedKinds: ReadonlySet<string>) {
    if (appliedKinds.size === 0) return;
    const prefixes = new Set<string>();
    let needReminders = false;
    let needSubjects = false;
    for (const kind of appliedKinds) {
      if (kind === 'create_subject') {
        needSubjects = true;
        prefixes.add('dashboard:');
      } else if (kind === 'create_chapter') {
        prefixes.add('curriculum:');
        prefixes.add('dashboard:');
      } else if (kind === 'create_task' || kind === 'refine_task' || kind === 'decompose_task') {
        prefixes.add('tasks:');
        prefixes.add('dashboard:');
        needReminders = true;
      } else if (kind === 'create_session' || kind === 'create_exam') {
        prefixes.add('calendar:');
        prefixes.add('dashboard:');
        needReminders = true;
      } else {
        prefixes.add('flashcards:');
        prefixes.add('dashboard:');
      }
    }
    if (prefixes.size > 0) invalidateCache([...prefixes]);
    if (needSubjects) refreshSubjects();
    if (needReminders) refreshReminders();
  }

  async function executeSingleProposalDecision(
    prop: InlineActionProposal,
    decision: 'confirm' | 'cancel',
  ): Promise<{
    readonly outcome: 'applied' | 'reconciled' | 'failed' | 'abort_batch';
    readonly code?: string;
  }> {
    try {
      const endpoint =
        decision === 'confirm'
          ? `/api/assistant/proposals/${encodeURIComponent(prop.proposalId)}/confirm`
          : `/api/assistant/proposals/${encodeURIComponent(prop.proposalId)}/cancel`;
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify(decision === 'confirm' ? { confirm: true, payloadSha256: prop.payloadSha256 } : {}),
      });
      const json = (await res.json().catch(() => ({}))) as { error?: { code?: string } };
      if (res.ok) {
        const nextState: ProposalOutcome = decision === 'confirm' ? 'confirmed' : 'cancelled';
        markProposalState(prop.proposalId, nextState);
        setProposalErrorById((prev) => {
          if (!(prop.proposalId in prev)) return prev;
          const next = { ...prev };
          delete next[prop.proposalId];
          return next;
        });
        return { outcome: 'applied' };
      }

      const code = json.error?.code ?? '';
      // Reconcile terminal states so stale buttons clear cleanly
      if (res.status === 409 && (code === 'proposal_already_confirmed' || code === 'proposal_cancelled' || code === 'proposal_expired')) {
        const terminal: ProposalOutcome =
          code === 'proposal_already_confirmed'
            ? 'confirmed'
            : code === 'proposal_expired'
              ? 'expired'
              : 'cancelled';
        markProposalState(prop.proposalId, terminal);
        setProposalErrorById((prev) => ({ ...prev, [prop.proposalId]: formatProposalConfirmError(code) }));
        return { outcome: 'reconciled', code };
      }

      const message = formatProposalConfirmError(code);
      setProposalErrorById((prev) => ({ ...prev, [prop.proposalId]: message }));

      // Fatal auth/kill-switch errors must abort any remaining batch immediately
      if (
        res.status === 401 ||
        (res.status === 403 && code === 'account_ai_paused') ||
        (res.status === 503 && code === 'global_ai_disabled')
      ) {
        return { outcome: 'abort_batch', code };
      }
      return { outcome: 'failed', code };
    } catch {
      setProposalErrorById((prev) => ({ ...prev, [prop.proposalId]: 'Could not reach workspace right now.' }));
      return { outcome: 'abort_batch', code: 'network_error' };
    }
  }

  async function runChainedFollowUpPrompt(convId: string, followUpPrompt: string) {
    request.current?.abort();
    const controller = new AbortController();
    const timeoutSignal = AbortSignal.timeout(ASK_WIRE_LIMITS.premiumClientTimeoutMs);
    request.current = controller;
    setIsThinking(true);
    try {
      const snapshot = createImmutableRetryPayload({
        question: followUpPrompt,
        mode: 'auto',
        skillOverride,
        timeZone: zone,
        idempotencyKey: `chain-${crypto.randomUUID()}`,
      });
      const result = await ask(snapshot, {
        userAbortSignal: controller.signal,
        timeoutSignal,
      });
      if (controller.signal.aborted) return;
      const reply: Message = {
        id: crypto.randomUUID(),
        sender: 'assistant',
        timestamp: time(),
        question: followUpPrompt,
        retryPayload: result.retry && result.errorKind ? snapshot : undefined,
        requestIdempotencyKey: result.retry && result.errorKind ? snapshot.idempotencyKey : undefined,
        ...result,
      };
      setConversations((list) =>
        list.map((c) => (c.id === convId ? { ...c, messages: [...c.messages, reply] } : c)),
      );
    } catch {
      // Non-fatal: subject was already created cleanly
    } finally {
      if (request.current === controller) {
        request.current = null;
        setIsThinking(false);
      }
    }
  }

  async function handleInlineProposalDecision(
    prop: InlineActionProposal,
    decision: 'confirm' | 'cancel',
  ) {
    if (proposalActionInFlightRef.current) return;
    proposalActionInFlightRef.current = true;
    setBusyProposalId(prop.proposalId);
    setBusyDecision(decision);
    const appliedKinds = new Set<string>();
    const activeConv = conversations.find((c) => c.id === activeConvId);
    const sourceMsg = activeConv?.messages.find(
      (m) =>
        m.actionProposal?.proposalId === prop.proposalId ||
        m.actionProposals?.some((p) => p.proposalId === prop.proposalId),
    );
    const pendingFollowUp =
      decision === 'confirm' && sourceMsg?.followUpPrompt ? sourceMsg.followUpPrompt : null;

    let shouldRunFollowUp = false;
    try {
      const result = await executeSingleProposalDecision(prop, decision);
      if (result.outcome === 'applied') {
        if (decision === 'confirm') {
          appliedKinds.add(prop.actionKind);
          if (pendingFollowUp && activeConv) {
            shouldRunFollowUp = true;
            setConversations((list) =>
              list.map((c) =>
                c.id === activeConv.id
                  ? {
                      ...c,
                      messages: c.messages.map((m) =>
                        m.id === sourceMsg?.id ? { ...m, followUpPrompt: undefined } : m,
                      ),
                    }
                  : c,
              ),
            );
          }
        }
        notify(decision === 'confirm' ? 'Action applied to your workspace.' : 'Action draft cancelled.');
      } else if (result.outcome !== 'reconciled') {
        notify(formatProposalConfirmError(result.code ?? ''), 'error');
      }
    } finally {
      flushCachesForActionKinds(appliedKinds);
      setBusyProposalId(null);
      setBusyDecision(null);
      proposalActionInFlightRef.current = false;
    }

    if (shouldRunFollowUp && pendingFollowUp && activeConv) {
      await runChainedFollowUpPrompt(activeConv.id, pendingFollowUp);
    }
  }

  async function handleBatchProposalDecision(
    groupKey: string,
    proposals: readonly InlineActionProposal[],
    decision: 'confirm' | 'cancel',
  ) {
    if (proposalActionInFlightRef.current || proposals.length === 0) return;
    proposalActionInFlightRef.current = true;
    setBusyBatchKey(groupKey);
    setBusyDecision(decision);
    const appliedKinds = new Set<string>();
    let appliedCount = 0;
    let failedCount = 0;
    let aborted = false;

    try {
      for (const prop of proposals) {
        const result = await executeSingleProposalDecision(prop, decision);
        if (result.outcome === 'applied') {
          appliedCount += 1;
          if (decision === 'confirm') appliedKinds.add(prop.actionKind);
        } else if (result.outcome === 'abort_batch') {
          aborted = true;
          failedCount += 1;
          break;
        } else if (result.outcome === 'failed') {
          failedCount += 1;
        }
      }
      const total = proposals.length;
      if (decision === 'confirm') {
        if (aborted) {
          notify(`Applied ${appliedCount} of ${total} before stopping.`, 'error');
        } else if (failedCount > 0) {
          notify(`${appliedCount} of ${total} applied, ${failedCount} need attention.`, 'error');
        } else if (appliedCount === 0) {
          notify('No pending actions remained to apply.');
        } else {
          notify(`${appliedCount} action${appliedCount === 1 ? '' : 's'} applied to your workspace.`);
        }
      } else {
        if (failedCount > 0) {
          notify(`Cancelled ${appliedCount} of ${total}.`, 'error');
        } else if (appliedCount === 0) {
          notify('No pending drafts remained to cancel.');
        } else {
          notify(`Cancelled ${appliedCount} pending draft${appliedCount === 1 ? '' : 's'}.`);
        }
      }
    } finally {
      flushCachesForActionKinds(appliedKinds);
      setBusyBatchKey(null);
      setBusyDecision(null);
      proposalActionInFlightRef.current = false;
    }
  }

  async function handlePostAnswerAction(
    msg: Message,
    action: 'flashcard' | 'task' | 'revision',
  ) {
    if (postAnswerDraftInFlightRef.current || draftingForMsgId || !active) return;
    postAnswerDraftInFlightRef.current = true;
    setDraftingForMsgId(`${msg.id}:${action}`);
    try {
      const topic = (msg.question || msg.citations?.[0]?.title || 'Course review').trim().slice(0, 140);
      const summaryExcerpt =
        msg.generation?.mode === 'generated' && msg.generation.blocks.length > 0
          ? msg.generation.blocks
              .map((b) => formatTutorBlockPlainText(b))
              .join(' ')
              .slice(0, 500)
          : (msg.citations?.[0]?.excerpt ?? msg.text).slice(0, 500);
      const formulaBlock =
        msg.generation?.mode === 'generated'
          ? msg.generation.blocks.find((b) => b.type === 'formula_block')
          : undefined;
      const tz = zone || 'UTC';
      const tomorrow = shiftDate(workspaceToday(tz), 'day', 1);
      const firstSubjectId = subjects[0]?.id ?? null;

      let body: Record<string, unknown>;
      if (action === 'flashcard') {
        body = {
          actionKind: 'create_flashcard',
          clientRequestId: `post-fc-${crypto.randomUUID()}`,
          payload: {
            front: topic,
            back: summaryExcerpt || 'Review cited course passage.',
            formula: formulaBlock && formulaBlock.type === 'formula_block' ? formulaBlock.latex : null,
            subjectId: firstSubjectId,
            tags: ['Active Recall'],
            note: msg.citations?.[0] ? `${msg.citations[0].title} · p. ${msg.citations[0].page}` : '',
          },
        };
      } else if (action === 'task') {
        body = {
          actionKind: 'create_task',
          clientRequestId: `post-task-${crypto.randomUUID()}`,
          payload: {
            title: `Practice: ${topic}`.slice(0, 200),
            dueDate: tomorrow,
            priority: 'medium',
            subjectId: firstSubjectId,
            description: msg.citations?.[0] ? `Source: ${msg.citations[0].title} · p. ${msg.citations[0].page}` : null,
          },
        };
      } else {
        if (!firstSubjectId) {
          notify('Add a subject first to schedule a revision session.');
          return;
        }
        const startIso = zonedDateTimeToIso(tomorrow, '15:00:00', tz);
        const endIso = zonedDateTimeToIso(tomorrow, '16:00:00', tz);
        body = {
          actionKind: 'create_session',
          clientRequestId: `post-rev-${crypto.randomUUID()}`,
          payload: {
            title: `Revision: ${topic}`.slice(0, 200),
            kind: 'revision',
            subjectId: firstSubjectId,
            startsAt: startIso,
            endsAt: endIso,
            timeZone: tz,
            room: null,
            description: msg.citations?.[0] ? `Review ${msg.citations[0].title} · p. ${msg.citations[0].page}` : null,
          },
        };
      }

      const res = await fetch('/api/assistant/proposals', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => ({}))) as {
        proposal?: Message['actionProposal'];
      };
      if (!res.ok || !data.proposal) {
        notify('Could not draft action preview right now.', 'error');
        return;
      }
      setConversations((list) =>
        list.map((c) =>
          c.id === active.id
            ? {
                ...c,
                messages: c.messages.map((m) => {
                  if (m.id !== msg.id) return m;
                  const existing = [
                    ...(m.actionProposals ?? []),
                    ...(m.actionProposal ? [m.actionProposal] : []),
                  ];
                  const nextList = [
                    ...existing.filter((p) => p.proposalId !== data.proposal!.proposalId),
                    data.proposal!,
                  ];
                  return { ...m, actionProposal: undefined, actionProposals: nextList };
                }),
              }
            : c,
        ),
      );
    } catch {
      notify('Could not draft action preview right now.', 'error');
    } finally {
      setDraftingForMsgId(null);
      postAnswerDraftInFlightRef.current = false;
    }
  }

  async function handleSaveSuggestedMemory(msgId: string, chip: SuggestedMemoryChip) {
    try {
      const res = await fetch('/api/assistant/memory', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({
          prefKey: chip.preferenceKey,
          summary: chip.summary,
          subjectId: null,
          subjectLabel: chip.scopeLabel === 'General' ? null : chip.scopeLabel,
        }),
      });
      if (!res.ok) {
        notify('Could not save learning note right now.', 'error');
        return;
      }
      setMemoryChipStateById((prev) => ({ ...prev, [msgId]: 'saved' }));
      notify(`Saved to ${chip.scopeLabel} memory.`);
    } catch {
      notify('Could not save learning note right now.', 'error');
    }
  }

  async function handleUndoAutoSavedMemory(msgId: string, chip: SuggestedMemoryChip) {
    try {
      const res = await fetch(`/api/assistant/memory?prefKey=${encodeURIComponent(chip.preferenceKey)}`, {
        method: 'DELETE',
        cache: 'no-store',
      });
      if (!res.ok) {
        notify('Could not undo right now.', 'error');
        return;
      }
      setMemoryChipStateById((prev) => ({ ...prev, [msgId]: 'undone' }));
      notify('Removed saved learning note.');
    } catch {
      notify('Could not undo right now.', 'error');
    }
  }

  async function handleSend(
    rawQuestion?: string,
    scope = source,
    replayPayload?: ImmutableAskRetryPayload,
    sendOptions?: {
      readonly allowGeneralFallback?: boolean;
      readonly preserveHistoryOnGeneral?: boolean;
      readonly replaceMessageId?: string;
      readonly explicitAttach?: boolean;
    },
  ) {
    const question = (replayPayload ? replayPayload.question : (rawQuestion ?? '')).trim();
    if (!question || request.current) return;
    const replaceMessageId = sendOptions?.replaceMessageId;
    const id = active?.id ?? crypto.randomUUID();
    const allowGeneralFallback = replayPayload
      ? replayPayload.allowGeneralFallback === true
      : sendOptions?.allowGeneralFallback === true;
    const isExplicitDetach =
      allowGeneralFallback || explicitDetachForConvRef.current === id;
    const inheritedFollowUpScope =
      !replayPayload &&
      !isExplicitDetach &&
      !scope &&
      active?.workingSetVersion === undefined &&
      shouldInheritConversationDocument(question)
        ? (() => {
            for (let i = visibleMessages.length - 1; i >= 0; i -= 1) {
              const prevMsg = visibleMessages[i];
              const cit = prevMsg?.citations?.[0];
              if (cit?.documentId && cit.title) {
                return { id: cit.documentId, kind: 'document' as const, name: cit.title };
              }
              const att = prevMsg?.attachments?.find((a) => a.kind === 'document');
              if (att) return att;
            }
            return undefined;
          })()
        : undefined;
    const effectiveScope = replayPayload
      ? replayPayload.source
      : isExplicitDetach
        ? undefined
        : (scope ?? inheritedFollowUpScope);
    const expectedWorkingSetVersion = active?.workingSetVersion ?? 0;
    const scopeKey = scope ? `${scope.kind}:${scope.id}` : null;
    const isExplicitAttachOnTurn = Boolean(
      !replayPayload &&
        !isExplicitDetach &&
        scopeKey &&
        (sendOptions?.explicitAttach === true ||
          (explicitAttachForConvRef.current &&
            explicitAttachForConvRef.current.sourceKey === scopeKey &&
            (explicitAttachForConvRef.current.convId === null || explicitAttachForConvRef.current.convId === id))),
    );
    const workingSetAction: 'attach' | 'detach' | 'inherit' = replayPayload?.workingSetAction
      ? replayPayload.workingSetAction
      : resolveComposerWorkingSetAction({
          isExplicitDetach,
          hasScope: Boolean(scope),
          isExplicitAttachOnTurn,
          isNewConversationWithScope: !active && Boolean(scope),
        });
    if (explicitDetachForConvRef.current === id) {
      explicitDetachForConvRef.current = null;
    }
    if (isExplicitAttachOnTurn) {
      explicitAttachForConvRef.current = null;
    }
    const conversationHasHadDocuments = Boolean(
      effectiveScope ||
        active?.source ||
        visibleMessages.some(
          (m) =>
            (m.attachments && m.attachments.length > 0) ||
            (m.citations && m.citations.length > 0) ||
            m.groundingKind === 'course_grounded',
        ),
    );

    // Capture the exact immutable request snapshot BEFORE mutating conversation state so retries
    // replay byte-identical history + Idempotency-Key (preventing 422 idempotency_payload_mismatch).
    // Explicit "Answer without a PDF" / "Ask generally" dispatches ALWAYS generate a fresh
    // clientRequestId & Idempotency-Key with cleared scope (Guardrail G6).
    const retrySnapshot =
      replayPayload ??
      (() => {
        const attemptIdempotencyKey = crypto.randomUUID();
        const historySourceMessages = replaceMessageId
          ? (() => {
              const targetIdx = visibleMessages.findIndex((m) => m.id === replaceMessageId);
              if (targetIdx === -1) return visibleMessages;
              const prev = targetIdx > 0 ? visibleMessages[targetIdx - 1] : null;
              const excludeStart =
                prev && prev.sender === 'user' && prev.text.trim() === question ? targetIdx - 1 : targetIdx;
              return visibleMessages.slice(0, excludeStart);
            })()
          : visibleMessages;
        const history =
          allowGeneralFallback && !sendOptions?.preserveHistoryOnGeneral
            ? []
            : buildBoundedAskHistory(historySourceMessages, {
                question,
                mode: 'auto',
                conversationId: id,
                workingSetAction,
                expectedWorkingSetVersion,
                source: effectiveScope,
                conversationHasHadDocuments,
                skillOverride,
                timeZone: zone,
                clientRequestId: attemptIdempotencyKey,
              });
        return createImmutableRetryPayload({
          question,
          mode: 'auto',
          conversationId: id,
          workingSetAction,
          expectedWorkingSetVersion,
          source: effectiveScope,
          allowGeneralFallback: allowGeneralFallback ? true : undefined,
          conversationHasHadDocuments,
          history,
          skillOverride,
          timeZone: zone,
          idempotencyKey: attemptIdempotencyKey,
        });
      })();

    const userController = new AbortController();
    const timeoutSignal = AbortSignal.timeout(ASK_WIRE_LIMITS.premiumClientTimeoutMs);
    request.current = userController;
    activeConvIdRef.current = id;

    clearActiveStreamGuard('superseded');
    const streamGuard = createTransientStreamGuard<Citation>(id, retrySnapshot.idempotencyKey);
    streamGuardRef.current = streamGuard;
    setTransientStream({ conversationId: id, stage: null, citations: [] });

    // In-place Retry updates the failed assistant bubble without duplicating the student's message (F06 / A10).
    if (!replaceMessageId) {
      const message: Message = {
        id: crypto.randomUUID(),
        sender: 'user',
        text: question,
        timestamp: time(),
        attachments: effectiveScope ? [effectiveScope] : undefined,
      };
      const chat = {
        id,
        title: active?.title ?? question.slice(0, 80),
        timestamp: time(),
        createdAt: active?.createdAt ?? Date.now(),
        messages: [...visibleMessages, message],
        // Keep chat.source bound only to explicit user attachment so transient follow-up
        // inheritance never permanently pins unrelated later turns to this document.
        source: scope,
        workingSetVersion: active?.workingSetVersion,
      };
      setConversations(list => [chat, ...list.filter(c => c.id !== id)]);
      setActiveConvId(id);
      setDraftSource(undefined);
    }
    setIsThinking(true);

    const result = await ask(retrySnapshot, {
      userAbortSignal: userController.signal,
      timeoutSignal,
      stream: true,
      onProgress: (stage) => {
        const next = streamGuard.applyStage(stage, activeConvIdRef.current);
        if (next && streamGuardRef.current === streamGuard) {
          setTransientStream({
            conversationId: next.conversationId,
            stage: next.stage,
            citations: next.citations,
          });
        }
      },
      onCitations: (citations) => {
        const next = streamGuard.applyCitations(citations, activeConvIdRef.current);
        if (next && streamGuardRef.current === streamGuard) {
          setTransientStream({
            conversationId: next.conversationId,
            stage: next.stage,
            citations: next.citations,
          });
        }
      },
    });

    // Clear transient streamed state immediately on completion, revocation, abort, or error.
    if (result.errorKind || userController.signal.aborted) {
      streamGuard.clear(result.errorKind ?? 'aborted');
    } else {
      streamGuard.complete();
    }
    if (streamGuardRef.current === streamGuard) {
      streamGuardRef.current = null;
      setTransientStream(null);
    }
    if (request.current === userController) {
      request.current = null;
      setIsThinking(false);
    }

    const shouldKeepRetryPayload = Boolean(result.retry && result.retryDisposition === 'uncertain_replay');
    const reply: Message = {
      id: replaceMessageId ?? crypto.randomUUID(),
      sender: 'assistant',
      timestamp: time(),
      question,
      source: effectiveScope,
      retryPayload: shouldKeepRetryPayload ? retrySnapshot : undefined,
      requestIdempotencyKey: shouldKeepRetryPayload ? retrySnapshot.idempotencyKey : undefined,
      ...result,
    };
    setConversations((list) =>
      list.map((c) => {
        if (c.id !== id) return c;
        const nextWorkingSetVersion =
          result.workingSet?.version !== undefined ? result.workingSet.version : c.workingSetVersion;
        const nextSource = reconcileComposerSourceWithWorkingSet(c.source, result.workingSet);
        if (replaceMessageId && c.messages.some((m) => m.id === replaceMessageId)) {
          return {
            ...c,
            source: nextSource,
            workingSetVersion: nextWorkingSetVersion,
            messages: c.messages.map((m) => (m.id === replaceMessageId ? reply : m)),
          };
        }
        return {
          ...c,
          source: nextSource,
          workingSetVersion: nextWorkingSetVersion,
          messages: [...c.messages, reply],
        };
      }),
    );
  }

  const stopSearch = useCallback(() => {
    request.current?.abort();
    request.current = null;
    clearActiveStreamGuard('user_stopped');
    setIsThinking(false);
    composerRef.current?.focus();
  }, [clearActiveStreamGuard]);

  const handleOpenAttach = useCallback(() => {
    setPicker((cur) => (cur ? undefined : 'document'));
  }, []);

  const handleRemoveAttachment = useCallback(() => {
    explicitAttachForConvRef.current = null;
    if (!activeId) setDraftSource(undefined);
    else {
      explicitDetachForConvRef.current = activeId;
      setConversations((list) => list.map((c) => (c.id === activeId ? { ...c, source: undefined } : c)));
    }
  }, [activeId, setConversations]);

  const handleSendRef = useRef(handleSend);
  useEffect(() => {
    handleSendRef.current = handleSend;
  });
  const handleComposerSend = useCallback((question: string) => {
    void handleSendRef.current(question);
  }, []);

  const renderPendingStrip = (maxWidthClass: string) => {
    if (unshownPendingProposals.length === 0) return null;
    return (
      <div className={`w-full ${maxWidthClass} mx-auto mb-4`}>
        <div className="rounded-2xl border border-amber-400/30 bg-[#050507] overflow-hidden">
          <button
            type="button"
            aria-expanded={pendingStripExpanded}
            onClick={() => setPendingStripExpanded((prev) => !prev)}
            className={`w-full px-5 py-3 flex items-center justify-between gap-3 text-left hover:bg-white/[0.03] transition-colors cursor-pointer ${FOCUS_RING}`}
          >
            <span className="text-[14.5px] font-bold text-amber-300 font-space tabular-nums">
              {unshownPendingProposals.length} pending action{unshownPendingProposals.length > 1 ? 's' : ''} awaiting approval
            </span>
            <span className="inline-flex items-center gap-1.5 text-[13.5px] font-semibold text-zinc-200">
              <span>{pendingStripExpanded ? 'Hide' : 'Review'}</span>
              {pendingStripExpanded ? (
                <ChevronUp className="w-4 h-4" aria-hidden="true" />
              ) : (
                <ChevronDown className="w-4 h-4" aria-hidden="true" />
              )}
            </span>
          </button>
          {pendingStripExpanded && (
            <div className="px-5 pb-5 border-t border-white/[0.08]">
              <InlineProposalGroup
                groupKey="restored-pending"
                proposals={unshownPendingProposals}
                subjects={subjects}
                busyProposalId={busyProposalId}
                busyBatchKey={busyBatchKey}
                busyDecision={busyDecision}
                proposalOutcomeById={proposalOutcomeById}
                proposalErrorById={proposalErrorById}
                onDecision={(prop, decision) => void handleInlineProposalDecision(prop, decision)}
                onBatchDecision={(key, list, decision) => void handleBatchProposalDecision(key, list, decision)}
              />
            </div>
          )}
        </div>
      </div>
    );
  };

  const renderComposer = (maxWidthClass: string, placeholderText: string) => (
    <AiChatComposer
      ref={composerRef}
      maxWidthClass={maxWidthClass}
      placeholderText={placeholderText}
      attachedSource={source}
      attachedStatus={attachedStatus}
      retryingAttachment={retryingAttachment}
      skillOverride={skillOverride}
      isThinking={isThinking}
      onSkillChange={setSkillOverride}
      onOpenAttach={handleOpenAttach}
      onRemoveAttachment={handleRemoveAttachment}
      onRetryAttachment={attachedDocId ? () => void handleRetryAttachment() : undefined}
      onSend={handleComposerSend}
      onStop={stopSearch}
    />
  );
  return (
    <div
      style={{ fontFamily: '"Plus Jakarta Sans", sans-serif' }}
      className="flex h-full w-full overflow-hidden relative bg-black text-white font-jakarta"
    >
      <div className="flex-1 flex flex-col h-full min-w-0 overflow-hidden">
        <header className="px-5 sm:px-8 py-4 sm:py-5 shrink-0 flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-white/[0.08] bg-black/95 sticky top-0 z-30">
          <div className="min-w-0">
            <h1 className="text-[28px] sm:text-[32px] font-extrabold tracking-[-0.03em] text-white leading-tight">
              AI Assistant
            </h1>
            <p className="text-[15.5px] font-medium text-zinc-300 leading-snug mt-0.5">
              Course tutor, workspace lookup, and study actions.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            <NotificationBell />
            <button
              type="button"
              onClick={() => setIsMemoryDrawerOpen((prev) => !prev)}
              className={`h-11 inline-flex items-center gap-2 px-5 rounded-full border text-[15px] font-semibold transition-colors cursor-pointer ${FOCUS_RING} ${
                isMemoryDrawerOpen
                  ? 'bg-white/[0.10] text-white border-white/35'
                  : 'bg-[#000000] hover:bg-white/[0.06] text-white border-white/[0.16] hover:border-white/30'
              }`}
              aria-label="Open tutor memory and preferences"
              aria-expanded={isMemoryDrawerOpen}
            >
              <SlidersHorizontal className="w-[18px] h-[18px] text-zinc-300" aria-hidden="true" />
              <span>Memory</span>
            </button>

            <button
              type="button"
              onClick={() => setIsHistorySidebarOpen((prev) => !prev)}
              className={`h-11 inline-flex items-center gap-2 px-5 rounded-full border text-[15px] font-semibold transition-colors cursor-pointer ${FOCUS_RING} ${
                isHistorySidebarOpen
                  ? 'bg-white/[0.10] text-white border-white/35'
                  : 'bg-[#000000] hover:bg-white/[0.06] text-white border-white/[0.16] hover:border-white/30'
              }`}
              aria-label={isHistorySidebarOpen ? 'Hide conversation history' : 'Open conversation history'}
              aria-expanded={isHistorySidebarOpen}
            >
              <History className="w-[18px] h-[18px] text-zinc-300" aria-hidden="true" />
              <span>History</span>
              <span className="text-[14px] font-space font-bold text-zinc-300 tabular-nums">
                {conversations.length}
              </span>
            </button>

            <button
              type="button"
              onClick={handleCreateNewChat}
              className={`h-11 bg-white hover:bg-zinc-200 text-black px-6 rounded-full text-[15px] font-bold inline-flex items-center gap-2 transition-all active:scale-95 cursor-pointer ${FOCUS_RING}`}
            >
              <Plus className="w-[18px] h-[18px] stroke-[2.5]" aria-hidden="true" />
              <span>New Chat</span>
            </button>
          </div>
        </header>

        {isStarterState ? (
          <div className="flex-1 flex flex-col items-center justify-center px-5 sm:px-8 pb-10 bg-black overflow-y-auto">
            <div className="w-full max-w-[780px] flex flex-col items-center">
              <div className="text-center mb-8 space-y-2.5">
                <h2 className="text-[38px] sm:text-[48px] font-extrabold text-white tracking-[-0.035em] leading-[1.08]">
                  Ask about your{' '}
                  <span className="font-serif italic font-normal text-[#facc15] tracking-[-0.01em]">
                    courses
                  </span>
                </h2>
                <p className="text-[16.5px] text-zinc-300 font-medium">
                  Grounded in your uploaded PDFs, synced with your calendar and tasks.
                </p>
              </div>

              {renderPendingStrip('max-w-[780px]')}
              {renderComposer('max-w-[780px]', 'Ask a course question, add an exam or task, or plan your revision…')}

              <div className="mt-7 flex w-full max-w-[780px] flex-wrap items-center justify-center gap-3">
                {STARTER_PROMPTS.map(({ prompt, Icon }) => (
                  <button
                    key={prompt}
                    type="button"
                    onClick={() => {
                      composerRef.current?.setText(prompt);
                      composerRef.current?.focus();
                    }}
                    className={`group inline-flex h-12 items-center gap-2.5 rounded-full border border-white/[0.16] bg-[#000000] px-5 text-[15px] sm:text-[15.5px] font-semibold text-white transition-colors hover:border-white/35 hover:bg-white/[0.06] cursor-pointer ${FOCUS_RING}`}
                  >
                    <Icon className="h-[17px] w-[17px] shrink-0 text-zinc-300 transition-colors group-hover:text-white" aria-hidden="true" />
                    <span>{prompt}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>
        ) : (
          <>
            <div className="flex-1 overflow-y-auto px-4 sm:px-8 py-8 sm:py-10 scrollbar-hide">
              <div className="w-full max-w-[840px] mx-auto flex flex-col gap-7">
                {visibleMessages.map((msg, msgIdx) => {
                  const inlineProposals = [
                    ...(msg.actionProposals ?? []),
                    ...(msg.actionProposal ? [msg.actionProposal] : []),
                  ];
                  const hasFollowUpActions =
                    (msg.citations && msg.citations.length > 0) ||
                    (msg.generation?.mode === 'generated' && msg.generation.blocks.length > 0);

                  return (
                  <div
                    key={msg.id}
                    className={`flex flex-col w-full ${
                      msg.sender === 'user' ? 'items-end' : 'items-start'
                    } ${
                      msg.sender === 'user' && msgIdx > 0 ? 'pt-6 border-t border-white/[0.08]' : ''
                    }`}
                  >
                    {msg.sender === 'user' ? (
                      <div className="flex flex-col items-end w-full space-y-1.5">
                        <div className="max-w-[78%] rounded-2xl rounded-tr-sm bg-white/[0.08] px-5 sm:px-6 py-3.5 sm:py-4">
                          <p
                            dir="auto"
                            className="text-[17.5px] sm:text-[18px] leading-[1.6] font-medium text-white whitespace-pre-wrap break-words"
                          >
                            {msg.text}
                          </p>
                          {msg.attachments && msg.attachments.length > 0 && (
                            <div className="mt-2 pt-1.5 border-t border-white/[0.08] flex flex-wrap items-center gap-x-3 gap-y-1">
                              {msg.attachments.map((f) => (
                                <span
                                  key={f.id}
                                  className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-sky-400"
                                >
                                  <FileText className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                                  <span className="truncate max-w-[260px]">{f.name}</span>
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                        <span className="text-[13px] text-zinc-500 font-space tabular-nums pr-1">
                          {msg.timestamp}
                        </span>
                      </div>
                    ) : (
                      <div
                        className="w-full rounded-2xl border border-white/[0.14] bg-[#060609] overflow-hidden shadow-[inset_0_1px_0_0_rgba(255,255,255,0.05)]"
                        aria-live="polite"
                      >
                        <div className="p-6 sm:p-7 space-y-5">
                          {msg.text && msg.generation?.mode !== 'generated' && (
                            <div
                              dir="auto"
                              className="text-[17.5px] leading-[1.72] text-zinc-100 whitespace-pre-line"
                            >
                              <RichMathText text={msg.text} />
                            </div>
                          )}

                          {msg.answeredLocally && (
                            <div className="inline-flex items-center gap-2 text-[13px] font-medium text-zinc-400">
                              <Check className="w-3.5 h-3.5 text-emerald-400 stroke-[2.5]" aria-hidden="true" />
                              <span>Answered from your account · No external AI request</span>
                            </div>
                          )}

                          {msg.workspaceSnapshot && (
                            <div className="space-y-2.5">
                              {msg.workspaceSnapshot.items.length > 0 ? (
                                <div className="rounded-2xl border border-white/[0.14] bg-black overflow-hidden divide-y divide-white/[0.08]">
                                  {msg.workspaceSnapshot.items.map((item) => {
                                    const rail = parseSnapshotRailMeta(item.meta);
                                    const sub = splitSnapshotSubtitle(item.subtitle, subjects);
                                    const isExam = (item.badge ?? '').toLowerCase() === 'exam';
                                    const badgeCls = snapshotBadgeClass(item.badge);
                                    return (
                                      <div key={item.id} className="flex items-stretch">
                                        <div className="w-[104px] bg-[#050507] border-r border-white/[0.08] py-4 px-3 flex flex-col items-center justify-center shrink-0 text-center">
                                          <span
                                            className={`text-[12px] font-bold uppercase tracking-[0.09em] ${
                                              isExam || rail.urgent ? 'text-rose-400' : 'text-zinc-400'
                                            }`}
                                          >
                                            {rail.top}
                                          </span>
                                          <span className="text-[17.5px] font-space font-extrabold text-white tabular-nums leading-tight mt-0.5">
                                            {rail.bottom}
                                          </span>
                                        </div>
                                        <div className="flex-1 px-5 py-4 flex items-center justify-between gap-4 min-w-0">
                                          <div className="min-w-0">
                                            <div className="text-[17.5px] font-bold text-white truncate">
                                              {item.title}
                                            </div>
                                            {(sub.lead || sub.tail) && (
                                              <div className="text-[14.5px] font-medium mt-0.5 truncate">
                                                {sub.lead && (
                                                  <span
                                                    className={sub.leadColor ? 'font-semibold' : 'text-zinc-300 font-semibold'}
                                                    style={sub.leadColor ? { color: sub.leadColor } : undefined}
                                                  >
                                                    {sub.lead}
                                                  </span>
                                                )}
                                                {sub.lead && sub.tail && (
                                                  <span className="text-zinc-600 mx-2">·</span>
                                                )}
                                                {sub.tail && <span className="text-zinc-400">{sub.tail}</span>}
                                              </div>
                                            )}
                                          </div>
                                          {item.badge && (
                                            <span
                                              className={`text-[13px] font-bold uppercase tracking-[0.07em] shrink-0 ${badgeCls}`}
                                            >
                                              {item.badge}
                                            </span>
                                          )}
                                        </div>
                                      </div>
                                    );
                                  })}
                                </div>
                              ) : (
                                <div className="rounded-xl border border-white/[0.12] bg-black px-5 py-4 text-[15.5px] text-zinc-300">
                                  {msg.workspaceSnapshot.summary || `${msg.workspaceSnapshot.title} · Nothing scheduled.`}
                                </div>
                              )}
                            </div>
                          )}

                          {inlineProposals.length > 0 && (
                            <InlineProposalGroup
                              groupKey={`msg-${msg.id}`}
                              proposals={inlineProposals}
                              warnings={msg.proposalWarnings}
                              subjects={subjects}
                              busyProposalId={busyProposalId}
                              busyBatchKey={busyBatchKey}
                              busyDecision={busyDecision}
                              proposalOutcomeById={proposalOutcomeById}
                              proposalErrorById={proposalErrorById}
                              onDecision={(prop, decision) => void handleInlineProposalDecision(prop, decision)}
                              onBatchDecision={(key, list, decision) => void handleBatchProposalDecision(key, list, decision)}
                            />
                          )}

                          {msg.proactiveOffer && (
                            <ProactiveOfferCard
                              offer={msg.proactiveOffer}
                              onWorkspaceMutated={(actionKind) => {
                                if (actionKind === 'create_session' || actionKind === 'create_exam') {
                                  invalidateCache(['calendar:', 'dashboard:']);
                                  refreshReminders();
                                } else if (
                                  actionKind === 'add_task_subtasks' ||
                                  actionKind === 'create_task_with_subtasks'
                                ) {
                                  invalidateCache(['tasks:', 'dashboard:']);
                                  refreshReminders();
                                } else if (actionKind === 'create_subject') {
                                  invalidateCache(['dashboard:']);
                                  refreshSubjects();
                                }
                              }}
                              onNotify={(message, kind) => notify(message, kind === 'error' ? 'error' : undefined)}
                            />
                          )}

                          {msg.practiceDrill && (
                            <InlinePracticeDrill
                              focusTopic={msg.practiceDrill.focusTopic}
                              questions={msg.practiceDrill.questions}
                            />
                          )}

                          {msg.generation?.mode === 'generated' && (
                            (msg.generation.status === 'no_evidence' ||
                              msg.generation.status === 'insufficient_evidence' ||
                              msg.generation.blocks.length === 0) ? (
                              <div className="border-l-2 border-amber-400/75 pl-4 py-1 space-y-1">
                                <div className="text-[15px] font-bold text-amber-300">
                                  {msg.groundingKind === 'general_no_evidence' ||
                                  msg.generation.groundingMode === 'general_no_evidence'
                                    ? 'Not enough context to answer'
                                    : 'Insufficient course evidence'}
                                </div>
                                <p className="text-[16px] text-zinc-200 leading-relaxed">
                                  {msg.generation.abstentionReason ||
                                    (msg.groundingKind === 'general_no_evidence' ||
                                    msg.generation.groundingMode === 'general_no_evidence'
                                      ? 'Could not answer with enough confidence from the question alone. Try adding more detail or attaching a course PDF.'
                                      : 'The matched course passages do not contain enough information to answer completely. Review the original excerpts below.')}
                                </p>
                              </div>
                            ) : (
                              <div className="space-y-5">
                                {msg.generation.blocks.map((block, idx) => {
                                  if (block.type === 'text_block') {
                                    return (
                                      <div key={idx} dir="auto" className="text-[17px] leading-[1.72] text-zinc-100">
                                        {block.sectionRole === 'practice' && (
                                          <div className="mb-1.5 inline-flex items-center rounded-md border border-sky-400/25 bg-sky-500/10 px-2 py-0.5 text-[11.5px] font-semibold uppercase tracking-wide text-sky-300">
                                            Generated practice
                                          </div>
                                        )}
                                        <RichTutorMarkdown text={block.text} />
                                      </div>
                                    );
                                  }
                                  if (block.type === 'formula_block') {
                                    return (
                                      <div
                                        key={idx}
                                        className="rounded-xl border border-white/[0.12] bg-black px-6 py-5 overflow-x-auto text-[18px]"
                                      >
                                        <LatexMath math={block.latex} displayMode />
                                        {block.units && (
                                          <p className="mt-2.5 text-[14.5px] text-zinc-300 font-mono">
                                            <RichMathText text={formatFormulaUnitsForRichText(block.units)} />
                                          </p>
                                        )}
                                      </div>
                                    );
                                  }
                                  if (block.type === 'steps_block') {
                                    return (
                                      <ol key={idx} className="space-y-3 text-[17px] text-zinc-100">
                                        {block.steps.map((step, sIdx) => (
                                          <li key={sIdx} className="flex items-start gap-3.5 leading-[1.68]">
                                            <span className="font-space text-[14px] font-bold text-zinc-400 tabular-nums pt-1 shrink-0">
                                              {String(sIdx + 1).padStart(2, '0')}
                                            </span>
                                            <span className="min-w-0">
                                              <RichMathText text={step} />
                                            </span>
                                          </li>
                                        ))}
                                      </ol>
                                    );
                                  }
                                  if (block.type === 'table_block') {
                                    return <StemTableBlock key={idx} block={block} />;
                                  }
                                  if (block.type === 'variation_table_block') {
                                    return <StemVariationTableBlock key={idx} block={block} />;
                                  }
                                  if (block.type === 'plot_block') {
                                    return <StemPlotBlock key={idx} block={block} />;
                                  }
                                  return (
                                    <div
                                      key={idx}
                                      className={`border-l-2 pl-4 py-1 text-[16px] leading-relaxed ${
                                        block.variant === 'warning'
                                          ? 'border-amber-400/75 text-amber-100'
                                          : 'border-white/30 text-zinc-200'
                                      }`}
                                    >
                                      <strong
                                        className={`block text-[15px] font-bold mb-1 ${
                                          block.variant === 'warning' ? 'text-amber-300' : 'text-white'
                                        }`}
                                      >
                                        <RichMathText text={block.title} />
                                      </strong>
                                      <RichMathText text={block.text} />
                                    </div>
                                  );
                                })}
                                {msg.generation.truncated && (
                                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-400/25 bg-amber-500/10 px-4 py-2.5 text-[13.5px] text-amber-100">
                                    <span>Partial answer — response reached the length limit.</span>
                                    {msg.generation.continueEligible && (
                                      <button
                                        type="button"
                                        disabled={isThinking}
                                        onClick={() => {
                                          const isGeneral =
                                            msg.groundingKind === 'general_no_evidence' ||
                                            msg.generation?.groundingMode === 'general_no_evidence';
                                          const msgIdx = visibleMessages.findIndex((m) => m.id === msg.id);
                                          const priorUserMsg =
                                            msgIdx > 0
                                              ? [...visibleMessages.slice(0, msgIdx)]
                                                  .reverse()
                                                  .find((m) => m.sender === 'user')
                                              : undefined;
                                          const msgDocScope =
                                            msg.citations?.[0]?.documentId && msg.citations[0].title
                                              ? {
                                                  id: msg.citations[0].documentId,
                                                  kind: 'document' as const,
                                                  name: msg.citations[0].title,
                                                }
                                              : priorUserMsg?.attachments?.find((a) => a.kind === 'document');
                                          const continueScope = isGeneral ? undefined : (msgDocScope ?? source);
                                          const continuePrompt =
                                            !isGeneral && priorUserMsg?.text
                                              ? `Continue your previous answer to: ${priorUserMsg.text.trim().slice(0, 220)}`
                                              : 'Continue from where you stopped.';
                                          void handleSend(
                                            continuePrompt,
                                            continueScope,
                                            undefined,
                                            isGeneral
                                              ? { allowGeneralFallback: true, preserveHistoryOnGeneral: true }
                                              : undefined,
                                          );
                                        }}
                                        className="rounded-lg border border-amber-300/40 bg-amber-400/15 px-3 py-1 text-[12.5px] font-semibold text-amber-100 hover:bg-amber-400/25 transition-colors cursor-pointer disabled:opacity-50"
                                      >
                                        Continue
                                      </button>
                                    )}
                                  </div>
                                )}
                                {msg.groundingKind === 'general_no_evidence' || msg.generation.groundingMode === 'general_no_evidence' ? (
                                  <div
                                    className="inline-flex items-center gap-2 text-[13.5px] font-semibold text-amber-300/90"
                                    title="Answered from general academic knowledge without citing your uploaded course PDFs."
                                    data-verification-label="general_knowledge_answer"
                                  >
                                    <span>General knowledge · Not from your course PDFs</span>
                                  </div>
                                ) : msg.generation.attributionState === 'translation_unverified' ? (
                                  <div className="space-y-0.5">
                                    <div
                                      className="inline-flex items-center gap-2 text-[13.5px] font-semibold text-amber-300"
                                      title="The cited course passage exists, but cross-language translation accuracy is not independently verified."
                                      data-verification-label="translation_unverified"
                                    >
                                      <span>Translated from course source · Verify exact wording in excerpt</span>
                                    </div>
                                  </div>
                                ) : (
                                  formatScopedVerificationLabel(msg.generation.verification) && (() => {
                                    const badge = getV83VerificationBadgeInfo(
                                      deriveV83VerificationLabelFromSummary(msg.generation.verification),
                                    );
                                    const toneClass =
                                      badge.tone === 'emerald'
                                        ? 'text-emerald-400'
                                        : badge.tone === 'sky'
                                          ? 'text-sky-400'
                                          : badge.tone === 'amber'
                                            ? 'text-amber-300'
                                            : 'text-zinc-300';
                                    return (
                                      <div className="space-y-0.5">
                                        <div
                                          className={`inline-flex items-center gap-2 text-[13.5px] font-semibold ${toneClass}`}
                                          title={badge.disclaimer}
                                          data-verification-label={badge.labelKey}
                                        >
                                          <Check className="w-3.5 h-3.5 stroke-[2.5]" aria-hidden="true" />
                                          <span>{badge.label}</span>
                                        </div>
                                        {badge.labelKey !== 'course_grounded_answer' && (
                                          <p className="text-[12.5px] text-zinc-400">{badge.disclaimer}</p>
                                        )}
                                      </div>
                                    );
                                  })()
                                )}
                              </div>
                            )
                          )}

                          {msg.generation?.mode === 'fallback_excerpts_only' && (
                            <p className="text-[15px] text-zinc-300">
                              {msg.groundingKind === 'general_no_evidence' ||
                              msg.generation.groundingMode === 'general_no_evidence'
                                ? msg.generation.reason === 'ai_disabled'
                                  ? 'Live AI answers are currently disabled for general questions.'
                                  : msg.generation.reason === 'budget_limit'
                                    ? 'AI usage limit reached for this period.'
                                    : msg.generation.reason === 'rate_limited'
                                      ? 'Live AI is busy right now — please try again in a moment.'
                                      : msg.generation.reason === 'output_format_fallback'
                                        ? 'Could not format a valid AI answer for this turn. Please try again.'
                                        : 'Live AI couldn’t answer right now. Please try again.'
                                : msg.generation.reason === 'ai_disabled'
                                  ? 'Excerpts only · Live AI answers are currently disabled.'
                                  : msg.generation.reason === 'budget_limit'
                                    ? 'Excerpts only · AI usage limit reached for this period.'
                                    : msg.generation.reason === 'verification_fallback'
                                      ? 'Excerpts only · Showing verified course passages.'
                                      : msg.generation.reason === 'output_format_fallback'
                                        ? 'Excerpts only · Could not format a verified AI answer for this turn. Showing the matching course passages instead.'
                                        : msg.generation.reason === 'rate_limited'
                                          ? 'Excerpts only · Live AI is busy right now — please try again in a moment.'
                                          : msg.generation.reason === 'no_evidence'
                                            ? 'Excerpts only · Not enough course evidence for a generated answer.'
                                            : 'Excerpts only · Live AI answers are temporarily unavailable.'}
                            </p>
                          )}

                          {msg.pageCoverageIncomplete && (
                            <p className="text-[13.5px] text-amber-300/90">
                              Showing a balanced selection from the requested pages; ask for one page at a time for complete coverage.
                            </p>
                          )}

                          {msg.citations && msg.citations.length > 0 && (() => {
                            const hasGeneratedAnswer =
                              msg.generation?.mode === 'generated' && msg.generation.blocks.length > 0;
                            const showFullExcerpts = !hasGeneratedAnswer || Boolean(expandedExcerptsByMsgId[msg.id]);
                            const uniquePagePills: Citation[] = [];
                            const seenPillKeys = new Set<string>();
                            for (const cit of msg.citations) {
                              const k = `${cit.documentId}:${cit.page}`;
                              if (!seenPillKeys.has(k)) {
                                seenPillKeys.add(k);
                                uniquePagePills.push(cit);
                              }
                            }
                            return (
                              <div className="space-y-3">
                                {hasGeneratedAnswer && (
                                  <div className="flex flex-wrap items-center gap-2 pt-1">
                                    {uniquePagePills.map((cit) => (
                                      <button
                                        key={`pill:${cit.documentId}:${cit.page}`}
                                        type="button"
                                        className={`inline-flex items-center gap-1.5 rounded-full border border-white/[0.14] bg-white/[0.03] hover:bg-white/[0.08] px-3 py-1.5 text-[13px] font-medium text-zinc-200 hover:text-white transition-colors cursor-pointer ${FOCUS_RING}`}
                                        onClick={() => {
                                          void openCitation(cit).catch(() =>
                                            notify('Could not open this source. Check Documents.', 'error'),
                                          );
                                        }}
                                      >
                                        <FileText className="w-3.5 h-3.5 text-sky-400 shrink-0" aria-hidden="true" />
                                        <span className="truncate max-w-[220px]">{cit.title}</span>
                                        <span className="text-zinc-400 tabular-nums">· p. {cit.page}</span>
                                        <ArrowUpRight className="w-3.5 h-3.5 text-zinc-400 shrink-0" aria-hidden="true" />
                                      </button>
                                    ))}
                                    <button
                                      type="button"
                                      aria-expanded={showFullExcerpts}
                                      onClick={() =>
                                        setExpandedExcerptsByMsgId((prev) => ({
                                          ...prev,
                                          [msg.id]: !prev[msg.id],
                                        }))
                                      }
                                      className={`inline-flex items-center gap-1.5 rounded-full border border-white/[0.12] px-3 py-1.5 text-[13px] font-medium text-zinc-400 hover:text-white hover:border-white/25 transition-colors cursor-pointer ${FOCUS_RING}`}
                                    >
                                      <span>
                                        {showFullExcerpts
                                          ? 'Hide course excerpts'
                                          : `Show course excerpts (${msg.citations.length})`}
                                      </span>
                                      {showFullExcerpts ? (
                                        <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" />
                                      ) : (
                                        <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
                                      )}
                                    </button>
                                  </div>
                                )}
                                {showFullExcerpts &&
                                  msg.citations.map((citation) => (
                                    <article
                                      className="rounded-xl border border-white/[0.12] bg-black px-5 py-4"
                                      key={citation.documentId + ':' + citation.page + ':' + citation.passageNumber}
                                    >
                                      <button
                                        type="button"
                                        className={`inline-flex items-center gap-2 text-[15px] font-bold text-white hover:text-zinc-200 text-left transition-colors break-words cursor-pointer ${FOCUS_RING}`}
                                        onClick={() => {
                                          void openCitation(citation).catch(() =>
                                            notify('Could not open this source. Check Documents.', 'error'),
                                          );
                                        }}
                                      >
                                        <FileText className="w-4 h-4 text-sky-400 shrink-0" aria-hidden="true" />
                                        <span>{citation.title} · p. {citation.page}</span>
                                        <ArrowUpRight className="w-4 h-4 text-zinc-400 shrink-0" aria-hidden="true" />
                                      </button>
                                      {citation.continuations?.filter((c) => c.position === 'before').map((cont) => (
                                        <p
                                          key={`before:${cont.page}:${cont.passageNumber}`}
                                          className="mt-2 text-[14.5px] text-zinc-400 whitespace-pre-wrap break-words"
                                        >
                                          {cont.excerpt}
                                        </p>
                                      ))}
                                      <blockquote className="mt-2 text-[15.5px] leading-[1.68] text-zinc-300 whitespace-pre-wrap break-words">
                                        {citation.excerpt}
                                      </blockquote>
                                      {citation.continuations?.filter((c) => c.position === 'after').map((cont) => (
                                        <p
                                          key={`after:${cont.page}:${cont.passageNumber}`}
                                          className="mt-2 text-[15px] text-zinc-300 whitespace-pre-wrap break-words"
                                        >
                                          <span className="block text-[12px] font-bold uppercase tracking-wider text-zinc-400 mb-0.5">
                                            Continued · p. {cont.page}
                                          </span>
                                          {cont.excerpt}
                                        </p>
                                      ))}
                                    </article>
                                  ))}
                              </div>
                            );
                          })()}

                          {msg.choices?.map(doc => (
                            <button
                              key={doc.documentId}
                              type="button"
                              className={`w-full rounded-xl border border-white/[0.14] bg-black hover:bg-white/[0.04] hover:border-white/30 px-5 py-4 text-left text-[16px] text-zinc-100 transition-colors cursor-pointer disabled:opacity-50 ${FOCUS_RING}`}
                              disabled={isThinking}
                              onClick={() =>
                                handleSend(
                                  msg.question,
                                  { id: doc.documentId, kind: 'document', name: doc.title },
                                  undefined,
                                  { explicitAttach: true },
                                )
                              }
                            >
                              <span className="font-bold text-white">{doc.title}</span>
                              <span className="text-zinc-300"> · {doc.fileName}{doc.subjectName ? ` · ${doc.subjectName}` : ''}</span>
                            </button>
                          ))}

                          {msg.canAskGenerally && msg.question && (
                            <div className="pt-1">
                              <button
                                type="button"
                                disabled={isThinking}
                                onClick={() =>
                                  void handleSend(msg.question, undefined, undefined, {
                                    allowGeneralFallback: true,
                                  })
                                }
                                className={`inline-flex items-center gap-2 rounded-full border border-white/[0.16] bg-white/[0.04] hover:bg-white/[0.09] px-4 py-2 text-[13.5px] font-semibold text-zinc-100 transition-colors cursor-pointer disabled:opacity-50 ${FOCUS_RING}`}
                              >
                                {msg.choices && msg.choices.length > 0
                                  ? 'Answer without a PDF'
                                  : 'Ask generally (without this PDF)'}
                              </button>
                            </div>
                          )}

                          {msg.suggestedMemory && memoryChipStateById[msg.id] !== 'dismissed' && (
                            <div className="rounded-xl border border-white/[0.12] bg-black px-5 py-3 flex flex-wrap items-center justify-between gap-3 text-[14.5px]">
                              <span className="text-zinc-200">
                                <strong className="text-white font-bold">Remember ({msg.suggestedMemory.scopeLabel})?</strong>{' '}
                                {msg.suggestedMemory.summary}
                              </span>
                              {memoryChipStateById[msg.id] === 'saved' ? (
                                <span className="text-emerald-400 font-bold">Saved</span>
                              ) : (
                                <div className="flex items-center gap-2">
                                  <button
                                    type="button"
                                    onClick={() => void handleSaveSuggestedMemory(msg.id, msg.suggestedMemory!)}
                                    className="h-9 px-4 rounded-full bg-white hover:bg-zinc-200 text-black font-bold text-[13.5px] cursor-pointer"
                                  >
                                    Save
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setMemoryChipStateById((prev) => ({ ...prev, [msg.id]: 'dismissed' }))}
                                    className="h-9 px-3 rounded-full text-zinc-400 hover:text-white font-semibold text-[13.5px] cursor-pointer"
                                  >
                                    Dismiss
                                  </button>
                                </div>
                              )}
                            </div>
                          )}

                          {msg.autoSavedMemory && memoryChipStateById[msg.id] !== 'undone' && (
                            <div className="rounded-xl border border-emerald-500/35 bg-black px-5 py-3 flex flex-wrap items-center justify-between gap-3 text-[14.5px]">
                              <span className="text-zinc-200">
                                <strong className="text-emerald-400 font-bold">Saved ({msg.autoSavedMemory.scopeLabel}):</strong>{' '}
                                {msg.autoSavedMemory.summary}
                              </span>
                              <button
                                type="button"
                                onClick={() => void handleUndoAutoSavedMemory(msg.id, msg.autoSavedMemory!)}
                                className="h-9 px-3.5 rounded-full border border-white/[0.16] text-zinc-200 hover:text-white text-[13.5px] font-semibold cursor-pointer"
                              >
                                Undo
                              </button>
                            </div>
                          )}

                          {msg.retry && msg.retryDisposition !== 'not_retryable' && (
                            <div className="space-y-2">
                              {resolveRetryButtonMeta(msg).disp === 'billed_unrecoverable_new_attempt' && (
                                <p className="text-[13.5px] text-zinc-400">
                                  The previous response could not be recovered. Click below to start a fresh answer.
                                </p>
                              )}
                              <button
                                type="button"
                                disabled={isThinking}
                                className={`inline-flex items-center gap-2 rounded-full border border-white/[0.16] bg-black hover:bg-white/[0.06] px-5 py-2.5 text-[14.5px] font-bold text-white transition-colors cursor-pointer disabled:opacity-50 ${FOCUS_RING}`}
                                onClick={() => {
                                  const meta = resolveRetryButtonMeta(msg);
                                  void handleSendRef.current(
                                    msg.question,
                                    meta.isUncertainReplay && msg.retryPayload
                                      ? resolveRetryScope(msg.retryPayload, source)
                                      : msg.groundingKind === 'general_no_evidence'
                                        ? undefined
                                        : msg.source ?? source,
                                    meta.isUncertainReplay ? msg.retryPayload : undefined,
                                    {
                                      ...(msg.groundingKind === 'general_no_evidence'
                                        ? { allowGeneralFallback: true }
                                        : {}),
                                      replaceMessageId: msg.id,
                                    },
                                  );
                                }}
                              >
                                {resolveRetryButtonMeta(msg).label}
                              </button>
                              {resolveRetryButtonMeta(msg).isBilledNewAttempt && (
                                <span className="ml-2 text-[12.5px] text-zinc-500">
                                  Starts a new AI generation
                                </span>
                              )}
                            </div>
                          )}

                          {reportingMessageId === msg.id && (
                            <form
                              onSubmit={(e) => {
                                e.preventDefault();
                                void handleSubmitFeedback(msg);
                              }}
                              className="flex flex-wrap items-center gap-2.5 rounded-xl border border-white/[0.14] bg-black px-4 py-3"
                            >
                              <input
                                type="text"
                                maxLength={220}
                                value={reportText}
                                onChange={(e) => setReportText(e.target.value)}
                                placeholder="What was wrong or missing? (optional)"
                                aria-label="Report reason"
                                className="flex-1 min-w-[200px] bg-transparent text-[15px] text-white placeholder:text-zinc-400 focus:outline-none"
                              />
                              <button
                                type="submit"
                                disabled={submittingReport}
                                className="h-9 px-4 rounded-full bg-white text-black text-[14px] font-bold hover:bg-zinc-200 disabled:opacity-50 cursor-pointer"
                              >
                                {submittingReport ? 'Sending…' : 'Send'}
                              </button>
                              <button
                                type="button"
                                onClick={() => setReportingMessageId(null)}
                                className="h-9 px-3 text-[14px] font-semibold text-zinc-300 hover:text-white cursor-pointer"
                              >
                                Cancel
                              </button>
                            </form>
                          )}
                        </div>

                        <div className="px-6 py-3.5 bg-black border-t border-white/[0.08] flex flex-wrap items-center justify-between gap-3">
                          {hasFollowUpActions ? (
                            <div className="flex flex-wrap items-center gap-2.5">
                              <button
                                type="button"
                                disabled={draftingForMsgId !== null}
                                onClick={() => void handlePostAnswerAction(msg, 'flashcard')}
                                className={`h-9 px-4 rounded-full border border-white/[0.16] bg-[#050507] hover:bg-white/[0.06] hover:border-white/30 text-[14px] font-semibold text-zinc-100 hover:text-white transition-colors cursor-pointer disabled:opacity-50 ${FOCUS_RING}`}
                              >
                                {draftingForMsgId === `${msg.id}:flashcard` ? 'Drafting…' : '+ Flashcard'}
                              </button>
                              <button
                                type="button"
                                disabled={draftingForMsgId !== null}
                                onClick={() => void handlePostAnswerAction(msg, 'task')}
                                className={`h-9 px-4 rounded-full border border-white/[0.16] bg-[#050507] hover:bg-white/[0.06] hover:border-white/30 text-[14px] font-semibold text-zinc-100 hover:text-white transition-colors cursor-pointer disabled:opacity-50 ${FOCUS_RING}`}
                              >
                                {draftingForMsgId === `${msg.id}:task` ? 'Drafting…' : '+ Task'}
                              </button>
                              <button
                                type="button"
                                disabled={draftingForMsgId !== null}
                                onClick={() => void handlePostAnswerAction(msg, 'revision')}
                                className={`h-9 px-4 rounded-full border border-white/[0.16] bg-[#050507] hover:bg-white/[0.06] hover:border-white/30 text-[14px] font-semibold text-zinc-100 hover:text-white transition-colors cursor-pointer disabled:opacity-50 ${FOCUS_RING}`}
                              >
                                {draftingForMsgId === `${msg.id}:revision` ? 'Drafting…' : '+ Revision'}
                              </button>
                            </div>
                          ) : (
                            <span />
                          )}

                          <div className="flex items-center gap-1.5 ml-auto shrink-0">
                            <span className="text-[13.5px] text-zinc-500 font-space tabular-nums mr-1.5">
                              {msg.timestamp}
                            </span>
                            <button
                              type="button"
                              onClick={() => handleCopyMessage(msg)}
                              className={`h-9 px-3 rounded-lg hover:bg-white/[0.06] text-zinc-300 hover:text-white text-[14px] font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer ${FOCUS_RING}`}
                            >
                              {copiedMessageId === msg.id ? (
                                <Check className="w-4 h-4 text-emerald-400" aria-hidden="true" />
                              ) : (
                                <Copy className="w-4 h-4" aria-hidden="true" />
                              )}
                              <span>{copiedMessageId === msg.id ? 'Copied' : 'Copy'}</span>
                            </button>
                            {reportedIds.has(msg.id) ? (
                              <span className="text-[14px] font-semibold text-emerald-400 px-3">
                                Reported
                              </span>
                            ) : (
                              <button
                                type="button"
                                onClick={() => {
                                  setReportingMessageId((cur) => (cur === msg.id ? null : msg.id));
                                  setReportText('');
                                }}
                                className={`h-9 px-3 rounded-lg hover:bg-white/[0.06] text-zinc-300 hover:text-white text-[14px] font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer ${FOCUS_RING}`}
                                title="Report an issue with this answer"
                              >
                                <Flag className="w-4 h-4" aria-hidden="true" />
                                <span>Report</span>
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                  );
                })}

                {activeV83Run && activeV83Run.conversationId === activeId && (
                  <div
                    className="rounded-xl border border-sky-400/25 bg-sky-500/[0.06] px-4 py-3 flex items-center justify-between gap-3"
                    role="status"
                    aria-live="polite"
                  >
                    <div className="flex items-center gap-2.5 text-[14px] text-sky-200">
                      <Clock className="w-4 h-4 text-sky-400 shrink-0" aria-hidden="true" />
                      <span>{formatV83RunProgressLabel(activeV83Run.studentVisibleState)}</span>
                    </div>
                    <button
                      type="button"
                      disabled={cancellingV83RunId === activeV83Run.runId}
                      onClick={() => void handleCancelV83Run(activeV83Run.runId)}
                      className={`text-[13px] font-semibold text-zinc-300 hover:text-white px-2.5 py-1 rounded-lg border border-white/15 cursor-pointer disabled:opacity-50 ${FOCUS_RING}`}
                    >
                      {cancellingV83RunId === activeV83Run.runId ? 'Cancelling…' : 'Cancel'}
                    </button>
                  </div>
                )}

                {isThinking && (() => {
                  const activeTransient =
                    transientStream && transientStream.conversationId === activeId ? transientStream : null;
                  return (
                    <div
                      role="status"
                      aria-live="polite"
                      aria-atomic="false"
                      className="space-y-2 rounded-xl border border-white/[0.10] bg-[#050507] px-4 py-3"
                    >
                      <p className="text-[15px] font-semibold text-zinc-200">
                        {formatProgressStageLabel(activeTransient?.stage ?? null)}
                      </p>
                      {activeTransient && activeTransient.citations.length > 0 && (
                        <div className="flex flex-wrap items-center gap-2 text-[13px] text-zinc-300">
                          <span className="font-semibold text-zinc-400">
                            Checking {activeTransient.citations.length} course passage{activeTransient.citations.length > 1 ? 's' : ''}:
                          </span>
                          {activeTransient.citations.slice(0, 3).map((cit, idx) => (
                            <span
                              key={`${cit.documentId}:${cit.page}:${idx}`}
                              className="inline-flex items-center gap-1 rounded-full border border-white/[0.12] bg-black px-2.5 py-0.5 text-zinc-200"
                            >
                              <span className="max-w-[180px] truncate">{cit.title}</span>
                              <span className="text-zinc-400 tabular-nums">p. {cit.page}</span>
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })()}
                <div ref={messagesEndRef} />
              </div>
            </div>

            <div className="px-4 sm:px-8 pb-6 pt-3.5 shrink-0 border-t border-white/[0.08] bg-black">
              {renderPendingStrip('max-w-[840px]')}
              {renderComposer('max-w-[840px]', 'Ask a follow-up, check your work, or plan your study…')}
            </div>
          </>
        )}
      </div>
      <AiHistorySidebar
        isOpen={isHistorySidebarOpen}
        conversations={conversations}
        activeConvId={activeConvId}
        subjects={subjects}
        onSelect={selectChat}
        onDelete={handleDeleteConversation}
        onCreateNew={handleCreateNewChat}
        onMinimize={() => setIsHistorySidebarOpen(false)}
      />
      {picker && <Suspense fallback={<p role="status" className="sr-only">Loading sources…</p>}>
        <SourcePicker
          initial={picker}
          selectedId={source?.id}
          onPick={selectSource}
          close={() => setPicker(undefined)}
        />
      </Suspense>}
      {isMemoryDrawerOpen && <Suspense fallback={<p role="status" className="sr-only">Loading preferences…</p>}>
        <TutorMemoryDrawer onClose={() => setIsMemoryDrawerOpen(false)} />
      </Suspense>}
    </div>
  );
};
