'use client';

import { useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Calendar,
  Check,
  CheckSquare,
  FileUp,
  FolderInput,
  FolderPlus,
  Loader2,
  Trash2,
  X,
} from 'lucide-react';
import type { WorkspaceActionKind, WorkspaceActionProposal } from '@/lib/workspace-assistant/types';
import { documentCategories, type DocumentCategory } from '@/lib/workspace/documents';
import { FOCUS_RING } from '../common/uiTokens';

export type ActionCardStatus = 'pending' | 'applied' | 'cancelled' | 'failed';

export interface ActionItemOutcome {
  readonly status: ActionCardStatus;
  readonly error?: string | null;
}

interface WorkspaceActionCardsProps {
  readonly messageId: string;
  readonly actions: readonly WorkspaceActionProposal[];
  readonly warnings?: readonly string[];
  readonly outcomes: Readonly<Record<string, ActionItemOutcome>>;
  readonly busy: boolean;
  readonly onConfirmSelected: (actions: readonly WorkspaceActionProposal[]) => void;
  readonly onCancelAll: (actions: readonly WorkspaceActionProposal[]) => void;
}

function kindMeta(kind: WorkspaceActionKind): {
  readonly label: string;
  readonly colorClass: string;
  readonly Icon: typeof Calendar;
} {
  switch (kind) {
    case 'create_session':
      return { label: 'Session', colorClass: 'text-sky-400', Icon: Calendar };
    case 'create_exam':
      return { label: 'Exam', colorClass: 'text-rose-400', Icon: Calendar };
    case 'update_event':
      return { label: 'Update event', colorClass: 'text-amber-300', Icon: Calendar };
    case 'delete_event':
      return { label: 'Delete event', colorClass: 'text-red-400', Icon: Trash2 };
    case 'create_task':
      return { label: 'Task', colorClass: 'text-emerald-400', Icon: CheckSquare };
    case 'update_task':
      return { label: 'Update task', colorClass: 'text-amber-300', Icon: CheckSquare };
    case 'complete_task':
      return { label: 'Complete task', colorClass: 'text-emerald-400', Icon: CheckSquare };
    case 'delete_task':
      return { label: 'Delete task', colorClass: 'text-red-400', Icon: Trash2 };
    case 'create_subject':
      return { label: 'New subject', colorClass: 'text-violet-400', Icon: BookOpen };
    case 'create_chapter':
      return { label: 'Chapter', colorClass: 'text-violet-400', Icon: BookOpen };
    case 'update_chapter':
      return { label: 'Update chapter', colorClass: 'text-amber-300', Icon: BookOpen };
    case 'delete_chapter':
      return { label: 'Delete chapter', colorClass: 'text-red-400', Icon: Trash2 };
    case 'create_folder':
      return { label: 'New folder', colorClass: 'text-cyan-400', Icon: FolderPlus };
    case 'save_staged_document':
      return { label: 'Save to Documents', colorClass: 'text-emerald-300', Icon: FileUp };
    case 'move_document':
      return { label: 'Organize document', colorClass: 'text-cyan-300', Icon: FolderInput };
  }
}

function renderActionDetails(action: WorkspaceActionProposal): readonly string[] {
  const p = action.payload;
  const details: string[] = [];

  if (action.kind === 'create_session' || action.kind === 'create_exam') {
    if (typeof p.localDate === 'string' && typeof p.localStartTime === 'string' && typeof p.localEndTime === 'string') {
      details.push(`${p.localDate} · ${p.localStartTime}–${p.localEndTime}`);
    }
    if (typeof p.subjectName === 'string' && p.subjectName) details.push(p.subjectName);
    if (typeof p.room === 'string' && p.room) details.push(p.room);
    if (typeof p.professor === 'string' && p.professor) details.push(p.professor);
    if (typeof p.coefficient === 'number') details.push(`Coef ${p.coefficient}`);
  } else if (action.kind === 'create_task') {
    if (typeof p.dueDate === 'string') details.push(`Due ${p.dueDate}`);
    if (typeof p.priority === 'string') details.push(`Priority: ${p.priority}`);
    if (typeof p.subjectName === 'string' && p.subjectName) details.push(p.subjectName);
    if (Array.isArray(p.subtasks) && p.subtasks.length > 0) {
      details.push(`${p.subtasks.length} subtask${p.subtasks.length === 1 ? '' : 's'}`);
    }
  } else if (action.kind === 'save_staged_document') {
    if (typeof p.folderPath === 'string') details.push(`Folder: ${p.folderPath}`);
    if (typeof p.subjectName === 'string' && p.subjectName) details.push(p.subjectName);
    if (typeof p.category === 'string' && Object.hasOwn(documentCategories, p.category)) {
      details.push(documentCategories[p.category as DocumentCategory]);
    }
    if (typeof p.fileName === 'string') details.push(p.fileName);
  } else if (action.kind === 'move_document') {
    if (typeof p.folderPath === 'string') details.push(`Target: ${p.folderPath}`);
    if (typeof p.subjectName === 'string' && p.subjectName) details.push(p.subjectName);
  } else if (action.kind === 'create_folder') {
    if (typeof p.parentFolderPath === 'string') details.push(`Inside ${p.parentFolderPath}`);
  } else if (action.kind === 'create_subject') {
    if (typeof p.code === 'string' && p.code) details.push(p.code);
    if (typeof p.professor === 'string' && p.professor) details.push(p.professor);
    if (typeof p.coefficient === 'number') details.push(`Coef ${p.coefficient}`);
  } else if (action.kind === 'create_chapter') {
    if (typeof p.subjectName === 'string' && p.subjectName) details.push(p.subjectName);
    if (typeof p.difficulty === 'string' && p.difficulty) details.push(p.difficulty);
    if (typeof p.estimatedHours === 'number') details.push(`${p.estimatedHours}h`);
  } else if (action.kind === 'update_event') {
    if (typeof p.localDate === 'string' && typeof p.localStartTime === 'string' && typeof p.localEndTime === 'string') {
      details.push(`New time: ${p.localDate} ${p.localStartTime}–${p.localEndTime}`);
    }
    if (typeof p.room === 'string' && p.room) details.push(`Room: ${p.room}`);
  } else if (action.kind === 'update_task') {
    if (typeof p.dueDate === 'string') details.push(`Due: ${p.dueDate}`);
    if (typeof p.priority === 'string') details.push(`Priority: ${p.priority}`);
    if (typeof p.completed === 'boolean') details.push(p.completed ? 'Mark done' : 'Mark pending');
  }

  return details;
}

export function WorkspaceActionCards({
  messageId,
  actions,
  warnings,
  outcomes,
  busy,
  onConfirmSelected,
  onCancelAll,
}: WorkspaceActionCardsProps) {
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(
    () => new Set(actions.map((a) => a.id)),
  );

  const pendingActions = actions.filter((a) => {
    const st = outcomes[a.id]?.status;
    return !st || st === 'pending' || st === 'failed';
  });
  const selectedPending = pendingActions.filter((a) => selectedIds.has(a.id));
  const hasDestructiveSelected = selectedPending.some((a) => a.destructive);
  const allApplied = actions.length > 0 && actions.every((a) => outcomes[a.id]?.status === 'applied');
  const allCancelled = actions.length > 0 && actions.every((a) => outcomes[a.id]?.status === 'cancelled');

  function toggleId(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const singleSaveDoc =
    selectedPending.length === 1 && selectedPending[0]?.kind === 'save_staged_document';
  const confirmLabel = singleSaveDoc
    ? 'Save to Documents'
    : selectedPending.length === 1
      ? hasDestructiveSelected
        ? 'Confirm delete'
        : 'Confirm'
      : `Confirm selected (${selectedPending.length})`;

  return (
    <div
      data-testid={`action-plan-${messageId}`}
      className="mt-4 rounded-2xl border border-white/[0.14] bg-[#050507] overflow-hidden"
    >
      <div className="px-5 py-3.5 border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-[13px] font-bold uppercase tracking-[0.08em] text-zinc-300">
            Proposed Workspace {actions.length === 1 ? 'Action' : `Actions (${actions.length})`}
          </span>
          {!allApplied && !allCancelled && (
            <span className="text-[12.5px] font-medium text-amber-300/90">
              · Waiting for your confirmation
            </span>
          )}
        </div>
        {allApplied && (
          <span className="inline-flex items-center gap-1.5 text-[13.5px] font-bold text-emerald-400">
            <Check className="w-4 h-4 stroke-[2.5]" aria-hidden="true" />
            All applied
          </span>
        )}
        {allCancelled && (
          <span className="text-[13.5px] font-semibold text-zinc-500">Cancelled</span>
        )}
      </div>

      <div className="divide-y divide-white/[0.07] max-h-[420px] overflow-y-auto">
        {actions.map((action) => {
          const outcome = outcomes[action.id];
          const status = outcome?.status ?? 'pending';
          const isPendingOrFailed = status === 'pending' || status === 'failed';
          const checked = selectedIds.has(action.id);
          const { label, colorClass, Icon } = kindMeta(action.kind);
          const details = renderActionDetails(action);
          const subtasks =
            action.kind === 'create_task' && Array.isArray(action.payload.subtasks)
              ? (action.payload.subtasks as string[])
              : [];

          return (
            <div
              key={action.id}
              className={`px-5 py-3.5 flex items-start gap-3.5 transition-colors ${
                action.destructive && isPendingOrFailed ? 'bg-red-500/[0.04]' : ''
              }`}
            >
              {isPendingOrFailed ? (
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={busy}
                  onChange={() => toggleId(action.id)}
                  aria-label={`Select action: ${action.summary}`}
                  className="mt-1 h-4 w-4 rounded border-white/30 bg-black accent-white cursor-pointer shrink-0"
                />
              ) : (
                <span className="mt-1 shrink-0" aria-hidden="true">
                  {status === 'applied' ? (
                    <Check className="w-4 h-4 text-emerald-400 stroke-[2.5]" />
                  ) : (
                    <X className="w-4 h-4 text-zinc-500" />
                  )}
                </span>
              )}

              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={`inline-flex items-center gap-1 text-[12px] font-bold uppercase tracking-[0.06em] ${colorClass}`}>
                    <Icon className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>{label}</span>
                  </span>
                  {action.destructive && (
                    <span className="inline-flex items-center gap-1 rounded-md bg-red-500/15 px-1.5 py-0.5 text-[11px] font-bold uppercase text-red-300">
                      <AlertTriangle className="w-3 h-3" aria-hidden="true" />
                      Destructive
                    </span>
                  )}
                </div>

                <p className="text-[15px] font-semibold text-white leading-snug break-words">
                  {action.summary}
                </p>

                {details.length > 0 && (
                  <p className="text-[13px] text-zinc-400 leading-snug">
                    {details.join(' · ')}
                  </p>
                )}

                {subtasks.length > 0 && (
                  <ul className="mt-1.5 space-y-0.5 pl-3 border-l border-white/[0.12] text-[13px] text-zinc-300">
                    {subtasks.slice(0, 6).map((st, i) => (
                      <li key={i} className="truncate">
                        • {st}
                      </li>
                    ))}
                  </ul>
                )}

                {action.kind === 'save_staged_document' && status === 'pending' && (
                  <p className="text-[12.5px] text-emerald-300/80">
                    Not in Documents yet — will upload only if you confirm.
                  </p>
                )}

                {outcome?.status === 'failed' && outcome.error && (
                  <p role="alert" className="text-[13px] font-medium text-red-300">
                    {outcome.error}
                  </p>
                )}
              </div>

              <div className="shrink-0 text-[12.5px] font-semibold">
                {status === 'applied' && <span className="text-emerald-400">Applied</span>}
                {status === 'cancelled' && <span className="text-zinc-500">Skipped</span>}
                {status === 'failed' && <span className="text-red-400">Failed</span>}
              </div>
            </div>
          );
        })}
      </div>

      {warnings && warnings.length > 0 && (
        <div className="px-5 py-2.5 bg-amber-500/[0.06] border-t border-white/[0.08] space-y-1">
          {warnings.map((w, idx) => (
            <p key={idx} className="text-[12.5px] text-amber-200/90">
              • {w}
            </p>
          ))}
        </div>
      )}

      {pendingActions.length > 0 && (
        <div className="px-5 py-3.5 bg-black border-t border-white/[0.08] flex flex-wrap items-center justify-between gap-3">
          <button
            type="button"
            disabled={busy}
            onClick={() => onCancelAll(pendingActions)}
            className={`h-10 px-4 rounded-full border border-white/[0.16] bg-black hover:bg-white/[0.06] text-[14px] font-semibold text-zinc-200 hover:text-white transition-colors disabled:opacity-50 cursor-pointer ${FOCUS_RING}`}
          >
            Cancel
          </button>

          <button
            type="button"
            disabled={busy || selectedPending.length === 0}
            onClick={() => onConfirmSelected(selectedPending)}
            className={`h-10 px-5 rounded-full font-bold text-[14px] inline-flex items-center gap-2 transition-colors disabled:opacity-50 cursor-pointer ${FOCUS_RING} ${
              hasDestructiveSelected
                ? 'bg-red-500 hover:bg-red-400 text-white'
                : 'bg-white hover:bg-zinc-200 text-black'
            }`}
          >
            {busy ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                <span>Applying…</span>
              </>
            ) : (
              <>
                <Check className="w-4 h-4 stroke-[2.5]" aria-hidden="true" />
                <span>{confirmLabel}</span>
              </>
            )}
          </button>
        </div>
      )}
    </div>
  );
}
