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
  Check,
  CheckSquare,
  ChevronRight,
  Circle,
  FileUp,
  Folder,
  FolderInput,
  FolderPlus,
  Loader2,
  Pencil,
  Repeat,
  RotateCcw,
  Trash2,
  Undo2,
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
        return { label: 'Exam', badgeClass: 'border-rose-500/35 bg-rose-500/15 text-rose-300', Icon: Calendar };
      }
      return {
        label: payload?.kind === 'revision' ? 'Revision' : 'Class',
        badgeClass: 'border-sky-500/30 bg-sky-500/[0.12] text-sky-300',
        Icon: Calendar,
      };
    }
    case 'create_exam':
      return { label: 'Exam', badgeClass: 'border-rose-500/35 bg-rose-500/15 text-rose-300', Icon: Calendar };
    case 'update_event': {
      const hasNewTime = typeof payload?.localDate === 'string' && payload.localDate.length > 0;
      return {
        label: hasNewTime ? 'Reschedule' : 'Update event',
        badgeClass: 'border-amber-500/30 bg-amber-500/[0.12] text-amber-300',
        Icon: Calendar,
      };
    }
    case 'delete_event':
      return { label: 'Delete event', badgeClass: 'border-red-500/35 bg-red-500/15 text-red-300', Icon: Trash2 };
    case 'create_task':
      return { label: 'Task', badgeClass: 'border-emerald-500/30 bg-emerald-500/[0.12] text-emerald-300', Icon: CheckSquare };
    case 'update_task':
      return { label: 'Update task', badgeClass: 'border-amber-500/30 bg-amber-500/[0.12] text-amber-300', Icon: CheckSquare };
    case 'complete_task':
      if (payload?.completed === false) {
        return { label: 'Reopen task', badgeClass: 'border-amber-500/30 bg-amber-500/[0.12] text-amber-300', Icon: RotateCcw };
      }
      return { label: 'Complete task', badgeClass: 'border-emerald-500/30 bg-emerald-500/[0.12] text-emerald-300', Icon: CheckSquare };
    case 'delete_task':
      return { label: 'Delete task', badgeClass: 'border-red-500/35 bg-red-500/15 text-red-300', Icon: Trash2 };
    case 'create_subject':
      return { label: 'Subject', badgeClass: 'border-violet-500/30 bg-violet-500/[0.12] text-violet-300', Icon: BookOpen };
    case 'create_chapter':
      return { label: 'Chapter', badgeClass: 'border-violet-500/30 bg-violet-500/[0.12] text-violet-300', Icon: BookOpen };
    case 'update_chapter':
      return { label: 'Update chapter', badgeClass: 'border-amber-500/30 bg-amber-500/[0.12] text-amber-300', Icon: BookOpen };
    case 'delete_chapter':
      return { label: 'Delete chapter', badgeClass: 'border-red-500/35 bg-red-500/15 text-red-300', Icon: Trash2 };
    case 'create_folder':
      return { label: 'Folder', badgeClass: 'border-cyan-500/30 bg-cyan-500/[0.12] text-cyan-300', Icon: FolderPlus };
    case 'save_staged_document':
      return { label: 'Save file', badgeClass: 'border-emerald-500/30 bg-emerald-500/[0.12] text-emerald-300', Icon: FileUp };
    case 'move_document':
      return { label: 'Move file', badgeClass: 'border-cyan-500/30 bg-cyan-500/[0.12] text-cyan-300', Icon: FolderInput };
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
    return { label: 'High', cls: 'border-red-500/35 bg-red-500/15 text-red-300' };
  }
  if (norm === 'medium') {
    return { label: 'Medium', cls: 'border-amber-500/30 bg-amber-500/[0.12] text-amber-300' };
  }
  return { label: 'Low', cls: 'border-white/[0.14] bg-white/[0.06] text-zinc-200' };
}

function levelStyle(level: string): { readonly label: string; readonly cls: string } {
  const norm = level.toLowerCase();
  if (norm === 'mastered') {
    return { label: 'Mastered', cls: 'border-[#facc15]/40 bg-[#facc15]/15 text-[#facc15]' };
  }
  if (norm === 'intermediate') {
    return { label: 'Intermediate', cls: 'border-sky-500/30 bg-sky-500/[0.12] text-sky-300' };
  }
  if (norm === 'beginner') {
    return { label: 'Beginner', cls: 'border-amber-500/30 bg-amber-500/[0.12] text-amber-300' };
  }
  return { label: 'Not started', cls: 'border-white/[0.14] bg-white/[0.06] text-zinc-200' };
}

function FolderPathTrail({ path }: { readonly path: string }) {
  const parts = path.split('/').map((s) => s.trim()).filter(Boolean);
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5 text-[14.5px] text-zinc-200">
      <Folder className="w-4 h-4 text-cyan-400 shrink-0" aria-hidden="true" />
      {parts.map((part, idx) => (
        <span key={idx} className="inline-flex items-center gap-1">
          {idx > 0 && <ChevronRight className="w-3.5 h-3.5 text-zinc-500 shrink-0" aria-hidden="true" />}
          <span className={idx === parts.length - 1 ? 'font-semibold text-white' : 'text-zinc-300'}>
            {part}
          </span>
        </span>
      ))}
    </span>
  );
}

/**
 * Returns only the 1-2 essential objective facts for an action row (no bloated metadata walls).
 */
function buildObjectiveSubtitle(action: WorkspaceActionProposal): readonly string[] {
  const p = action.payload;
  const parts: string[] = [];

  if (action.kind === 'create_session' || action.kind === 'create_exam' || action.kind === 'update_event') {
    if (typeof p.subjectName === 'string' && p.subjectName) parts.push(p.subjectName);
    if (typeof p.room === 'string' && p.room) parts.push(p.room);
    if (action.kind === 'update_event') {
      if (typeof p.professor === 'string' && p.professor) parts.push(p.professor);
      if (typeof p.description === 'string' && p.description.trim()) {
        const desc = p.description.trim();
        parts.push(desc.length > 80 ? `${desc.slice(0, 77)}…` : desc);
      }
    }
  } else if (action.kind === 'create_task' || action.kind === 'update_task' || action.kind === 'complete_task') {
    if (typeof p.dueDate === 'string') {
      const chip = formatDateChip(p.dueDate);
      parts.push(chip ? `Due ${chip.weekday}, ${chip.dayMonth}` : `Due ${p.dueDate}`);
    }
    if (typeof p.subjectName === 'string' && p.subjectName) parts.push(p.subjectName);
    if (action.kind === 'update_task' && typeof p.description === 'string' && p.description.trim()) {
      const desc = p.description.trim();
      parts.push(desc.length > 80 ? `${desc.slice(0, 77)}…` : desc);
    }
  } else if (action.kind === 'create_subject') {
    if (typeof p.code === 'string' && p.code) parts.push(p.code);
    if (typeof p.professor === 'string' && p.professor) parts.push(p.professor);
  } else if (action.kind === 'create_chapter' || action.kind === 'update_chapter') {
    if (typeof p.subjectName === 'string' && p.subjectName) parts.push(p.subjectName);
    if (action.kind === 'update_chapter') {
      if (typeof p.difficulty === 'string' && p.difficulty) parts.push(`Difficulty: ${p.difficulty}`);
      if (typeof p.estimatedHours === 'number') parts.push(`${p.estimatedHours}h`);
    }
  } else if (action.kind === 'save_staged_document' || action.kind === 'move_document') {
    if (typeof p.category === 'string' && Object.hasOwn(documentCategories, p.category)) {
      parts.push(documentCategories[p.category as DocumentCategory]);
    }
    if (typeof p.subjectName === 'string' && p.subjectName) parts.push(p.subjectName);
  }

  return parts;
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
        : 'Confirm'
      : allSelectedDestructive
        ? `Delete (${selectedPending.length})`
        : hasDestructiveSelected
          ? `Apply (${selectedPending.length}, incl. delete)`
          : `Confirm (${selectedPending.length})`;

  const headerTitle = allApplied
    ? 'Applied'
    : allCancelled
      ? 'Cancelled'
      : allUndone
        ? 'Undone'
        : actions.length === 1
          ? 'Confirm change'
          : `Confirm ${actions.length} changes`;

  return (
    <div
      data-testid={`action-plan-${messageId}`}
      className="mt-4 rounded-2xl border border-white/[0.16] bg-[#050507] overflow-hidden"
    >
      {/* Clean Objective Header */}
      <div className="px-5 py-3.5 bg-black border-b border-white/[0.10] flex flex-wrap items-center justify-between gap-2.5">
        <p className="text-[16px] font-bold tracking-[-0.01em] text-white">
          {headerTitle}
        </p>

        <div className="flex items-center gap-2.5 shrink-0">
          {pendingActions.length > 1 && (
            <button
              type="button"
              disabled={busy}
              onClick={toggleAllPending}
              className={`min-h-8 px-2.5 rounded-lg text-[13.5px] font-semibold text-zinc-300 hover:text-white hover:bg-white/[0.08] transition-colors cursor-pointer disabled:opacity-50 ${FOCUS_RING}`}
            >
              {allPendingSelected ? 'Deselect all' : 'Select all'}
            </button>
          )}
          {allApplied && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/35 bg-emerald-500/15 px-3 py-1 text-[13px] font-bold text-emerald-300">
              <Check className="w-4 h-4 stroke-[2.5]" aria-hidden="true" />
              <span>Done</span>
            </span>
          )}
          {allCancelled && (
            <span className="rounded-full border border-white/[0.12] bg-white/[0.05] px-3 py-1 text-[13px] font-semibold text-zinc-300">
              Skipped
            </span>
          )}
          {allUndone && (
            <span className="rounded-full border border-white/[0.14] bg-white/[0.06] px-3 py-1 text-[13px] font-semibold text-zinc-200">
              Undone
            </span>
          )}
        </div>
      </div>

      {/* Action Rows */}
      <div className="divide-y divide-white/[0.08] max-h-[520px] overflow-y-auto">
        {actions.map((rawAction, actionIdx) => {
          const action = applyOverrideToAction(rawAction);
          const p = action.payload;
          const outcome = outcomes[action.id];
          const status = outcome?.status ?? 'pending';
          const isPendingOrFailed = status === 'pending' || status === 'failed';
          const checked = selectedIds.has(action.id);
          const { label, badgeClass, Icon } = kindMeta(action.kind, p);
          const primaryTitle = resolvePrimaryTitle(action);
          const subtitleParts = buildObjectiveSubtitle(action);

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

          const titleFieldId = `${idPrefix}-doc-title-${actionIdx}`;
          const folderFieldId = `${idPrefix}-doc-folder-${actionIdx}`;
          const catFieldId = `${idPrefix}-doc-cat-${actionIdx}`;

          return (
            <div
              key={action.id}
              className={`px-5 py-4 flex items-start gap-4 transition-colors ${
                action.destructive && isPendingOrFailed
                  ? 'bg-red-500/[0.05]'
                  : isPendingOrFailed && !checked
                    ? 'bg-black/45'
                    : 'hover:bg-white/[0.02]'
              }`}
            >
              {/* Selection / Status Control (36x36 hit area around 20x20 box) */}
              {isPendingOrFailed ? (
                <label className="relative -m-2 p-2 mt-[-4px] inline-flex items-center justify-center shrink-0 cursor-pointer">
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
                        : 'border-white/35 bg-black hover:border-white/60 text-transparent'
                    }`}
                  >
                    <Check className="w-3.5 h-3.5 stroke-[3]" aria-hidden="true" />
                  </span>
                </label>
              ) : (
                <span
                  aria-hidden="true"
                  className={`mt-1 h-5 w-5 rounded-md border flex items-center justify-center shrink-0 ${
                    status === 'applied'
                      ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-400'
                      : 'border-white/[0.14] bg-white/[0.05] text-zinc-400'
                  }`}
                >
                  {status === 'applied' ? (
                    <Check className="w-3.5 h-3.5 stroke-[2.75]" />
                  ) : (
                    <X className="w-3.5 h-3.5" />
                  )}
                </span>
              )}

              {/* Resource Content */}
              <div className="min-w-0 flex-1 space-y-2">
                {/* Compact Tag Row */}
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-0.5 text-[12.5px] font-bold ${badgeClass}`}
                  >
                    <Icon className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>{label}</span>
                  </span>

                  {repeatWeeks && (
                    <span
                      style={NUMERAL_STYLE}
                      className="inline-flex items-center gap-1 rounded-md border border-sky-500/30 bg-sky-500/[0.12] px-2.5 py-0.5 text-[12.5px] font-bold text-sky-300 tabular-nums"
                    >
                      <Repeat className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>×{repeatWeeks} wks</span>
                    </span>
                  )}

                  {prio && (
                    <span
                      className={`inline-flex items-center rounded-md border px-2.5 py-0.5 text-[12.5px] font-bold ${prio.cls}`}
                    >
                      {prio.label}
                    </span>
                  )}

                  {chapterLevel && (
                    <span
                      className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-0.5 text-[12.5px] font-bold ${chapterLevel.cls}`}
                    >
                      {action.kind === 'update_chapter' && (
                        <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
                      )}
                      <span>{chapterLevel.label}</span>
                    </span>
                  )}

                  {action.kind === 'update_task' && typeof p.completed === 'boolean' && (
                    <span
                      className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-0.5 text-[12.5px] font-bold ${
                        p.completed
                          ? 'border-emerald-500/30 bg-emerald-500/[0.12] text-emerald-300'
                          : 'border-amber-500/30 bg-amber-500/[0.12] text-amber-300'
                      }`}
                    >
                      <span>{p.completed ? 'Mark done' : 'Mark pending'}</span>
                    </span>
                  )}

                  {action.kind === 'update_event' && typeof p.attended === 'boolean' && (
                    <span
                      className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-0.5 text-[12.5px] font-bold ${
                        p.attended
                          ? 'border-emerald-500/30 bg-emerald-500/[0.12] text-emerald-300'
                          : 'border-amber-500/30 bg-amber-500/[0.12] text-amber-300'
                      }`}
                    >
                      <span>{p.attended ? 'Attended' : 'Missed'}</span>
                    </span>
                  )}

                  {action.destructive && (
                    <span className="inline-flex items-center gap-1 rounded-md border border-red-500/40 bg-red-500/15 px-2.5 py-0.5 text-[12.5px] font-bold text-red-300">
                      <AlertTriangle className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Destructive</span>
                    </span>
                  )}

                  {action.kind === 'save_staged_document' && isPendingOrFailed && !isReservedDoc && (
                    <button
                      type="button"
                      disabled={busy}
                      aria-expanded={isEditing}
                      onClick={() => setEditingActionId(isEditing ? null : action.id)}
                      className={`ml-auto inline-flex items-center gap-1.5 h-8 rounded-lg border border-white/[0.16] bg-black hover:bg-white/[0.08] px-3 text-[13px] font-semibold text-zinc-200 hover:text-white transition-colors cursor-pointer ${FOCUS_RING}`}
                    >
                      <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>{isEditing ? 'Done' : 'Edit'}</span>
                    </button>
                  )}
                </div>

                {/* Big, Clear Primary Title */}
                <p
                  className={`text-[17px] font-bold leading-snug break-words ${
                    isPendingOrFailed && !checked ? 'text-zinc-300' : 'text-white'
                  }`}
                >
                  {primaryTitle}
                </p>

                {/* Objective Single-Line Key Fact (Date/Time + Subject/Room OR Due + Subject) */}
                {(hasScheduleSlot || subtitleParts.length > 0) && (
                  <p
                    style={NUMERAL_STYLE}
                    className="text-[14.5px] text-zinc-200 leading-snug tabular-nums"
                  >
                    {hasScheduleSlot && dateChip ? (
                      <>
                        <span className="font-semibold text-white">
                          {dateChip.weekday}, {dateChip.dayMonth} · {String(p.localStartTime)}–{String(p.localEndTime)}
                        </span>
                        {subtitleParts.length > 0 && (
                          <span className="text-zinc-300"> · {subtitleParts.join(' · ')}</span>
                        )}
                      </>
                    ) : (
                      subtitleParts.join(' · ')
                    )}
                  </p>
                )}

                {/* Folder Destination Trail (only for folder/doc actions) */}
                {(action.kind === 'save_staged_document' || action.kind === 'move_document') &&
                  typeof p.folderPath === 'string' && (
                    <div className="pt-0.5">
                      <FolderPathTrail path={p.folderPath} />
                    </div>
                  )}

                {action.kind === 'create_folder' && typeof p.parentFolderPath === 'string' && (
                  <div className="pt-0.5">
                    <FolderPathTrail path={p.parentFolderPath} />
                  </div>
                )}

                {/* Clean Subtasks List */}
                {subtasks.length > 0 && (
                  <ul className="pt-1 space-y-1.5">
                    {subtasks.slice(0, 5).map((st, i) => (
                      <li key={i} className="flex items-start gap-2 text-[14.5px] text-zinc-200 leading-snug">
                        <Circle className="w-3.5 h-3.5 mt-1 text-zinc-400 shrink-0" aria-hidden="true" />
                        <span className="min-w-0 break-words">{st}</span>
                      </li>
                    ))}
                    {subtasks.length > 5 && (
                      <li style={NUMERAL_STYLE} className="text-[13.5px] text-zinc-400 pl-6 tabular-nums">
                        +{subtasks.length - 5} more
                      </li>
                    )}
                  </ul>
                )}

                {/* Conflict Warning */}
                {action.conflictWarning && isPendingOrFailed && (
                  <div className="inline-flex items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-500/[0.10] px-3.5 py-2 text-[14px] font-semibold text-amber-200">
                    <AlertTriangle className="w-4 h-4 mt-0.5 text-amber-400 shrink-0" aria-hidden="true" />
                    <span>{action.conflictWarning}</span>
                  </div>
                )}

                {/* Inline Document Override Editor */}
                {isEditing && (
                  <div className="mt-2.5 p-4 rounded-xl border border-white/[0.16] bg-black space-y-3">
                    <div className="space-y-1.5">
                      <label htmlFor={titleFieldId} className="block text-[13.5px] font-semibold text-zinc-200">
                        Title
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
                        className={`w-full h-10 rounded-lg border border-white/[0.18] bg-[#050507] px-3 text-[15px] text-white ${FOCUS_RING}`}
                      />
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div className="space-y-1.5">
                        <label htmlFor={folderFieldId} className="block text-[13.5px] font-semibold text-zinc-200">
                          Folder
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
                          className={`w-full h-10 rounded-lg border border-white/[0.18] bg-[#050507] px-3 text-[15px] text-white ${FOCUS_RING}`}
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
                        <label htmlFor={catFieldId} className="block text-[13.5px] font-semibold text-zinc-200">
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
                          className={`w-full h-10 rounded-lg border border-white/[0.18] bg-[#050507] px-3 text-[15px] text-white ${FOCUS_RING}`}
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

                {outcome?.status === 'failed' && outcome.error && (
                  <p
                    role="alert"
                    className="inline-flex items-start gap-2 rounded-lg border border-red-500/35 bg-red-500/[0.12] px-3 py-2 text-[14px] font-semibold text-red-200"
                  >
                    <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
                    <span>{outcome.error}</span>
                  </p>
                )}
              </div>

              {/* Outcome Pill (only when settled) */}
              {status !== 'pending' && (
                <div className="shrink-0">
                  {status === 'applied' && (
                    <span className="inline-flex items-center rounded-full border border-emerald-500/35 bg-emerald-500/15 px-3 py-1 text-[13px] font-bold text-emerald-300">
                      Applied
                    </span>
                  )}
                  {status === 'cancelled' && (
                    <span className="inline-flex items-center rounded-full border border-white/[0.12] bg-white/[0.05] px-3 py-1 text-[13px] font-semibold text-zinc-300">
                      Skipped
                    </span>
                  )}
                  {status === 'undone' && (
                    <span className="inline-flex items-center rounded-full border border-white/[0.14] bg-white/[0.06] px-3 py-1 text-[13px] font-semibold text-zinc-200">
                      Undone
                    </span>
                  )}
                  {status === 'failed' && (
                    <span className="inline-flex items-center rounded-full border border-red-500/35 bg-red-500/15 px-3 py-1 text-[13px] font-bold text-red-300">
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
        <div className="px-5 py-3 bg-amber-500/[0.08] border-t border-white/[0.08] space-y-1.5">
          {warnings.map((w, idx) => (
            <p key={idx} className="flex items-start gap-2 text-[14px] text-amber-200">
              <AlertTriangle className="w-4 h-4 mt-0.5 text-amber-400 shrink-0" aria-hidden="true" />
              <span>{w}</span>
            </p>
          ))}
        </div>
      )}

      {/* Post-Apply Deep Links & Undo Band */}
      {hasAnyApplied && (deepLinks.length > 0 || (undoableCount > 0 && onUndoApplied)) && (
        <div className="px-5 py-3.5 bg-black border-t border-white/[0.10] flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            {deepLinks.map((dl) => (
              <Link
                key={dl.href}
                href={dl.href}
                className={`${SECONDARY_PILL} h-9 px-3.5 text-[13.5px]`}
              >
                <span>{dl.label}</span>
                <ArrowUpRight className="w-4 h-4 text-zinc-300" aria-hidden="true" />
              </Link>
            ))}
          </div>
          {undoableCount > 0 && onUndoApplied && (
            <button
              type="button"
              disabled={busy}
              onClick={onUndoApplied}
              className={`${SECONDARY_PILL} h-9 px-3.5 text-[13.5px]`}
            >
              <Undo2 className="w-4 h-4" aria-hidden="true" />
              <span style={NUMERAL_STYLE} className="tabular-nums">
                Undo ({undoableCount})
              </span>
            </button>
          )}
        </div>
      )}

      {/* Confirmation Footer Band */}
      {pendingActions.length > 0 && (
        <div className="px-5 py-3.5 bg-black border-t border-white/[0.10] flex flex-wrap items-center justify-between gap-3">
          <button
            type="button"
            disabled={busy}
            onClick={() => onCancelAll(pendingActions)}
            className={`${SECONDARY_PILL} h-10 px-5 text-[14.5px]`}
          >
            Cancel
          </button>

          <button
            type="button"
            disabled={busy || selectedPending.length === 0}
            onClick={() => onConfirmSelected(selectedPending.map(applyOverrideToAction))}
            className={
              hasDestructiveSelected
                ? `${DESTRUCTIVE_PILL} h-10 px-5 text-[14.5px]`
                : `${PRIMARY_PILL} h-10 px-6 text-[14.5px]`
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
