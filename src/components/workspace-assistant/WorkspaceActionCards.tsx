'use client';

import Link from 'next/link';
import { useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  BookOpen,
  Calendar,
  Check,
  CheckSquare,
  FileUp,
  FolderInput,
  FolderPlus,
  Loader2,
  Pencil,
  Repeat,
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
import { FOCUS_RING } from '../common/uiTokens';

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
  } else if (action.kind === 'update_chapter') {
    if (typeof p.title === 'string' && p.title) details.push(`Title: ${p.title}`);
    if (typeof p.level === 'string' && p.level) details.push(`Level: ${p.level.replace('_', ' ')}`);
    if (typeof p.difficulty === 'string' && p.difficulty) details.push(`Difficulty: ${p.difficulty}`);
    if (typeof p.estimatedHours === 'number') details.push(`Est: ${p.estimatedHours}h`);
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
          {pendingActions.length > 0 && (
            <span className="text-[12.5px] font-medium text-amber-300/90">
              · Waiting for your confirmation
            </span>
          )}
        </div>
        <div className="flex items-center gap-3">
          {pendingActions.length > 1 && (
            <button
              type="button"
              disabled={busy}
              onClick={toggleAllPending}
              className={`text-[12.5px] font-semibold text-zinc-400 hover:text-white cursor-pointer disabled:opacity-50 ${FOCUS_RING}`}
            >
              {allPendingSelected ? 'Deselect all' : 'Select all'}
            </button>
          )}
          {allApplied && (
            <span className="inline-flex items-center gap-1.5 text-[13.5px] font-bold text-emerald-400">
              <Check className="w-4 h-4 stroke-[2.5]" aria-hidden="true" />
              All applied
            </span>
          )}
          {allCancelled && (
            <span className="text-[13.5px] font-semibold text-zinc-500">Cancelled</span>
          )}
          {allUndone && (
            <span className="text-[13.5px] font-semibold text-zinc-400">Undone</span>
          )}
        </div>
      </div>

      <div className="divide-y divide-white/[0.07] max-h-[460px] overflow-y-auto">
        {actions.map((rawAction) => {
          const action = applyOverrideToAction(rawAction);
          const outcome = outcomes[action.id];
          const status = outcome?.status ?? 'pending';
          const isPendingOrFailed = status === 'pending' || status === 'failed';
          const checked = selectedIds.has(action.id);
          const { label, colorClass, Icon } = kindMeta(action.kind);
          const details = renderActionDetails(action);
          const repeatWeeks =
            action.kind === 'create_session' && typeof action.payload.repeatWeeks === 'number' && action.payload.repeatWeeks > 1
              ? action.payload.repeatWeeks
              : null;
          const subtasks =
            action.kind === 'create_task' && Array.isArray(action.payload.subtasks)
              ? (action.payload.subtasks as string[])
              : [];
          const isReservedDoc = reservedActionIds?.has(action.id) === true;
          const isEditing =
            editingActionId === action.id &&
            action.kind === 'save_staged_document' &&
            isPendingOrFailed &&
            !isReservedDoc;
          const ov = docOverrides[action.id];
          const hasProposedNewFolderRef = typeof rawAction.payload.folderRef === 'string' && rawAction.payload.folderRef.length > 0;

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
                  {repeatWeeks && (
                    <span className="inline-flex items-center gap-1 rounded-md bg-sky-500/15 px-1.5 py-0.5 text-[11px] font-bold text-sky-300">
                      <Repeat className="w-3 h-3" aria-hidden="true" />
                      ×{repeatWeeks} weeks
                    </span>
                  )}
                  {action.destructive && (
                    <span className="inline-flex items-center gap-1 rounded-md bg-red-500/15 px-1.5 py-0.5 text-[11px] font-bold uppercase text-red-300">
                      <AlertTriangle className="w-3 h-3" aria-hidden="true" />
                      Destructive
                    </span>
                  )}
                  {action.kind === 'save_staged_document' && isPendingOrFailed && !isReservedDoc && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setEditingActionId(isEditing ? null : action.id)}
                      className={`inline-flex items-center gap-1 rounded-md border border-white/[0.14] px-2 py-0.5 text-[11.5px] font-semibold text-zinc-300 hover:text-white hover:bg-white/[0.06] cursor-pointer ${FOCUS_RING}`}
                    >
                      <Pencil className="w-3 h-3" aria-hidden="true" />
                      <span>{isEditing ? 'Done' : 'Edit folder / title'}</span>
                    </button>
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

                {action.conflictWarning && isPendingOrFailed && (
                  <p className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-amber-300 bg-amber-500/10 border border-amber-500/25 rounded-lg px-2.5 py-1 mt-1">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>{action.conflictWarning}</span>
                  </p>
                )}

                {isEditing && (
                  <div className="mt-2.5 p-3 rounded-xl border border-white/[0.14] bg-black space-y-2.5">
                    <div className="space-y-1">
                      <label className="block text-[11.5px] font-semibold uppercase tracking-wide text-zinc-400">
                        Document Title
                      </label>
                      <input
                        type="text"
                        maxLength={200}
                        value={ov?.title ?? String(action.payload.title ?? '')}
                        onChange={(e) =>
                          setDocOverrides((prev) => ({
                            ...prev,
                            [action.id]: { ...prev[action.id], title: e.target.value },
                          }))
                        }
                        className="w-full h-9 rounded-lg border border-white/[0.16] bg-[#050507] px-3 text-[13.5px] text-white focus:outline-none focus:border-white/40"
                      />
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <div className="space-y-1">
                        <label className="block text-[11.5px] font-semibold uppercase tracking-wide text-zinc-400">
                          Destination Folder
                        </label>
                        <select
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
                          className="w-full h-9 rounded-lg border border-white/[0.16] bg-[#050507] px-2.5 text-[13.5px] text-white focus:outline-none focus:border-white/40"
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
                      <div className="space-y-1">
                        <label className="block text-[11.5px] font-semibold uppercase tracking-wide text-zinc-400">
                          Category
                        </label>
                        <select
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
                          className="w-full h-9 rounded-lg border border-white/[0.16] bg-[#050507] px-2.5 text-[13.5px] text-white focus:outline-none focus:border-white/40"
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
                {status === 'undone' && <span className="text-zinc-400">Undone</span>}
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

      {hasAnyApplied && (deepLinks.length > 0 || (undoableCount > 0 && onUndoApplied)) && (
        <div className="px-5 py-3 bg-black/80 border-t border-white/[0.08] flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            {deepLinks.map((dl) => (
              <Link
                key={dl.href}
                href={dl.href}
                className={`inline-flex items-center gap-1 rounded-full border border-white/[0.16] bg-[#050507] hover:bg-white/[0.08] px-3 py-1 text-[12.5px] font-semibold text-zinc-200 hover:text-white transition-colors ${FOCUS_RING}`}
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
              className={`inline-flex items-center gap-1.5 rounded-full border border-white/[0.16] bg-[#050507] hover:bg-white/[0.08] px-3 py-1 text-[12.5px] font-semibold text-zinc-300 hover:text-white transition-colors disabled:opacity-50 cursor-pointer ${FOCUS_RING}`}
            >
              <Undo2 className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Undo ({undoableCount})</span>
            </button>
          )}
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
            onClick={() => onConfirmSelected(selectedPending.map(applyOverrideToAction))}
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
