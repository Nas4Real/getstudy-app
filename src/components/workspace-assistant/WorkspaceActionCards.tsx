'use client';

import Link from 'next/link';
import { memo, useId, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  Calendar,
  CalendarClock,
  Check,
  CheckSquare,
  ChevronRight,
  Circle,
  Clock,
  FileCheck2,
  FileUp,
  Folder,
  FolderInput,
  FolderPlus,
  Hash,
  Loader2,
  MapPin,
  Pencil,
  Repeat,
  RotateCcw,
  ShieldCheck,
  Trash2,
  Undo2,
  User,
  X,
} from 'lucide-react';
import type {
  WorkspaceActionKind,
  WorkspaceActionProposal,
  WorkspaceFolderSummary,
} from '@/lib/workspace-assistant/types';
import { documentCategories, type DocumentCategory } from '@/lib/workspace/documents';
import {
  DESTRUCTIVE_PILL,
  FOCUS_RING,
  NUMERAL_STYLE,
  PRIMARY_PILL,
  SECONDARY_PILL,
} from '../common/uiTokens';

export type ActionCardStatus = 'pending' | 'applied' | 'cancelled' | 'failed' | 'undone';

export interface ActionItemOutcome {
  readonly status: ActionCardStatus;
  readonly error?: string | null;
}

export interface ActionDeepLink {
  readonly href: string;
  readonly label: string;
}

export interface SaveDocOverride {
  readonly title?: string;
  readonly folderId?: string | null;
  readonly useFolderRef?: boolean;
  readonly category?: DocumentCategory;
}

interface WorkspaceActionCardsProps {
  readonly messageId: string;
  readonly actions: readonly WorkspaceActionProposal[];
  readonly warnings?: readonly string[];
  readonly folders?: readonly WorkspaceFolderSummary[];
  readonly reservedActionIds?: ReadonlySet<string>;
  readonly outcomes: Readonly<Record<string, ActionItemOutcome>>;
  readonly busy: boolean;
  readonly undoableCount?: number;
  readonly deepLinks?: readonly ActionDeepLink[];
  readonly onConfirmSelected: (actions: readonly WorkspaceActionProposal[]) => void;
  readonly onCancelAll: (actions: readonly WorkspaceActionProposal[]) => void;
  readonly onUndoApplied?: () => void;
}

interface KindStyle {
  readonly label: string;
  readonly badgeClass: string;
  readonly Icon: typeof Calendar;
}

const UTC_WEEKDAY_FMT = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: 'UTC' });
const UTC_DAY_MONTH_FMT = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

function kindMeta(kind: WorkspaceActionKind, payload?: Readonly<Record<string, unknown>>): KindStyle {
  switch (kind) {
    case 'create_session': {
      if (payload?.kind === 'exam') {
        return {
          label: 'Exam',
          badgeClass: 'border-rose-500/30 bg-rose-500/12 text-rose-300',
          Icon: Calendar,
        };
      }
      const subKind = payload?.kind === 'revision' ? 'Revision' : 'Class';
      return {
        label: subKind,
        badgeClass: 'border-sky-500/25 bg-sky-500/10 text-sky-300',
        Icon: Calendar,
      };
    }
    case 'create_exam':
      return {
        label: 'Exam',
        badgeClass: 'border-rose-500/30 bg-rose-500/12 text-rose-300',
        Icon: Calendar,
      };
    case 'update_event': {
      const hasNewTime = typeof payload?.localDate === 'string' && payload.localDate.length > 0;
      return {
        label: hasNewTime ? 'Reschedule' : 'Update event',
        badgeClass: 'border-amber-500/25 bg-amber-500/10 text-amber-300',
        Icon: Calendar,
      };
    }
    case 'delete_event':
      return {
        label: 'Delete event',
        badgeClass: 'border-red-500/30 bg-red-500/12 text-red-300',
        Icon: Trash2,
      };
    case 'create_task':
      return {
        label: 'New task',
        badgeClass: 'border-emerald-500/25 bg-emerald-500/10 text-emerald-300',
        Icon: CheckSquare,
      };
    case 'update_task':
      return {
        label: 'Update task',
        badgeClass: 'border-amber-500/25 bg-amber-500/10 text-amber-300',
        Icon: CheckSquare,
      };
    case 'complete_task':
      if (payload?.completed === false) {
        return {
          label: 'Reopen task',
          badgeClass: 'border-amber-500/25 bg-amber-500/10 text-amber-300',
          Icon: RotateCcw,
        };
      }
      return {
        label: 'Complete task',
        badgeClass: 'border-emerald-500/25 bg-emerald-500/10 text-emerald-300',
        Icon: CheckSquare,
      };
    case 'delete_task':
      return {
        label: 'Delete task',
        badgeClass: 'border-red-500/30 bg-red-500/12 text-red-300',
        Icon: Trash2,
      };
    case 'create_subject':
      return {
        label: 'New subject',
        badgeClass: 'border-violet-500/25 bg-violet-500/10 text-violet-300',
        Icon: BookOpen,
      };
    case 'create_chapter':
      return {
        label: 'New chapter',
        badgeClass: 'border-violet-500/25 bg-violet-500/10 text-violet-300',
        Icon: BookOpen,
      };
    case 'update_chapter':
      return {
        label: 'Update chapter',
        badgeClass: 'border-amber-500/25 bg-amber-500/10 text-amber-300',
        Icon: BookOpen,
      };
    case 'delete_chapter':
      return {
        label: 'Delete chapter',
        badgeClass: 'border-red-500/30 bg-red-500/12 text-red-300',
        Icon: Trash2,
      };
    case 'create_folder':
      return {
        label: 'New folder',
        badgeClass: 'border-cyan-500/25 bg-cyan-500/10 text-cyan-300',
        Icon: FolderPlus,
      };
    case 'save_staged_document':
      return {
        label: 'File document',
        badgeClass: 'border-emerald-500/25 bg-emerald-500/10 text-emerald-300',
        Icon: FileUp,
      };
    case 'move_document':
      return {
        label: 'Organize file',
        badgeClass: 'border-cyan-500/25 bg-cyan-500/10 text-cyan-300',
        Icon: FolderInput,
      };
  }
}

function formatDateChip(isoDate: string): { readonly weekday: string; readonly dayMonth: string } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!m) return null;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0));
  if (!Number.isFinite(dt.getTime())) return null;
  return {
    weekday: UTC_WEEKDAY_FMT.format(dt),
    dayMonth: UTC_DAY_MONTH_FMT.format(dt),
  };
}

function resolvePrimaryTitle(action: WorkspaceActionProposal): string {
  const p = action.payload;
  const str = (key: string) => (typeof p[key] === 'string' && (p[key] as string).trim() ? (p[key] as string).trim() : null);

  switch (action.kind) {
    case 'create_session':
    case 'create_exam':
    case 'create_task':
    case 'save_staged_document':
      return str('title') ?? action.summary;
    case 'create_subject':
    case 'create_folder':
      return str('name') ?? action.summary;
    case 'create_chapter': {
      const num = typeof p.number === 'number' ? `Ch. ${p.number} — ` : '';
      const title = str('title');
      return title ? `${num}${title}` : action.summary;
    }
    case 'update_event':
    case 'update_task':
    case 'update_chapter':
    case 'move_document':
      return str('title') ?? str('targetTitle') ?? action.summary;
    case 'delete_event':
    case 'delete_task':
    case 'complete_task':
    case 'delete_chapter':
      return str('targetTitle') ?? action.summary;
  }
}

function priorityStyle(priority: string): { readonly label: string; readonly cls: string } {
  const norm = priority.toLowerCase();
  if (norm === 'high') {
    return { label: 'High priority', cls: 'border-red-500/30 bg-red-500/12 text-red-300' };
  }
  if (norm === 'medium') {
    return { label: 'Medium', cls: 'border-amber-500/25 bg-amber-500/10 text-amber-300' };
  }
  return { label: 'Low', cls: 'border-white/[0.12] bg-white/[0.05] text-zinc-300' };
}

function levelStyle(level: string): { readonly label: string; readonly cls: string } {
  const norm = level.toLowerCase();
  if (norm === 'mastered') {
    return { label: 'Mastered', cls: 'border-[#facc15]/35 bg-[#facc15]/12 text-[#facc15]' };
  }
  if (norm === 'intermediate') {
    return { label: 'Intermediate', cls: 'border-sky-500/25 bg-sky-500/10 text-sky-300' };
  }
  if (norm === 'beginner') {
    return { label: 'Beginner', cls: 'border-amber-500/25 bg-amber-500/10 text-amber-300' };
  }
  return { label: 'Not started', cls: 'border-white/[0.12] bg-white/[0.05] text-zinc-300' };
}

function FolderPathTrail({ path }: { readonly path: string }) {
  const parts = path.split('/').map((s) => s.trim()).filter(Boolean);
  return (
    <span className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-white/[0.10] bg-black px-2.5 py-1 text-[12.5px] text-zinc-200">
      <Folder className="w-3.5 h-3.5 text-cyan-400 shrink-0" aria-hidden="true" />
      {parts.map((part, idx) => (
        <span key={idx} className="inline-flex items-center gap-1">
          {idx > 0 && <ChevronRight className="w-3 h-3 text-zinc-500 shrink-0" aria-hidden="true" />}
          <span className={idx === parts.length - 1 ? 'font-semibold text-white' : 'text-zinc-400'}>
            {part}
          </span>
        </span>
      ))}
    </span>
  );
}

function summarizeBatchBreakdown(actions: readonly WorkspaceActionProposal[]): string {
  const counts: { label: string; n: number }[] = [];
  const tally = (predicate: (a: WorkspaceActionProposal) => boolean, singular: string, plural: string) => {
    const n = actions.filter(predicate).length;
    if (n > 0) counts.push({ label: n === 1 ? singular : plural, n });
  };
  tally(
    (a) =>
      (a.kind === 'create_session' && a.payload.kind !== 'exam') ||
      a.kind === 'update_event' ||
      a.kind === 'delete_event',
    'session',
    'sessions',
  );
  tally(
    (a) => a.kind === 'create_exam' || (a.kind === 'create_session' && a.payload.kind === 'exam'),
    'exam',
    'exams',
  );
  tally((a) => a.kind === 'create_task' || a.kind === 'update_task' || a.kind === 'complete_task' || a.kind === 'delete_task', 'task', 'tasks');
  tally((a) => a.kind === 'save_staged_document' || a.kind === 'move_document', 'document', 'documents');
  tally((a) => a.kind === 'create_folder', 'folder', 'folders');
  tally((a) => a.kind === 'create_subject', 'subject', 'subjects');
  tally((a) => a.kind === 'create_chapter' || a.kind === 'update_chapter' || a.kind === 'delete_chapter', 'chapter', 'chapters');
  return counts.map((c) => `${c.n} ${c.label}`).join(' · ');
}

export const WorkspaceActionCards = memo(function WorkspaceActionCards({
  messageId,
  actions,
  warnings,
  folders = [],
  reservedActionIds,
  outcomes,
  busy,
  undoableCount = 0,
  deepLinks = [],
  onConfirmSelected,
  onCancelAll,
  onUndoApplied,
}: WorkspaceActionCardsProps) {
  const idPrefix = useId();
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(
    () => new Set(actions.map((a) => a.id)),
  );
  const [editingActionId, setEditingActionId] = useState<string | null>(null);
  const [docOverrides, setDocOverrides] = useState<Readonly<Record<string, SaveDocOverride>>>({});

  const pendingActions = actions.filter((a) => {
    const st = outcomes[a.id]?.status;
    return !st || st === 'pending' || st === 'failed';
  });
  const selectedPending = pendingActions.filter((a) => selectedIds.has(a.id));
  const hasDestructiveSelected = selectedPending.some((a) => a.destructive);
  const allApplied = actions.length > 0 && actions.every((a) => outcomes[a.id]?.status === 'applied');
  const allCancelled = actions.length > 0 && actions.every((a) => outcomes[a.id]?.status === 'cancelled');
  const allUndone = actions.length > 0 && actions.every((a) => outcomes[a.id]?.status === 'undone');
  const hasAnyApplied = actions.some((a) => outcomes[a.id]?.status === 'applied');
  const allPendingSelected = pendingActions.length > 0 && selectedPending.length === pendingActions.length;

  function toggleId(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleAllPending() {
    if (allPendingSelected) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const a of pendingActions) next.delete(a.id);
        return next;
      });
    } else {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const a of pendingActions) next.add(a.id);
        return next;
      });
    }
  }

  function applyOverrideToAction(action: WorkspaceActionProposal): WorkspaceActionProposal {
    if (action.kind !== 'save_staged_document') return action;
    const ov = docOverrides[action.id];
    if (!ov) return action;
    const nextPayload: Record<string, unknown> = { ...action.payload };
    if (typeof ov.title === 'string' && ov.title.trim()) {
      nextPayload.title = ov.title.trim();
    }
    if (ov.category) {
      nextPayload.category = ov.category;
    }
    if (ov.useFolderRef === false) {
      nextPayload.folderId = ov.folderId ?? null;
      nextPayload.folderRef = null;
      const found = folders.find((f) => f.id === (ov.folderId ?? null));
      nextPayload.folderPath = found?.path ?? 'Documents';
    }
    return {
      ...action,
      summary: `Save "${String(nextPayload.title ?? action.payload.fileName ?? 'Document')}" to ${String(nextPayload.folderPath ?? 'Documents')}`,
      payload: nextPayload,
    };
  }

  const singleSaveDoc =
    selectedPending.length === 1 && selectedPending[0]?.kind === 'save_staged_document';
  const allSelectedDestructive =
    selectedPending.length > 0 && selectedPending.every((a) => a.destructive);
  const confirmLabel = singleSaveDoc
    ? 'Save to Documents'
    : selectedPending.length === 1
      ? hasDestructiveSelected
        ? 'Confirm delete'
        : 'Confirm change'
      : allSelectedDestructive
        ? `Delete ${selectedPending.length} items`
        : hasDestructiveSelected
          ? `Apply ${selectedPending.length} changes (incl. delete)`
          : `Confirm ${selectedPending.length} changes`;

  const headerTitle = allApplied
    ? 'Workspace updated'
    : allCancelled
      ? 'Proposal skipped'
      : allUndone
        ? 'Changes undone'
        : actions.length === 1
          ? 'Review proposed change'
          : `Review ${actions.length} proposed changes`;

  const breakdown = summarizeBatchBreakdown(actions);

  return (
    <div
      data-testid={`action-plan-${messageId}`}
      className="mt-4 rounded-2xl border border-white/[0.14] bg-[#050507] overflow-hidden"
    >
      {/* Header Band */}
      <div className="px-4 sm:px-5 py-3.5 bg-black border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2.5 min-w-0">
          <p className="text-[14.5px] font-bold tracking-[-0.01em] text-white">
            {headerTitle}
          </p>
          {breakdown && (
            <span
              style={NUMERAL_STYLE}
              className="text-[12.5px] text-zinc-400 tabular-nums"
            >
              · {breakdown}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2.5 shrink-0">
          {pendingActions.length > 0 && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/25 bg-amber-500/10 px-2.5 py-0.5 text-[12px] font-semibold text-amber-300">
              <span className="h-1.5 w-1.5 rounded-full bg-amber-400" aria-hidden="true" />
              <span>Needs confirmation</span>
            </span>
          )}
          {pendingActions.length > 1 && (
            <button
              type="button"
              disabled={busy}
              onClick={toggleAllPending}
              className={`min-h-8 px-2.5 rounded-lg text-[12.5px] font-semibold text-zinc-300 hover:text-white hover:bg-white/[0.06] transition-colors cursor-pointer disabled:opacity-50 ${FOCUS_RING}`}
            >
              {allPendingSelected ? 'Deselect all' : 'Select all'}
            </button>
          )}
          {allApplied && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/12 px-2.5 py-0.5 text-[12px] font-semibold text-emerald-300">
              <Check className="w-3.5 h-3.5 stroke-[2.5]" aria-hidden="true" />
              <span>All applied</span>
            </span>
          )}
          {allCancelled && (
            <span className="rounded-full border border-white/[0.10] bg-white/[0.04] px-2.5 py-0.5 text-[12px] font-semibold text-zinc-400">
              Cancelled
            </span>
          )}
          {allUndone && (
            <span className="rounded-full border border-white/[0.12] bg-white/[0.05] px-2.5 py-0.5 text-[12px] font-semibold text-zinc-300">
              Undone
            </span>
          )}
        </div>
      </div>

      {/* Action Rows */}
      <div className="divide-y divide-white/[0.07] max-h-[480px] overflow-y-auto">
        {actions.map((rawAction, actionIdx) => {
          const action = applyOverrideToAction(rawAction);
          const p = action.payload;
          const outcome = outcomes[action.id];
          const status = outcome?.status ?? 'pending';
          const isPendingOrFailed = status === 'pending' || status === 'failed';
          const checked = selectedIds.has(action.id);
          const { label, badgeClass, Icon } = kindMeta(action.kind, p);
          const primaryTitle = resolvePrimaryTitle(action);

          const hasScheduleSlot =
            (action.kind === 'create_session' ||
              action.kind === 'create_exam' ||
              action.kind === 'update_event') &&
            typeof p.localDate === 'string' &&
            typeof p.localStartTime === 'string' &&
            typeof p.localEndTime === 'string';
          const dateChip = hasScheduleSlot ? formatDateChip(p.localDate as string) : null;

          const repeatWeeks =
            action.kind === 'create_session' &&
            typeof p.repeatWeeks === 'number' &&
            p.repeatWeeks > 1
              ? p.repeatWeeks
              : null;

          const subtasks =
            action.kind === 'create_task' && Array.isArray(p.subtasks)
              ? (p.subtasks as string[])
              : [];

          const isReservedDoc = reservedActionIds?.has(action.id) === true;
          const isEditing =
            editingActionId === action.id &&
            action.kind === 'save_staged_document' &&
            isPendingOrFailed &&
            !isReservedDoc;
          const ov = docOverrides[action.id];
          const hasProposedNewFolderRef =
            typeof rawAction.payload.folderRef === 'string' && rawAction.payload.folderRef.length > 0;

          const dueChip =
            (action.kind === 'create_task' || action.kind === 'update_task') &&
            typeof p.dueDate === 'string'
              ? formatDateChip(p.dueDate)
              : null;
          const prio =
            (action.kind === 'create_task' || action.kind === 'update_task') &&
            typeof p.priority === 'string'
              ? priorityStyle(p.priority)
              : null;
          const chapterLevel =
            (action.kind === 'update_chapter' || action.kind === 'create_chapter') &&
            typeof p.level === 'string' &&
            p.level
              ? levelStyle(p.level)
              : null;

          const categoryLabel =
            (action.kind === 'save_staged_document' || action.kind === 'move_document') &&
            typeof p.category === 'string' &&
            Object.hasOwn(documentCategories, p.category)
              ? documentCategories[p.category as DocumentCategory]
              : null;

          const descriptionText =
            typeof p.description === 'string' && p.description.trim() ? p.description.trim() : null;

          const titleFieldId = `${idPrefix}-doc-title-${actionIdx}`;
          const folderFieldId = `${idPrefix}-doc-folder-${actionIdx}`;
          const catFieldId = `${idPrefix}-doc-cat-${actionIdx}`;

          return (
            <div
              key={action.id}
              className={`px-4 sm:px-5 py-4 flex items-start gap-3.5 transition-colors ${
                action.destructive && isPendingOrFailed
                  ? 'bg-red-500/[0.045]'
                  : isPendingOrFailed && !checked
                    ? 'bg-black/40'
                    : 'hover:bg-white/[0.015]'
              }`}
            >
              {/* Selection / Status Control (36x36 hit area around 20x20 box) */}
              {isPendingOrFailed ? (
                <label className="relative -m-2 p-2 mt-[-6px] inline-flex items-center justify-center shrink-0 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={busy}
                    onChange={() => toggleId(action.id)}
                    aria-label={`Select action: ${primaryTitle}`}
                    className="peer sr-only"
                  />
                  <span
                    className={`h-5 w-5 rounded-md border flex items-center justify-center transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-white/45 peer-focus-visible:ring-offset-1 peer-focus-visible:ring-offset-[#050507] ${
                      checked
                        ? action.destructive
                          ? 'border-red-500 bg-red-500 text-white'
                          : 'border-white bg-white text-black'
                        : 'border-white/30 bg-black hover:border-white/55 text-transparent'
                    }`}
                  >
                    <Check className="w-3.5 h-3.5 stroke-[3]" aria-hidden="true" />
                  </span>
                </label>
              ) : (
                <span
                  aria-hidden="true"
                  className={`mt-0.5 h-5 w-5 rounded-md border flex items-center justify-center shrink-0 ${
                    status === 'applied'
                      ? 'border-emerald-500/35 bg-emerald-500/15 text-emerald-400'
                      : 'border-white/[0.12] bg-white/[0.04] text-zinc-400'
                  }`}
                >
                  {status === 'applied' ? (
                    <Check className="w-3.5 h-3.5 stroke-[2.75]" />
                  ) : (
                    <X className="w-3.5 h-3.5" />
                  )}
                </span>
              )}

              {/* Optional Calendar Date/Time Tile for Sessions & Exams */}
              {hasScheduleSlot && dateChip && (
                <div
                  style={NUMERAL_STYLE}
                  className={`hidden sm:flex flex-col items-center justify-center min-w-[92px] rounded-xl border px-2.5 py-2 text-center shrink-0 tabular-nums ${
                    action.kind === 'create_exam' || (action.kind === 'create_session' && p.kind === 'exam')
                      ? 'border-rose-500/25 bg-rose-500/[0.07]'
                      : action.kind === 'update_event'
                        ? 'border-amber-500/25 bg-amber-500/[0.06]'
                        : 'border-white/[0.10] bg-black'
                  }`}
                >
                  <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-zinc-300">
                    {dateChip.weekday} · {dateChip.dayMonth}
                  </span>
                  <span className="mt-0.5 text-[13px] font-bold text-white">
                    {String(p.localStartTime)}–{String(p.localEndTime)}
                  </span>
                </div>
              )}

              {/* Resource Content */}
              <div className="min-w-0 flex-1 space-y-2">
                {/* Top badge row */}
                <div className="flex flex-wrap items-center gap-1.5">
                  <span
                    className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11.5px] font-semibold ${badgeClass}`}
                  >
                    <Icon className="w-3 h-3" aria-hidden="true" />
                    <span>{label}</span>
                  </span>

                  {repeatWeeks && (
                    <span
                      style={NUMERAL_STYLE}
                      className="inline-flex items-center gap-1 rounded-md border border-sky-500/25 bg-sky-500/10 px-2 py-0.5 text-[11.5px] font-semibold text-sky-300 tabular-nums"
                    >
                      <Repeat className="w-3 h-3" aria-hidden="true" />
                      <span>Every week ×{repeatWeeks}</span>
                    </span>
                  )}

                  {prio && (
                    <span
                      className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11.5px] font-semibold ${prio.cls}`}
                    >
                      {prio.label}
                    </span>
                  )}

                  {chapterLevel && (
                    <span
                      className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11.5px] font-semibold ${chapterLevel.cls}`}
                    >
                      {action.kind === 'update_chapter' && (
                        <ArrowRight className="w-3 h-3" aria-hidden="true" />
                      )}
                      <span>{chapterLevel.label}</span>
                    </span>
                  )}

                  {categoryLabel && (
                    <span className="inline-flex items-center rounded-md border border-white/[0.10] bg-white/[0.04] px-2 py-0.5 text-[11.5px] font-medium text-zinc-300">
                      {categoryLabel}
                    </span>
                  )}

                  {action.kind === 'update_task' && typeof p.completed === 'boolean' && (
                    <span
                      className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11.5px] font-semibold ${
                        p.completed
                          ? 'border-emerald-500/25 bg-emerald-500/10 text-emerald-300'
                          : 'border-amber-500/25 bg-amber-500/10 text-amber-300'
                      }`}
                    >
                      <Check className="w-3 h-3" aria-hidden="true" />
                      <span>{p.completed ? 'Mark completed' : 'Mark pending'}</span>
                    </span>
                  )}

                  {action.kind === 'update_event' && typeof p.attended === 'boolean' && (
                    <span
                      className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11.5px] font-semibold ${
                        p.attended
                          ? 'border-emerald-500/25 bg-emerald-500/10 text-emerald-300'
                          : 'border-amber-500/25 bg-amber-500/10 text-amber-300'
                      }`}
                    >
                      <Check className="w-3 h-3" aria-hidden="true" />
                      <span>{p.attended ? 'Mark attended' : 'Mark missed'}</span>
                    </span>
                  )}

                  {action.destructive && (
                    <span className="inline-flex items-center gap-1 rounded-md border border-red-500/35 bg-red-500/15 px-2 py-0.5 text-[11.5px] font-semibold text-red-300">
                      <AlertTriangle className="w-3 h-3" aria-hidden="true" />
                      <span>Destructive</span>
                    </span>
                  )}

                  {action.kind === 'save_staged_document' && isPendingOrFailed && !isReservedDoc && (
                    <button
                      type="button"
                      disabled={busy}
                      aria-expanded={isEditing}
                      onClick={() => setEditingActionId(isEditing ? null : action.id)}
                      className={`ml-auto inline-flex items-center gap-1.5 h-8 rounded-lg border border-white/[0.12] bg-black hover:bg-white/[0.08] px-2.5 text-[12px] font-semibold text-zinc-300 hover:text-white transition-colors cursor-pointer ${FOCUS_RING}`}
                    >
                      <Pencil className="w-3 h-3" aria-hidden="true" />
                      <span>{isEditing ? 'Done' : 'Edit'}</span>
                    </button>
                  )}
                </div>

                {/* Primary Resource Title */}
                <p
                  className={`text-[15.5px] font-semibold leading-snug break-words ${
                    isPendingOrFailed && !checked ? 'text-zinc-300' : 'text-white'
                  }`}
                >
                  {primaryTitle}
                </p>

                {/* Mobile schedule chip */}
                {hasScheduleSlot && dateChip && (
                  <div
                    style={NUMERAL_STYLE}
                    className="sm:hidden inline-flex items-center gap-1.5 rounded-lg border border-white/[0.10] bg-black px-2.5 py-1 text-[12.5px] font-semibold text-zinc-200 tabular-nums"
                  >
                    <Clock className="w-3.5 h-3.5 text-sky-400" aria-hidden="true" />
                    <span>
                      {dateChip.weekday}, {dateChip.dayMonth} · {String(p.localStartTime)}–{String(p.localEndTime)}
                    </span>
                  </div>
                )}

                {/* Structured Metadata Chips */}
                <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1.5 text-[13px] text-zinc-400">
                  {dueChip && (
                    <span
                      style={NUMERAL_STYLE}
                      className="inline-flex items-center gap-1.5 text-zinc-200 font-medium tabular-nums"
                    >
                      <CalendarClock className="w-3.5 h-3.5 text-emerald-400 shrink-0" aria-hidden="true" />
                      <span>Due {dueChip.weekday}, {dueChip.dayMonth}</span>
                    </span>
                  )}

                  {typeof p.subjectName === 'string' && p.subjectName && (
                    <span className="inline-flex items-center gap-1.5">
                      <BookOpen className="w-3.5 h-3.5 text-zinc-400 shrink-0" aria-hidden="true" />
                      <span className="text-zinc-200">{p.subjectName}</span>
                    </span>
                  )}

                  {typeof p.code === 'string' && p.code && (
                    <span
                      style={NUMERAL_STYLE}
                      className="inline-flex items-center gap-1 rounded border border-white/[0.10] bg-black px-1.5 py-0.5 text-[12px] font-semibold text-zinc-200 tabular-nums"
                    >
                      {p.code}
                    </span>
                  )}

                  {typeof p.room === 'string' && p.room && (
                    <span className="inline-flex items-center gap-1.5">
                      <MapPin className="w-3.5 h-3.5 text-zinc-400 shrink-0" aria-hidden="true" />
                      <span>{p.room}</span>
                    </span>
                  )}

                  {typeof p.professor === 'string' && p.professor && (
                    <span className="inline-flex items-center gap-1.5">
                      <User className="w-3.5 h-3.5 text-zinc-400 shrink-0" aria-hidden="true" />
                      <span>{p.professor}</span>
                    </span>
                  )}

                  {typeof p.coefficient === 'number' && (
                    <span style={NUMERAL_STYLE} className="inline-flex items-center gap-1 tabular-nums">
                      <Hash className="w-3.5 h-3.5 text-zinc-400 shrink-0" aria-hidden="true" />
                      <span>Coef {p.coefficient}</span>
                    </span>
                  )}

                  {typeof p.estimatedHours === 'number' && (
                    <span style={NUMERAL_STYLE} className="inline-flex items-center gap-1 tabular-nums">
                      <Clock className="w-3.5 h-3.5 text-zinc-400 shrink-0" aria-hidden="true" />
                      <span>{p.estimatedHours}h est.</span>
                    </span>
                  )}

                  {typeof p.difficulty === 'string' && p.difficulty && (
                    <span className="capitalize text-zinc-300">Difficulty: {p.difficulty}</span>
                  )}

                  {typeof p.allowedMaterial === 'string' && p.allowedMaterial && (
                    <span className="inline-flex items-center gap-1.5">
                      <FileCheck2 className="w-3.5 h-3.5 text-zinc-400 shrink-0" aria-hidden="true" />
                      <span className="truncate max-w-[280px]">{p.allowedMaterial}</span>
                    </span>
                  )}

                  {action.kind === 'save_staged_document' && typeof p.fileName === 'string' && (
                    <span className="font-mono text-[12px] text-zinc-300 truncate max-w-[240px]">
                      {p.fileName}
                    </span>
                  )}
                </div>

                {/* Optional Description Preview */}
                {descriptionText && (
                  <p className="text-[13px] text-zinc-300 leading-relaxed line-clamp-2 break-words">
                    {descriptionText}
                  </p>
                )}

                {/* Folder Destination Trail */}
                {(action.kind === 'save_staged_document' || action.kind === 'move_document') &&
                  typeof p.folderPath === 'string' && (
                    <div className="pt-0.5">
                      <FolderPathTrail path={p.folderPath} />
                    </div>
                  )}

                {action.kind === 'create_folder' && typeof p.parentFolderPath === 'string' && (
                  <div className="pt-0.5 flex items-center gap-2 text-[12.5px] text-zinc-400">
                    <span>Inside</span>
                    <FolderPathTrail path={p.parentFolderPath} />
                  </div>
                )}

                {/* Subtasks Checklist Preview */}
                {subtasks.length > 0 && (
                  <div className="mt-2 rounded-xl border border-white/[0.08] bg-black/70 px-3.5 py-2.5 space-y-1.5">
                    <p style={NUMERAL_STYLE} className="text-[12px] font-semibold text-zinc-400 tabular-nums">
                      {subtasks.length} subtask{subtasks.length === 1 ? '' : 's'} included
                    </p>
                    <ul className="space-y-1.5">
                      {subtasks.slice(0, 6).map((st, i) => (
                        <li key={i} className="flex items-start gap-2 text-[13px] text-zinc-200 leading-snug">
                          <Circle className="w-3.5 h-3.5 mt-0.5 text-zinc-500 shrink-0" aria-hidden="true" />
                          <span className="min-w-0 break-words">{st}</span>
                        </li>
                      ))}
                      {subtasks.length > 6 && (
                        <li style={NUMERAL_STYLE} className="text-[12px] text-zinc-400 pl-5 tabular-nums">
                          +{subtasks.length - 6} more subtasks
                        </li>
                      )}
                    </ul>
                  </div>
                )}

                {/* Conflict Warning */}
                {action.conflictWarning && isPendingOrFailed && (
                  <div className="inline-flex items-start gap-2 rounded-xl border border-amber-500/25 bg-amber-500/[0.08] px-3 py-2 text-[12.5px] font-medium text-amber-200">
                    <AlertTriangle className="w-3.5 h-3.5 mt-0.5 text-amber-400 shrink-0" aria-hidden="true" />
                    <span>{action.conflictWarning}</span>
                  </div>
                )}

                {/* Inline Document Override Editor */}
                {isEditing && (
                  <div className="mt-2.5 p-3.5 rounded-xl border border-white/[0.14] bg-black space-y-3">
                    <div className="space-y-1.5">
                      <label htmlFor={titleFieldId} className="block text-[12px] font-semibold text-zinc-300">
                        Document title
                      </label>
                      <input
                        id={titleFieldId}
                        type="text"
                        maxLength={200}
                        value={ov?.title ?? String(action.payload.title ?? '')}
                        onChange={(e) =>
                          setDocOverrides((prev) => ({
                            ...prev,
                            [action.id]: { ...prev[action.id], title: e.target.value },
                          }))
                        }
                        className={`w-full h-9 rounded-lg border border-white/[0.16] bg-[#050507] px-3 text-[13.5px] text-white ${FOCUS_RING}`}
                      />
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div className="space-y-1.5">
                        <label htmlFor={folderFieldId} className="block text-[12px] font-semibold text-zinc-300">
                          Destination folder
                        </label>
                        <select
                          id={folderFieldId}
                          value={
                            ov?.useFolderRef === false
                              ? ov.folderId ?? '__ROOT__'
                              : hasProposedNewFolderRef
                                ? '__PROPOSED_NEW__'
                                : String(rawAction.payload.folderId ?? '__ROOT__')
                          }
                          onChange={(e) => {
                            const val = e.target.value;
                            if (val === '__PROPOSED_NEW__') {
                              setDocOverrides((prev) => ({
                                ...prev,
                                [action.id]: { ...prev[action.id], useFolderRef: true },
                              }));
                            } else {
                              setDocOverrides((prev) => ({
                                ...prev,
                                [action.id]: {
                                  ...prev[action.id],
                                  useFolderRef: false,
                                  folderId: val === '__ROOT__' ? null : val,
                                },
                              }));
                            }
                          }}
                          className={`w-full h-9 rounded-lg border border-white/[0.16] bg-[#050507] px-2.5 text-[13.5px] text-white ${FOCUS_RING}`}
                        >
                          {hasProposedNewFolderRef && (
                            <option value="__PROPOSED_NEW__">
                              New: {String(rawAction.payload.folderPath ?? 'Proposed folder')}
                            </option>
                          )}
                          <option value="__ROOT__">Documents (Root)</option>
                          {folders
                            .filter((f) => f.id !== null)
                            .map((f) => (
                              <option key={f.id!} value={f.id!}>
                                {f.path}
                              </option>
                            ))}
                        </select>
                      </div>
                      <div className="space-y-1.5">
                        <label htmlFor={catFieldId} className="block text-[12px] font-semibold text-zinc-300">
                          Category
                        </label>
                        <select
                          id={catFieldId}
                          value={ov?.category ?? String(action.payload.category ?? 'course_notes')}
                          onChange={(e) =>
                            setDocOverrides((prev) => ({
                              ...prev,
                              [action.id]: {
                                ...prev[action.id],
                                category: e.target.value as DocumentCategory,
                              },
                            }))
                          }
                          className={`w-full h-9 rounded-lg border border-white/[0.16] bg-[#050507] px-2.5 text-[13.5px] text-white ${FOCUS_RING}`}
                        >
                          {Object.entries(documentCategories).map(([key, lbl]) => (
                            <option key={key} value={key}>
                              {lbl}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                  </div>
                )}

                {action.kind === 'save_staged_document' && status === 'pending' && (
                  <p className="inline-flex items-center gap-1.5 text-[12px] text-zinc-400">
                    <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" aria-hidden="true" />
                    <span>Not in Documents yet — uploads only when you confirm.</span>
                  </p>
                )}

                {outcome?.status === 'failed' && outcome.error && (
                  <p
                    role="alert"
                    className="inline-flex items-start gap-1.5 rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-1.5 text-[12.5px] font-medium text-red-300"
                  >
                    <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" aria-hidden="true" />
                    <span>{outcome.error}</span>
                  </p>
                )}
              </div>

              {/* Right-side Outcome Pill (only when settled) */}
              {status !== 'pending' && (
                <div className="shrink-0">
                  {status === 'applied' && (
                    <span className="inline-flex items-center rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-[12px] font-semibold text-emerald-300">
                      Applied
                    </span>
                  )}
                  {status === 'cancelled' && (
                    <span className="inline-flex items-center rounded-full border border-white/[0.10] bg-white/[0.04] px-2.5 py-0.5 text-[12px] font-semibold text-zinc-400">
                      Skipped
                    </span>
                  )}
                  {status === 'undone' && (
                    <span className="inline-flex items-center rounded-full border border-white/[0.12] bg-white/[0.05] px-2.5 py-0.5 text-[12px] font-semibold text-zinc-300">
                      Undone
                    </span>
                  )}
                  {status === 'failed' && (
                    <span className="inline-flex items-center rounded-full border border-red-500/30 bg-red-500/12 px-2.5 py-0.5 text-[12px] font-semibold text-red-300">
                      Failed
                    </span>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Warnings Band */}
      {warnings && warnings.length > 0 && (
        <div className="px-4 sm:px-5 py-3 bg-amber-500/[0.06] border-t border-white/[0.08] space-y-1.5">
          {warnings.map((w, idx) => (
            <p key={idx} className="flex items-start gap-2 text-[12.5px] text-amber-200/90">
              <AlertTriangle className="w-3.5 h-3.5 mt-0.5 text-amber-400 shrink-0" aria-hidden="true" />
              <span>{w}</span>
            </p>
          ))}
        </div>
      )}

      {/* Post-Apply Deep Links & Undo Band */}
      {hasAnyApplied && (deepLinks.length > 0 || (undoableCount > 0 && onUndoApplied)) && (
        <div className="px-4 sm:px-5 py-3 bg-black border-t border-white/[0.08] flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            {deepLinks.map((dl) => (
              <Link
                key={dl.href}
                href={dl.href}
                className={`${SECONDARY_PILL} h-8 px-3 text-[12.5px]`}
              >
                <span>{dl.label}</span>
                <ArrowUpRight className="w-3.5 h-3.5 text-zinc-400" aria-hidden="true" />
              </Link>
            ))}
          </div>
          {undoableCount > 0 && onUndoApplied && (
            <button
              type="button"
              disabled={busy}
              onClick={onUndoApplied}
              className={`${SECONDARY_PILL} h-8 px-3 text-[12.5px]`}
            >
              <Undo2 className="w-3.5 h-3.5" aria-hidden="true" />
              <span style={NUMERAL_STYLE} className="tabular-nums">
                Undo ({undoableCount})
              </span>
            </button>
          )}
        </div>
      )}

      {/* Confirmation Footer Band */}
      {pendingActions.length > 0 && (
        <div className="px-4 sm:px-5 py-3.5 bg-black border-t border-white/[0.08] flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <button
              type="button"
              disabled={busy}
              onClick={() => onCancelAll(pendingActions)}
              className={`${SECONDARY_PILL} h-10 px-4`}
            >
              Cancel
            </button>
            {pendingActions.length > 1 && (
              <span style={NUMERAL_STYLE} className="text-[12.5px] text-zinc-400 tabular-nums">
                {selectedPending.length} of {pendingActions.length} selected
              </span>
            )}
          </div>

          <button
            type="button"
            disabled={busy || selectedPending.length === 0}
            onClick={() => onConfirmSelected(selectedPending.map(applyOverrideToAction))}
            className={
              hasDestructiveSelected
                ? `${DESTRUCTIVE_PILL} h-10 px-5`
                : `${PRIMARY_PILL} h-10 px-5`
            }
          >
            {busy ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                <span>Applying…</span>
              </>
            ) : (
              <>
                {hasDestructiveSelected ? (
                  <Trash2 className="w-4 h-4" aria-hidden="true" />
                ) : (
                  <Check className="w-4 h-4 stroke-[2.5]" aria-hidden="true" />
                )}
                <span>{confirmLabel}</span>
              </>
            )}
          </button>
        </div>
      )}
    </div>
  );
});
