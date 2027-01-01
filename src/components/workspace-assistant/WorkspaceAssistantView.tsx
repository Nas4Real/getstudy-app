'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUp,
  Calendar,
  CheckSquare,
  FileCode2,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  History,
  Loader2,
  Paperclip,
  Plus,
  Sparkles,
  Upload,
  X,
} from 'lucide-react';
import { browserSupabase } from '@/lib/supabase/client';
import {
  fileSizeLabel,
  uploadDocument,
  type DocumentCategory,
  type DocumentReservation,
} from '@/lib/workspace/documents';
import type {
  WorkspaceActionProposal,
  WorkspaceBatchExecutionResult,
} from '@/lib/workspace-assistant/types';
import type {
  StagedExtractionWarning,
  StagedStructuredKind,
} from '@/lib/workspace-assistant/file-extractor';
import type { WorkspaceUiSnapshotCard } from '@/lib/workspace-assistant/workspace-snapshot';
import { FOCUS_RING } from '../common/uiTokens';
import { NotificationBell } from '../notifications/NotificationBell';
import { useWorkspace } from '../workspace/WorkspaceContext';
import { WorkspaceActionCards, type ActionItemOutcome } from './WorkspaceActionCards';

const ACCEPTED_FILE_EXTENSIONS =
  '.json,.csv,.tsv,.ics,.docx,.xlsx,.pptx,.pdf,.txt,.md,.markdown,.tex,.doc,.png,.jpg,.jpeg,.webp';

interface StagedChatFile {
  readonly localId: string;
  readonly rawFile: File;
  readonly fileName: string;
  readonly extension: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly structuredKind: StagedStructuredKind;
  readonly libraryCompatible: boolean;
  readonly extractedText: string;
  readonly summaryHint: string;
  readonly extractionWarning: StagedExtractionWarning;
  readonly duplicateMatch: {
    readonly documentId: string;
    readonly title: string;
    readonly folderPath: string;
  } | null;
}

interface AssistantMessage {
  readonly id: string;
  readonly sender: 'user' | 'assistant';
  readonly text: string;
  readonly timestamp: string;
  readonly attachedFileName?: string | null;
  readonly attachedFileKind?: string | null;
  readonly snapshot?: WorkspaceUiSnapshotCard | null;
  readonly actions?: readonly WorkspaceActionProposal[];
  readonly warnings?: readonly string[];
  readonly modelLabel?: string | null;
  readonly error?: boolean;
  readonly stagedFileRef?: StagedChatFile | null;
}

interface AssistantConversation {
  readonly id: string;
  readonly title: string;
  readonly timestamp: string;
  readonly messages: readonly AssistantMessage[];
}

function nowClock(): string {
  return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatKindBadge(kind: StagedStructuredKind, ext: string): string {
  if (kind === 'json') return 'JSON';
  if (kind === 'icalendar') return 'ICS Calendar';
  if (kind === 'csv') return ext.toUpperCase();
  if (kind === 'docx') return 'Word DOCX';
  if (kind === 'xlsx') return 'Excel XLSX';
  if (kind === 'pptx') return 'PowerPoint';
  if (kind === 'pdf') return 'PDF';
  if (kind === 'image') return 'Image';
  return ext.toUpperCase();
}

function FileKindIcon({ kind }: { readonly kind: StagedStructuredKind }) {
  if (kind === 'json') return <FileCode2 className="w-4 h-4 text-sky-400 shrink-0" aria-hidden="true" />;
  if (kind === 'xlsx' || kind === 'csv') {
    return <FileSpreadsheet className="w-4 h-4 text-emerald-400 shrink-0" aria-hidden="true" />;
  }
  if (kind === 'icalendar') return <Calendar className="w-4 h-4 text-violet-400 shrink-0" aria-hidden="true" />;
  return <FileText className="w-4 h-4 text-zinc-300 shrink-0" aria-hidden="true" />;
}

export function WorkspaceAssistantView() {
  const { notify, zone, invalidateCache, refreshReminders, refreshSubjects } = useWorkspace();

  const [conversations, setConversations] = useState<AssistantConversation[]>([]);
  const [activeConvId, setActiveConvId] = useState('');
  const [historyOpen, setHistoryOpen] = useState(false);

  const [inputText, setInputText] = useState('');
  const [stagedFile, setStagedFile] = useState<StagedChatFile | null>(null);
  const [extractingFile, setExtractingFile] = useState(false);
  const [draggingOver, setDraggingOver] = useState(false);
  const [sendingConvId, setSendingConvId] = useState<string | null>(null);

  const [outcomesByActionId, setOutcomesByActionId] = useState<Readonly<Record<string, ActionItemOutcome>>>({});
  const [busyMessageId, setBusyMessageId] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const scrollEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const extractSeqRef = useRef(0);
  const extractAbortRef = useRef<AbortController | null>(null);
  const sendingRef = useRef(false);
  const confirmingRef = useRef(false);
  const resolvedRefsByMsgRef = useRef(
    new Map<string, { subjectRefs: Record<string, string>; folderRefs: Record<string, string> }>(),
  );
  const docReservationsRef = useRef(new Map<string, DocumentReservation>());

  const activeConv = conversations.find((c) => c.id === activeConvId) ?? null;
  const messages = activeConv?.messages ?? [];
  const isSendingInActive = sendingConvId !== null && sendingConvId === activeConvId;

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, isSendingInActive]);

  const stageSelectedFile = useCallback(
    async (file: File) => {
      extractAbortRef.current?.abort();
      const controller = new AbortController();
      extractAbortRef.current = controller;
      const seq = ++extractSeqRef.current;
      setExtractingFile(true);
      try {
        const form = new FormData();
        form.append('file', file);
        const res = await fetch('/api/workspace-assistant/extract', {
          method: 'POST',
          body: form,
          cache: 'no-store',
          signal: controller.signal,
        });
        if (seq !== extractSeqRef.current) return;
        const data = (await res.json()) as {
          stagedFile?: Omit<StagedChatFile, 'localId' | 'rawFile'>;
          error?: { message?: string; code?: string };
        };
        if (seq !== extractSeqRef.current) return;
        if (!res.ok || !data.stagedFile) {
          notify(data.error?.message || 'Could not inspect that file.', 'error');
          return;
        }
        setStagedFile({
          ...data.stagedFile,
          localId: crypto.randomUUID(),
          rawFile: file,
        });
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (seq === extractSeqRef.current) {
          notify('Network error while reading that file.', 'error');
        }
      } finally {
        if (seq === extractSeqRef.current) {
          setExtractingFile(false);
        }
      }
    },
    [notify],
  );

  const handleFileInputChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (file) void stageSelectedFile(file);
    },
    [stageSelectedFile],
  );

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setDraggingOver(false);
      const file = e.dataTransfer.files?.[0];
      if (file) void stageSelectedFile(file);
    },
    [stageSelectedFile],
  );

  const startNewChat = useCallback(() => {
    extractAbortRef.current?.abort();
    extractSeqRef.current += 1;
    setExtractingFile(false);
    setActiveConvId('');
    setStagedFile(null);
    setInputText('');
    setHistoryOpen(false);
    textareaRef.current?.focus();
  }, []);

  async function sendMessage(overrideText?: string) {
    const text = (overrideText ?? inputText).trim();
    if ((!text && !stagedFile) || sendingRef.current || sendingConvId !== null || extractingFile) return;

    sendingRef.current = true;
    const currentFile = stagedFile;
    const userDisplayText =
      text || `Analyze "${currentFile!.fileName}" and suggest what to add or where to file it.`;

    const convId = activeConvId || crypto.randomUUID();
    const userMsg: AssistantMessage = {
      id: crypto.randomUUID(),
      sender: 'user',
      text: userDisplayText,
      timestamp: nowClock(),
      attachedFileName: currentFile?.fileName ?? null,
      attachedFileKind: currentFile ? formatKindBadge(currentFile.structuredKind, currentFile.extension) : null,
    };

    const prevHistory = (activeConv?.messages ?? [])
      .slice(-8)
      .map((m) => ({ role: m.sender, text: m.text }));

    setConversations((prev) => {
      const exists = prev.some((c) => c.id === convId);
      if (!exists) {
        const title = userDisplayText.slice(0, 48);
        return [{ id: convId, title, timestamp: nowClock(), messages: [userMsg] }, ...prev];
      }
      return prev.map((c) =>
        c.id === convId ? { ...c, timestamp: nowClock(), messages: [...c.messages, userMsg] } : c,
      );
    });
    setActiveConvId(convId);
    setInputText('');
    setStagedFile(null);
    setSendingConvId(convId);

    try {
      const res = await fetch('/api/workspace-assistant/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({
          conversationId: convId,
          message: text,
          timeZone: zone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
          idempotencyKey: crypto.randomUUID(),
          history: prevHistory,
          stagedFile: currentFile
            ? {
                fileName: currentFile.fileName,
                structuredKind: currentFile.structuredKind,
                libraryCompatible: currentFile.libraryCompatible,
                extractedText: currentFile.extractedText,
                summaryHint: currentFile.summaryHint,
                extractionWarning: currentFile.extractionWarning,
                duplicateFolderPath: currentFile.duplicateMatch?.folderPath ?? null,
                duplicateDocumentId: currentFile.duplicateMatch?.documentId ?? null,
              }
            : null,
        }),
      });

      const data = (await res.json()) as {
        reply?: string;
        snapshot?: WorkspaceUiSnapshotCard | null;
        actions?: WorkspaceActionProposal[];
        warnings?: string[];
        modelMeta?: { modelRevision?: string };
        error?: { message?: string };
      };

      const assistantMsg: AssistantMessage =
        res.ok && data.reply
          ? {
              id: crypto.randomUUID(),
              sender: 'assistant',
              text: data.reply,
              timestamp: nowClock(),
              snapshot: data.snapshot ?? null,
              actions: data.actions ?? [],
              warnings: data.warnings ?? [],
              modelLabel: data.modelMeta?.modelRevision ?? null,
              stagedFileRef: currentFile,
            }
          : {
              id: crypto.randomUUID(),
              sender: 'assistant',
              text: data.error?.message || 'Could not reach the workspace assistant. Please try again.',
              timestamp: nowClock(),
              error: true,
            };

      setConversations((prev) =>
        prev.map((c) => (c.id === convId ? { ...c, messages: [...c.messages, assistantMsg] } : c)),
      );
    } catch {
      const errMsg: AssistantMessage = {
        id: crypto.randomUUID(),
        sender: 'assistant',
        text: 'Network error while contacting the workspace assistant.',
        timestamp: nowClock(),
        error: true,
      };
      setConversations((prev) =>
        prev.map((c) => (c.id === convId ? { ...c, messages: [...c.messages, errMsg] } : c)),
      );
    } finally {
      sendingRef.current = false;
      setSendingConvId(null);
    }
  }

  const handleConfirmActions = useCallback(
    async (msg: AssistantMessage, selected: readonly WorkspaceActionProposal[]) => {
      if (selected.length === 0 || confirmingRef.current || busyMessageId) return;
      confirmingRef.current = true;
      setBusyMessageId(msg.id);

      const serverActions = selected.filter((a) => a.kind !== 'save_staged_document');
      const saveDocActions = selected.filter((a) => a.kind === 'save_staged_document');

      const priorRefs = resolvedRefsByMsgRef.current.get(msg.id) ?? { subjectRefs: {}, folderRefs: {} };
      let resolvedSubjectRefs: Record<string, string> = { ...priorRefs.subjectRefs };
      let resolvedFolderRefs: Record<string, string> = { ...priorRefs.folderRefs };
      const nextOutcomes: Record<string, ActionItemOutcome> = {};
      let appliedCount = 0;
      let failedCount = 0;

      try {
        // 1. Execute server-side owner-RLS actions first (creating subjects/folders before filing docs!)
        if (serverActions.length > 0) {
          const res = await fetch('/api/workspace-assistant/execute', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            cache: 'no-store',
            body: JSON.stringify({
              actions: serverActions,
              resolvedSubjectRefs,
              resolvedFolderRefs,
            }),
          });
          const data = (await res.json()) as {
            execution?: WorkspaceBatchExecutionResult;
            error?: { message?: string };
          };
          if (!res.ok || !data.execution) {
            for (const a of serverActions) {
              nextOutcomes[a.id] = {
                status: 'failed',
                error: data.error?.message || 'Failed to execute action.',
              };
              failedCount += 1;
            }
          } else {
            resolvedSubjectRefs = { ...resolvedSubjectRefs, ...data.execution.resolvedSubjectRefs };
            resolvedFolderRefs = { ...resolvedFolderRefs, ...data.execution.resolvedFolderRefs };
            resolvedRefsByMsgRef.current.set(msg.id, {
              subjectRefs: resolvedSubjectRefs,
              folderRefs: resolvedFolderRefs,
            });
            for (const r of data.execution.results) {
              if (r.ok) {
                nextOutcomes[r.actionId] = { status: 'applied' };
                appliedCount += 1;
              } else {
                nextOutcomes[r.actionId] = { status: 'failed', error: r.error || 'Action failed.' };
                failedCount += 1;
              }
            }
          }
        }

        // 2. Execute client-side staged file upload to Documents ONLY on explicit confirmation
        for (const saveAction of saveDocActions) {
          const fileRef = msg.stagedFileRef;
          if (!fileRef) {
            nextOutcomes[saveAction.id] = {
              status: 'failed',
              error: 'The staged file is no longer in browser memory. Re-attach it to save.',
            };
            failedCount += 1;
            continue;
          }
          const p = saveAction.payload;
          const folderRef = typeof p.folderRef === 'string' && p.folderRef.trim() ? p.folderRef.trim() : null;
          let targetFolderId: string | null = typeof p.folderId === 'string' ? p.folderId : null;
          if (!targetFolderId && folderRef) {
            if (!resolvedFolderRefs[folderRef]) {
              nextOutcomes[saveAction.id] = {
                status: 'failed',
                error: 'Referenced target folder was not created. Confirm the new folder first.',
              };
              failedCount += 1;
              continue;
            }
            targetFolderId = resolvedFolderRefs[folderRef]!;
          }
          const subjectRef = typeof p.subjectRef === 'string' && p.subjectRef.trim() ? p.subjectRef.trim() : null;
          let targetSubjectId: string | null = typeof p.subjectId === 'string' ? p.subjectId : null;
          if (!targetSubjectId && subjectRef) {
            if (!resolvedSubjectRefs[subjectRef]) {
              nextOutcomes[saveAction.id] = {
                status: 'failed',
                error: 'Referenced subject was not created. Confirm the new subject first.',
              };
              failedCount += 1;
              continue;
            }
            targetSubjectId = resolvedSubjectRefs[subjectRef]!;
          }
          const title = typeof p.title === 'string' && p.title.trim() ? p.title.trim() : fileRef.fileName;
          const category = (typeof p.category === 'string' ? p.category : 'course_notes') as DocumentCategory;

          try {
            const existingReservation = docReservationsRef.current.get(saveAction.id);
            await uploadDocument(
              browserSupabase(),
              targetFolderId,
              {
                title,
                subjectId: targetSubjectId,
                category,
                file: fileRef.rawFile,
                contentSha256: fileRef.sha256,
              },
              existingReservation,
              (r) => {
                docReservationsRef.current.set(saveAction.id, r);
              },
            );
            docReservationsRef.current.delete(saveAction.id);
            nextOutcomes[saveAction.id] = { status: 'applied' };
            appliedCount += 1;
            setStagedFile((cur) => (cur?.localId === fileRef.localId ? null : cur));
          } catch (err) {
            nextOutcomes[saveAction.id] = {
              status: 'failed',
              error: err instanceof Error ? err.message : 'Failed to upload document.',
            };
            failedCount += 1;
          }
        }

        setOutcomesByActionId((prev) => ({ ...prev, ...nextOutcomes }));

        if (appliedCount > 0) {
          invalidateCache(['tasks:', 'calendar:', 'subjects:', 'documents:', 'dashboard:']);
          void refreshSubjects();
          refreshReminders();
          notify(
            failedCount === 0
              ? `Applied ${appliedCount} workspace change${appliedCount === 1 ? '' : 's'}.`
              : `Applied ${appliedCount} change${appliedCount === 1 ? '' : 's'} (${failedCount} failed).`,
            failedCount === 0 ? 'success' : 'error',
          );
        } else if (failedCount > 0) {
          notify('Could not apply the selected changes.', 'error');
        }
      } finally {
        confirmingRef.current = false;
        setBusyMessageId(null);
      }
    },
    [busyMessageId, invalidateCache, notify, refreshReminders, refreshSubjects],
  );

  const handleCancelActions = useCallback((pending: readonly WorkspaceActionProposal[]) => {
    setOutcomesByActionId((prev) => {
      const next = { ...prev };
      for (const a of pending) next[a.id] = { status: 'cancelled' };
      return next;
    });
  }, []);

  const canSend = (inputText.trim().length > 0 || stagedFile !== null) && sendingConvId === null && !extractingFile;

  return (
    <div
      className="h-full flex flex-col bg-black text-zinc-100 relative overflow-hidden"
      onDragOver={(e) => {
        e.preventDefault();
        setDraggingOver(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDraggingOver(false);
      }}
      onDrop={handleDrop}
    >
      {/* Drag-and-drop full-pane overlay */}
      {draggingOver && (
        <div className="absolute inset-0 z-40 bg-black/85 backdrop-blur-sm border-2 border-dashed border-white/40 flex flex-col items-center justify-center gap-3 pointer-events-none">
          <Upload className="w-10 h-10 text-white" aria-hidden="true" />
          <p className="text-[18px] font-bold text-white">Drop file to inspect in chat</p>
          <p className="text-[14px] text-zinc-400">
            JSON, ICS, CSV, DOCX, XLSX, PPTX, PDF, TXT — never added to Documents until you confirm
          </p>
        </div>
      )}

      {/* Hidden file input */}
      <input
        ref={fileInputRef}
        type="file"
        accept={ACCEPTED_FILE_EXTENSIONS}
        onChange={handleFileInputChange}
        className="hidden"
        aria-hidden="true"
      />

      {/* Top header */}
      <header className="shrink-0 h-16 px-4 sm:px-6 border-b border-white/[0.08] flex items-center justify-between gap-3 bg-black/90">
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={() => setHistoryOpen((v) => !v)}
            className={`h-9 px-3 rounded-xl border border-white/[0.14] bg-[#050507] hover:bg-white/[0.06] text-[13.5px] font-semibold text-zinc-200 inline-flex items-center gap-2 cursor-pointer ${FOCUS_RING}`}
            aria-label="Toggle chat history"
          >
            <History className="w-4 h-4" aria-hidden="true" />
            <span className="hidden sm:inline">History</span>
          </button>
          <button
            type="button"
            onClick={startNewChat}
            className={`h-9 px-3 rounded-xl border border-white/[0.14] bg-[#050507] hover:bg-white/[0.06] text-[13.5px] font-semibold text-zinc-200 inline-flex items-center gap-1.5 cursor-pointer ${FOCUS_RING}`}
          >
            <Plus className="w-4 h-4" aria-hidden="true" />
            <span className="hidden sm:inline">New</span>
          </button>
          <div className="ml-1 min-w-0">
            <h1 className="text-[15.5px] font-bold text-white truncate flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-sky-400 shrink-0" aria-hidden="true" />
              <span>Workspace Assistant</span>
            </h1>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <span className="hidden md:inline-flex items-center rounded-full border border-white/[0.12] bg-[#050507] px-3 py-1 text-[12px] font-semibold text-zinc-400">
            Organizer · Confirm before saving
          </span>
          <NotificationBell />
        </div>
      </header>

      {/* Main layout with optional slide-over history */}
      <div className="flex-1 min-h-0 flex relative overflow-hidden">
        {historyOpen && (
          <aside className="w-72 shrink-0 border-r border-white/[0.08] bg-[#050507] flex flex-col z-20">
            <div className="px-4 py-3 border-b border-white/[0.08] flex items-center justify-between">
              <span className="text-[13px] font-bold uppercase tracking-[0.08em] text-zinc-400">
                Session Chats
              </span>
              <button
                type="button"
                onClick={() => setHistoryOpen(false)}
                aria-label="Close history"
                className={`p-1 rounded-lg text-zinc-400 hover:text-white cursor-pointer ${FOCUS_RING}`}
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-2 space-y-1">
              {conversations.length === 0 ? (
                <p className="px-3 py-4 text-[13.5px] text-zinc-500">No conversations yet.</p>
              ) : (
                conversations.map((conv) => (
                  <button
                    key={conv.id}
                    type="button"
                    onClick={() => {
                      setActiveConvId(conv.id);
                      setHistoryOpen(false);
                    }}
                    className={`w-full text-left px-3 py-2.5 rounded-xl transition-colors cursor-pointer ${FOCUS_RING} ${
                      conv.id === activeConvId
                        ? 'bg-white/[0.10] text-white'
                        : 'text-zinc-300 hover:bg-white/[0.05]'
                    }`}
                  >
                    <p className="text-[14px] font-semibold truncate">{conv.title}</p>
                    <p className="text-[12px] text-zinc-500 mt-0.5">{conv.timestamp}</p>
                  </button>
                ))
              )}
            </div>
          </aside>
        )}

        {/* Thread + Composer */}
        <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
          <div className="flex-1 overflow-y-auto px-4 sm:px-8 py-8">
            <div className="w-full max-w-[820px] mx-auto">
              {messages.length === 0 ? (
                <div className="py-12 sm:py-16 space-y-8">
                  <div className="space-y-2.5">
                    <h2 className="text-[28px] sm:text-[32px] font-extrabold tracking-tight text-white">
                      Your personal workspace assistant
                    </h2>
                    <p className="text-[16px] text-zinc-400 max-w-2xl leading-relaxed">
                      Manage tasks, exams, calendar sessions, subjects, and folders in natural language — or drop a{' '}
                      <span className="text-zinc-200 font-medium">
                        JSON timetable, ICS calendar, DOCX, XLSX, CSV, or PDF
                      </span>{' '}
                      to import schedules and file documents into the right folder.
                    </p>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className={`text-left p-4 rounded-2xl border border-white/[0.14] bg-[#050507] hover:border-white/30 hover:bg-white/[0.04] transition-colors cursor-pointer space-y-1.5 ${FOCUS_RING}`}
                    >
                      <div className="inline-flex items-center gap-2 text-sky-400 text-[13.5px] font-bold">
                        <Upload className="w-4 h-4" aria-hidden="true" />
                        <span>Upload timetable or document</span>
                      </div>
                      <p className="text-[14px] text-zinc-400">
                        Import a JSON/ICS/DOCX/XLSX timetable or let me suggest the best Documents folder.
                      </p>
                    </button>

                    <button
                      type="button"
                      onClick={() => void sendMessage("What's on my schedule this week?")}
                      className={`text-left p-4 rounded-2xl border border-white/[0.14] bg-[#050507] hover:border-white/30 hover:bg-white/[0.04] transition-colors cursor-pointer space-y-1.5 ${FOCUS_RING}`}
                    >
                      <div className="inline-flex items-center gap-2 text-violet-400 text-[13.5px] font-bold">
                        <Calendar className="w-4 h-4" aria-hidden="true" />
                        <span>Check my upcoming schedule</span>
                      </div>
                      <p className="text-[14px] text-zinc-400">
                        See classes, revision sessions, and exams coming up this week.
                      </p>
                    </button>

                    <button
                      type="button"
                      onClick={() => void sendMessage('Show my overdue and pending tasks')}
                      className={`text-left p-4 rounded-2xl border border-white/[0.14] bg-[#050507] hover:border-white/30 hover:bg-white/[0.04] transition-colors cursor-pointer space-y-1.5 ${FOCUS_RING}`}
                    >
                      <div className="inline-flex items-center gap-2 text-emerald-400 text-[13.5px] font-bold">
                        <CheckSquare className="w-4 h-4" aria-hidden="true" />
                        <span>Review my tasks</span>
                      </div>
                      <p className="text-[14px] text-zinc-400">
                        List pending tasks, mark items done, reschedule, or break down assignments.
                      </p>
                    </button>

                    <button
                      type="button"
                      onClick={() => void sendMessage('Help me organize my unfiled documents into folders')}
                      className={`text-left p-4 rounded-2xl border border-white/[0.14] bg-[#050507] hover:border-white/30 hover:bg-white/[0.04] transition-colors cursor-pointer space-y-1.5 ${FOCUS_RING}`}
                    >
                      <div className="inline-flex items-center gap-2 text-cyan-400 text-[13.5px] font-bold">
                        <FolderOpen className="w-4 h-4" aria-hidden="true" />
                        <span>Organize my Documents</span>
                      </div>
                      <p className="text-[14px] text-zinc-400">
                        Find unfiled files in root Documents and suggest clean subject folders.
                      </p>
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-col gap-6">
                  {messages.map((msg) =>
                    msg.sender === 'user' ? (
                      <div key={msg.id} className="flex flex-col items-end space-y-1.5">
                        <div className="max-w-[82%] rounded-2xl rounded-tr-sm bg-white/[0.09] px-5 py-3.5 space-y-2">
                          {msg.attachedFileName && (
                            <div className="inline-flex items-center gap-2 rounded-lg border border-white/[0.16] bg-black/60 px-2.5 py-1 text-[12.5px] text-zinc-200">
                              <Paperclip className="w-3.5 h-3.5 text-sky-400 shrink-0" aria-hidden="true" />
                              <span className="font-semibold truncate max-w-[220px]">{msg.attachedFileName}</span>
                              {msg.attachedFileKind && (
                                <span className="text-zinc-400">· {msg.attachedFileKind}</span>
                              )}
                            </div>
                          )}
                          <p dir="auto" className="text-[16.5px] leading-[1.6] font-medium text-white whitespace-pre-wrap break-words">
                            {msg.text}
                          </p>
                        </div>
                        <span className="text-[12.5px] text-zinc-500 pr-1">{msg.timestamp}</span>
                      </div>
                    ) : (
                      <div key={msg.id} className="flex flex-col items-start space-y-1.5">
                        <div
                          className={`w-full rounded-2xl border p-5 sm:p-6 ${
                            msg.error
                              ? 'border-red-500/35 bg-red-500/[0.06]'
                              : 'border-white/[0.14] bg-[#060609]'
                          }`}
                        >
                          <p
                            dir="auto"
                            className="text-[16px] leading-[1.7] text-zinc-100 whitespace-pre-wrap break-words"
                          >
                            {msg.text}
                          </p>

                          {msg.snapshot && msg.snapshot.items.length > 0 && (
                            <div className="mt-4 rounded-xl border border-white/[0.12] bg-black/70 overflow-hidden">
                              <div className="px-4 py-2.5 border-b border-white/[0.08] flex items-center justify-between">
                                <span className="text-[12.5px] font-bold uppercase tracking-[0.08em] text-zinc-400">
                                  {msg.snapshot.title}
                                </span>
                                <span className="text-[12px] text-zinc-500">
                                  {msg.snapshot.items.length} item{msg.snapshot.items.length === 1 ? '' : 's'}
                                </span>
                              </div>
                              <div className="divide-y divide-white/[0.06]">
                                {msg.snapshot.items.map((item) => (
                                  <div key={item.id} className="px-4 py-3 flex items-center justify-between gap-3">
                                    <div className="min-w-0">
                                      <p className="text-[14.5px] font-semibold text-white truncate">{item.title}</p>
                                      {item.subtitle && (
                                        <p className="text-[13px] text-zinc-400 truncate">{item.subtitle}</p>
                                      )}
                                    </div>
                                    <div className="text-right shrink-0">
                                      {item.meta && (
                                        <p className="text-[12.5px] font-medium text-zinc-300">{item.meta}</p>
                                      )}
                                      {item.badge && (
                                        <span className="text-[11px] font-bold uppercase tracking-wide text-sky-400">
                                          {item.badge}
                                        </span>
                                      )}
                                    </div>
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}

                          {msg.actions && msg.actions.length > 0 && (
                            <WorkspaceActionCards
                              messageId={msg.id}
                              actions={msg.actions}
                              warnings={msg.warnings}
                              outcomes={outcomesByActionId}
                              busy={busyMessageId !== null}
                              onConfirmSelected={(selected) => void handleConfirmActions(msg, selected)}
                              onCancelAll={handleCancelActions}
                            />
                          )}
                        </div>

                        <div className="flex items-center gap-2 pl-1 text-[12px] text-zinc-500">
                          <span>{msg.timestamp}</span>
                          {msg.modelLabel && <span>· {msg.modelLabel}</span>}
                        </div>
                      </div>
                    ),
                  )}

                  {isSendingInActive && (
                    <div className="inline-flex items-center gap-2.5 text-[14.5px] text-zinc-400 py-2">
                      <Loader2 className="w-4 h-4 animate-spin text-sky-400" aria-hidden="true" />
                      <span>Organizing your request…</span>
                    </div>
                  )}

                  <div ref={scrollEndRef} />
                </div>
              )}
            </div>
          </div>

          {/* Composer */}
          <div className="shrink-0 px-4 sm:px-8 pb-5 pt-2 bg-gradient-to-t from-black via-black to-transparent">
            <div className="w-full max-w-[820px] mx-auto rounded-[24px] border border-white/[0.15] bg-[#050507] p-4 transition-colors focus-within:border-white/40">
              {(stagedFile || extractingFile) && (
                <div className="pb-3 px-1 flex flex-wrap gap-2">
                  {extractingFile ? (
                    <div className="inline-flex items-center gap-2 rounded-xl border border-white/[0.14] bg-black px-3 py-1.5 text-[13.5px] text-zinc-300">
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-sky-400" aria-hidden="true" />
                      <span>Reading file…</span>
                    </div>
                  ) : (
                    stagedFile && (
                      <div className="inline-flex flex-wrap items-center gap-2 rounded-xl border border-white/[0.18] bg-black px-3 py-1.5 text-[13.5px] text-white">
                        <FileKindIcon kind={stagedFile.structuredKind} />
                        <span className="max-w-[220px] truncate font-semibold">{stagedFile.fileName}</span>
                        <span className="text-[12px] text-zinc-400">
                          {formatKindBadge(stagedFile.structuredKind, stagedFile.extension)} ·{' '}
                          {fileSizeLabel(stagedFile.sizeBytes)}
                        </span>
                        {stagedFile.duplicateMatch ? (
                          <span className="text-[12px] font-semibold text-emerald-400">
                            · Already in {stagedFile.duplicateMatch.folderPath}
                          </span>
                        ) : (
                          <span className="text-[12px] font-medium text-amber-300/90">
                            · Staged (not in Documents)
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={() => setStagedFile(null)}
                          aria-label="Remove staged file"
                          className={`ml-0.5 text-zinc-400 hover:text-red-400 cursor-pointer rounded ${FOCUS_RING}`}
                        >
                          <X className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    )
                  )}
                </div>
              )}

              <textarea
                ref={textareaRef}
                aria-label="Message your workspace assistant"
                maxLength={2000}
                rows={inputText.length > 140 ? 3 : 2}
                value={inputText}
                onChange={(e) => setInputText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void sendMessage();
                  }
                }}
                placeholder={
                  stagedFile
                    ? `Tell me what to do with "${stagedFile.fileName}", or press Enter to analyze it…`
                    : 'Add a task, import a timetable file, organize folders, or ask about your week…'
                }
                className="min-h-[54px] w-full resize-none bg-transparent px-1.5 py-1 text-[16.5px] leading-relaxed text-white placeholder:text-zinc-500 focus:outline-none caret-white"
              />

              <div className="mt-2 pt-3 border-t border-white/[0.08] flex items-center justify-between gap-3">
                <button
                  type="button"
                  disabled={extractingFile || sendingConvId !== null}
                  onClick={() => fileInputRef.current?.click()}
                  className={`inline-flex h-10 items-center gap-2 rounded-xl border border-white/[0.16] bg-black px-4 text-[14px] font-semibold text-white hover:border-white/30 hover:bg-white/[0.06] transition-colors disabled:opacity-50 cursor-pointer ${FOCUS_RING}`}
                  title="Attach JSON, ICS, CSV, DOCX, XLSX, PPTX, PDF, or TXT (not uploaded to Documents until you confirm)"
                >
                  <Paperclip className="w-4 h-4 text-zinc-300" aria-hidden="true" />
                  <span>Upload file</span>
                </button>

                <button
                  type="button"
                  disabled={!canSend}
                  onClick={() => void sendMessage()}
                  aria-label="Send message"
                  className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full transition-all ${FOCUS_RING} ${
                    canSend
                      ? 'cursor-pointer bg-white text-black hover:bg-zinc-200 active:scale-95'
                      : 'cursor-not-allowed border border-white/[0.14] bg-black text-zinc-500'
                  }`}
                >
                  <ArrowUp className="h-[18px] w-[18px] stroke-[2.5]" aria-hidden="true" />
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
