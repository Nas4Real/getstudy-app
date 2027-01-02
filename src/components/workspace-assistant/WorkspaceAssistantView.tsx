'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUp,
  Calendar,
  Check,
  CheckSquare,
  Copy,
  FileCode2,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  History,
  Loader2,
  Paperclip,
  Plus,
  RotateCw,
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
  WorkspaceFolderSummary,
  WorkspaceGeneratedFile,
} from '@/lib/workspace-assistant/types';
import type {
  StagedExtractionWarning,
  StagedStructuredKind,
} from '@/lib/workspace-assistant/file-extractor';
import type { WorkspaceUiSnapshotCard } from '@/lib/workspace-assistant/workspace-snapshot';
import { FOCUS_RING, NUMERAL_STYLE } from '../common/uiTokens';
import { NotificationBell } from '../notifications/NotificationBell';
import { useWorkspace } from '../workspace/WorkspaceContext';
import { WorkspaceActionCards, type ActionDeepLink, type ActionItemOutcome } from './WorkspaceActionCards';
import { WorkspaceGeneratedFileCard, WorkspaceMessageContent } from './WorkspaceMessageContent';

const CHAT_STORAGE_PREFIX = 'getstudy:wa:chats:v1:';
const MAX_PERSISTED_CONVERSATIONS = 10;
const MAX_PERSISTED_MESSAGES_PER_CONV = 60;
const MAX_CLIENT_HISTORY_BYTES = 36 * 1024;
const MAX_CLIENT_WIRE_BODY_BYTES = 210 * 1024; // Leaves 10 KB margin under server MAX_BODY_BYTES (220 KB)
const EXECUTE_CHUNK_SIZE = 40;
const UTF8_ENCODER = new TextEncoder();

interface UndoTarget {
  readonly actionId: string;
  readonly deleteKind: 'delete_task' | 'delete_event' | 'delete_chapter';
  readonly targetIds: readonly string[];
}

function deriveDeepLinks(
  actions: readonly WorkspaceActionProposal[],
  outcomes: Readonly<Record<string, ActionItemOutcome>>,
): readonly ActionDeepLink[] {
  const links = new Map<string, string>();
  for (const a of actions) {
    if (outcomes[a.id]?.status !== 'applied') continue;
    if (a.kind === 'create_session' || a.kind === 'create_exam' || a.kind === 'update_event') {
      links.set('/calendar', 'Open Calendar');
    } else if (a.kind === 'create_task' || a.kind === 'update_task' || a.kind === 'complete_task') {
      links.set('/tasks', 'Open Tasks');
    } else if (a.kind === 'save_staged_document' || a.kind === 'move_document' || a.kind === 'create_folder') {
      links.set('/documents', 'Open Documents');
    } else if (a.kind === 'create_subject' || a.kind === 'create_chapter' || a.kind === 'update_chapter') {
      links.set('/subjects', 'Open Subjects');
    }
  }
  return [...links.entries()].map(([href, label]) => ({ href, label }));
}

const MAX_PERSISTED_FILE_BYTES = 32 * 1024;
const MAX_PERSISTED_FILES_TOTAL_BYTES = 128 * 1024;

function sanitizeConversationsForStorage(
  conversations: readonly AssistantConversation[],
  includeGeneratedFiles = true,
): readonly AssistantConversation[] {
  let remainingFileBudget = includeGeneratedFiles ? MAX_PERSISTED_FILES_TOTAL_BYTES : 0;
  return conversations.slice(0, MAX_PERSISTED_CONVERSATIONS).map((c) => {
    const sliced = c.messages.slice(-MAX_PERSISTED_MESSAGES_PER_CONV);
    // Walk newest-first to retain most recent small generated files within strict budget
    const keepFileIds = new Set<string>();
    for (let i = sliced.length - 1; i >= 0; i -= 1) {
      const gf = sliced[i]!.generatedFile;
      if (gf && gf.sizeBytes <= MAX_PERSISTED_FILE_BYTES && gf.sizeBytes <= remainingFileBudget) {
        keepFileIds.add(sliced[i]!.id);
        remainingFileBudget -= gf.sizeBytes;
      }
    }
    return {
      id: c.id,
      title: c.title,
      timestamp: c.timestamp,
      messages: sliced.map((m) => ({
        id: m.id,
        sender: m.sender,
        text: m.text,
        timestamp: m.timestamp,
        attachedFiles: m.attachedFiles,
        snapshot: m.snapshot,
        generatedFile: keepFileIds.has(m.id) ? m.generatedFile : undefined,
        actions: m.actions,
        warnings: m.warnings,
        error: m.error,
        // Omit raw File blobs, folders lists, & retry snapshots from sessionStorage
      })),
    };
  });
}

const ACCEPTED_FILE_EXTENSIONS =
  '.json,.csv,.tsv,.ics,.docx,.xlsx,.pptx,.pdf,.txt,.md,.markdown,.tex,.doc,.png,.jpg,.jpeg,.webp';
const MAX_STAGED_FILES = 5;
const MAX_CLIENT_TOTAL_STAGED_CHARS = 28_000;
const FRESH_KEY_RETRY_CODES = new Set<string>([
  'provider_unavailable',
  'ai_unavailable',
  'invalid_model_json',
  'invalid_model_envelope',
  'empty_assistant_reply',
  'provider_policy_blocked',
  'settlement_error',
  'idempotency_conflict',
  'attempt_already_terminal',
  'internal_error',
]);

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

interface RetryRequestSnapshot {
  readonly convId: string;
  readonly text: string;
  readonly idempotencyKey: string;
  readonly history: readonly { readonly role: 'user' | 'assistant'; readonly text: string }[];
  readonly files: readonly StagedChatFile[];
}

interface AssistantMessage {
  readonly id: string;
  readonly sender: 'user' | 'assistant';
  readonly text: string;
  readonly timestamp: string;
  readonly attachedFiles?: readonly { readonly fileName: string; readonly kindLabel: string }[];
  readonly snapshot?: WorkspaceUiSnapshotCard | null;
  readonly generatedFile?: WorkspaceGeneratedFile | null;
  readonly actions?: readonly WorkspaceActionProposal[];
  readonly warnings?: readonly string[];
  readonly folders?: readonly WorkspaceFolderSummary[];
  readonly error?: boolean;
  readonly retryable?: boolean;
  readonly retrySnapshot?: RetryRequestSnapshot | null;
  readonly stagedFilesRef?: readonly StagedChatFile[];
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

interface PersistedWorkspaceSession {
  readonly conversations: AssistantConversation[];
  readonly activeConvId: string;
  readonly outcomesByActionId: Readonly<Record<string, ActionItemOutcome>>;
}

function readPersistedSession(storageKey: string): PersistedWorkspaceSession {
  const empty: PersistedWorkspaceSession = {
    conversations: [],
    activeConvId: '',
    outcomesByActionId: {},
  };
  if (typeof window === 'undefined') return empty;
  try {
    const raw = window.sessionStorage.getItem(storageKey);
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Partial<PersistedWorkspaceSession>;
    return {
      conversations: Array.isArray(parsed.conversations) ? parsed.conversations : [],
      activeConvId: typeof parsed.activeConvId === 'string' ? parsed.activeConvId : '',
      outcomesByActionId:
        parsed.outcomesByActionId && typeof parsed.outcomesByActionId === 'object'
          ? parsed.outcomesByActionId
          : {},
    };
  } catch {
    return empty;
  }
}

export function WorkspaceAssistantView() {
  const { user, notify, zone, invalidateCache, refreshReminders, refreshSubjects } = useWorkspace();
  const storageKey = `${CHAT_STORAGE_PREFIX}${user.id}`;

  const [conversations, setConversations] = useState<AssistantConversation[]>([]);
  const [activeConvId, setActiveConvId] = useState('');
  const [historyOpen, setHistoryOpen] = useState(false);

  const [inputText, setInputText] = useState('');
  // Newly attached files for the current composer turn
  const [composerFiles, setComposerFiles] = useState<readonly StagedChatFile[]>([]);
  // Active files pinned in this conversation so multi-turn follow-ups ("yes, save it there") keep working!
  const [convFilesByConvId, setConvFilesByConvId] = useState<Readonly<Record<string, readonly StagedChatFile[]>>>({});
  const [extractingFile, setExtractingFile] = useState(false);
  const [draggingOver, setDraggingOver] = useState(false);
  const [sendingConvId, setSendingConvId] = useState<string | null>(null);

  const [outcomesByActionId, setOutcomesByActionId] = useState<Readonly<Record<string, ActionItemOutcome>>>({});
  const [undoByMsgId, setUndoByMsgId] = useState<Readonly<Record<string, readonly UndoTarget[]>>>({});
  const [reservedActionIds, setReservedActionIds] = useState<ReadonlySet<string>>(() => new Set());
  const [busyMessageId, setBusyMessageId] = useState<string | null>(null);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const hydratedKeyRef = useRef<string | null>(null);

  // SSR-safe, account-scoped sessionStorage hydration (zero hydration mismatch on reload & clean account switch)
  useEffect(() => {
    let cancelled = false;
    try {
      for (let i = window.sessionStorage.length - 1; i >= 0; i -= 1) {
        const k = window.sessionStorage.key(i);
        if (k && k.startsWith(CHAT_STORAGE_PREFIX) && k !== storageKey) {
          window.sessionStorage.removeItem(k);
        }
      }
    } catch {
      // Ignore storage access errors
    }
    const persisted = readPersistedSession(storageKey);
    void Promise.resolve().then(() => {
      if (cancelled) return;
      hydratedKeyRef.current = storageKey;
      setConversations(persisted.conversations);
      setActiveConvId(persisted.activeConvId);
      setOutcomesByActionId(persisted.outcomesByActionId);
    });
    return () => {
      cancelled = true;
    };
  }, [storageKey]);

  useEffect(() => {
    if (hydratedKeyRef.current !== storageKey) return;
    try {
      window.sessionStorage.setItem(
        storageKey,
        JSON.stringify({
          conversations: sanitizeConversationsForStorage(conversations, true),
          activeConvId,
          outcomesByActionId,
        }),
      );
    } catch {
      // Retry once without generatedFile blobs if storage quota is tight so chat history & outcomes still persist
      try {
        window.sessionStorage.setItem(
          storageKey,
          JSON.stringify({
            conversations: sanitizeConversationsForStorage(conversations, false),
            activeConvId,
            outcomesByActionId,
          }),
        );
      } catch {
        // Ignore unrecoverable storage errors
      }
    }
  }, [storageKey, conversations, activeConvId, outcomesByActionId]);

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
  const activeConvPinnedFiles = activeConvId ? convFilesByConvId[activeConvId] ?? [] : [];
  const isSendingInActive = sendingConvId !== null && sendingConvId === activeConvId;

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, isSendingInActive]);

  const stageSelectedFiles = useCallback(
    async (fileList: readonly File[]) => {
      if (fileList.length === 0) return;
      extractAbortRef.current?.abort();
      const controller = new AbortController();
      extractAbortRef.current = controller;
      const seq = ++extractSeqRef.current;
      setExtractingFile(true);

      const extractedBatch: StagedChatFile[] = [];
      try {
        for (const file of fileList.slice(0, MAX_STAGED_FILES)) {
          if (seq !== extractSeqRef.current) return;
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
            notify(data.error?.message || `Could not inspect "${file.name}".`, 'error');
            continue;
          }
          extractedBatch.push({
            ...data.stagedFile,
            localId: crypto.randomUUID(),
            rawFile: file,
          });
        }

        if (extractedBatch.length > 0 && seq === extractSeqRef.current) {
          setComposerFiles((prev) => {
            const bySha = new Map(prev.map((f) => [f.sha256, f]));
            for (const item of extractedBatch) bySha.set(item.sha256, item);
            return [...bySha.values()].slice(0, MAX_STAGED_FILES);
          });
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (seq === extractSeqRef.current) {
          notify('Network error while reading file(s).', 'error');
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
      const files = Array.from(e.target.files ?? []);
      e.target.value = '';
      if (files.length > 0) void stageSelectedFiles(files);
    },
    [stageSelectedFiles],
  );

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setDraggingOver(false);
      const files = Array.from(e.dataTransfer.files ?? []);
      if (files.length > 0) void stageSelectedFiles(files);
    },
    [stageSelectedFiles],
  );

  const startNewChat = useCallback(() => {
    extractAbortRef.current?.abort();
    extractSeqRef.current += 1;
    setExtractingFile(false);
    setActiveConvId('');
    setComposerFiles([]);
    setInputText('');
    setHistoryOpen(false);
    textareaRef.current?.focus();
  }, []);

  async function dispatchChatRequest(req: RetryRequestSnapshot, replaceErrorMsgId?: string) {
    sendingRef.current = true;
    setSendingConvId(req.convId);

    try {
      const perFileBudget = Math.floor(MAX_CLIENT_TOTAL_STAGED_CHARS / Math.max(1, req.files.length));
      const serializedStagedFiles = req.files.map((f) => ({
        fileId: f.localId,
        fileName: f.fileName,
        structuredKind: f.structuredKind,
        libraryCompatible: f.libraryCompatible,
        extractedText:
          f.extractedText.length > perFileBudget
            ? `${f.extractedText.slice(0, perFileBudget)}\n[... truncated ...]`
            : f.extractedText,
        summaryHint: f.summaryHint,
        extractionWarning: f.extractionWarning,
        duplicateFolderPath: f.duplicateMatch?.folderPath ?? null,
        duplicateDocumentId: f.duplicateMatch?.documentId ?? null,
      }));
      const timeZone = zone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      const boundedHistory = [...req.history];
      let bodyStr = JSON.stringify({
        conversationId: req.convId,
        message: req.text,
        timeZone,
        idempotencyKey: req.idempotencyKey,
        history: boundedHistory,
        stagedFiles: serializedStagedFiles,
      });
      // Guarantee oldest history turns drop before a multi-byte UTF-8 request can hit 413
      while (boundedHistory.length > 0 && UTF8_ENCODER.encode(bodyStr).byteLength > MAX_CLIENT_WIRE_BODY_BYTES) {
        boundedHistory.shift();
        bodyStr = JSON.stringify({
          conversationId: req.convId,
          message: req.text,
          timeZone,
          idempotencyKey: req.idempotencyKey,
          history: boundedHistory,
          stagedFiles: serializedStagedFiles,
        });
      }

      const res = await fetch('/api/workspace-assistant/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: bodyStr,
      });

      const data = (await res.json()) as {
        reply?: string;
        snapshot?: WorkspaceUiSnapshotCard | null;
        generatedFile?: WorkspaceGeneratedFile | null;
        actions?: WorkspaceActionProposal[];
        warnings?: string[];
        folders?: WorkspaceFolderSummary[];
        error?: { message?: string; retryable?: boolean; code?: string };
      };

      const errCode = data.error?.code ?? '';
      const needsFreshKey = res.status === 429 || FRESH_KEY_RETRY_CODES.has(errCode);
      const nextRetrySnapshot: RetryRequestSnapshot = needsFreshKey
        ? { ...req, idempotencyKey: crypto.randomUUID() }
        : req;
      const isRetryableError =
        errCode === 'idempotency_conflict' ||
        errCode === 'attempt_already_terminal' ||
        (res.status !== 402 &&
          res.status !== 400 &&
          res.status !== 413 &&
          data.error?.retryable !== false);

      const assistantMsg: AssistantMessage =
        res.ok && data.reply
          ? {
              id: crypto.randomUUID(),
              sender: 'assistant',
              text: data.reply,
              timestamp: nowClock(),
              snapshot: data.snapshot ?? null,
              generatedFile: data.generatedFile ?? null,
              actions: data.actions ?? [],
              warnings: data.warnings ?? [],
              folders: data.folders ?? [],
              stagedFilesRef: req.files,
            }
          : {
              id: crypto.randomUUID(),
              sender: 'assistant',
              text: data.error?.message || 'Could not reach the workspace assistant. Please try again.',
              timestamp: nowClock(),
              error: true,
              retryable: isRetryableError,
              retrySnapshot: nextRetrySnapshot,
            };

      setConversations((prev) =>
        prev.map((c) => {
          if (c.id !== req.convId) return c;
          const base = replaceErrorMsgId
            ? c.messages.filter((m) => m.id !== replaceErrorMsgId)
            : c.messages;
          return { ...c, messages: [...base, assistantMsg] };
        }),
      );
    } catch {
      const errMsg: AssistantMessage = {
        id: crypto.randomUUID(),
        sender: 'assistant',
        text: 'Network error while contacting the workspace assistant.',
        timestamp: nowClock(),
        error: true,
        retryable: true,
        retrySnapshot: req,
      };
      setConversations((prev) =>
        prev.map((c) => {
          if (c.id !== req.convId) return c;
          const base = replaceErrorMsgId
            ? c.messages.filter((m) => m.id !== replaceErrorMsgId)
            : c.messages;
          return { ...c, messages: [...base, errMsg] };
        }),
      );
    } finally {
      sendingRef.current = false;
      setSendingConvId(null);
    }
  }

  async function sendMessage(overrideText?: string) {
    const text = (overrideText ?? inputText).trim();
    if ((!text && composerFiles.length === 0) || sendingRef.current || sendingConvId !== null || extractingFile) {
      return;
    }

    const newlyUploaded = composerFiles;
    const convId = activeConvId || crypto.randomUUID();

    // Merge newly uploaded files with conversation's pinned active files (deduped by sha256, max 5)
    const existingPinned = convFilesByConvId[convId] ?? [];
    const mergedMap = new Map<string, StagedChatFile>();
    for (const f of existingPinned) mergedMap.set(f.sha256, f);
    for (const f of newlyUploaded) mergedMap.set(f.sha256, f);
    const mergedFiles = [...mergedMap.values()].slice(-MAX_STAGED_FILES);

    const userDisplayText =
      text ||
      (newlyUploaded.length === 1
        ? `Analyze "${newlyUploaded[0]!.fileName}" and suggest what to add or where to file it.`
        : `Analyze these ${newlyUploaded.length} files and suggest what to add or where to file them.`);

    const userMsg: AssistantMessage = {
      id: crypto.randomUUID(),
      sender: 'user',
      text: userDisplayText,
      timestamp: nowClock(),
      attachedFiles:
        newlyUploaded.length > 0
          ? newlyUploaded.map((f) => ({
              fileName: f.fileName,
              kindLabel: formatKindBadge(f.structuredKind, f.extension),
            }))
          : undefined,
    };

    // Keep up to 60 non-error messages newest-first within a true UTF-8 serialized byte ceiling
    // (server sends last 24 to the LLM and uses all 60 for full conversation file exports).
    const historyCandidates = (activeConv?.messages ?? []).filter((m) => !m.error).slice(-60);
    const prevHistoryReversed: { role: 'user' | 'assistant'; text: string }[] = [];
    let historyBudgetBytes = MAX_CLIENT_HISTORY_BYTES;
    for (let i = historyCandidates.length - 1; i >= 0; i -= 1) {
      const m = historyCandidates[i]!;
      const entry = { role: m.sender, text: m.text.slice(0, 1000) };
      const entryBytes = UTF8_ENCODER.encode(JSON.stringify(entry)).byteLength + 1;
      if (entryBytes > historyBudgetBytes && prevHistoryReversed.length > 0) break;
      prevHistoryReversed.push(entry);
      historyBudgetBytes -= entryBytes;
    }
    const prevHistory = prevHistoryReversed.reverse();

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
    if (mergedFiles.length > 0) {
      setConvFilesByConvId((prev) => ({ ...prev, [convId]: mergedFiles }));
    }
    setActiveConvId(convId);
    setInputText('');
    setComposerFiles([]);

    await dispatchChatRequest({
      convId,
      text,
      idempotencyKey: crypto.randomUUID(),
      history: prevHistory,
      files: mergedFiles,
    });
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
        if (serverActions.length > 0) {
          try {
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
            const data = (await res.json().catch(() => ({}))) as {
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
              const newUndoTargets: UndoTarget[] = [];
              for (const r of data.execution.results) {
                if (r.ok) {
                  nextOutcomes[r.actionId] = { status: 'applied' };
                  appliedCount += 1;
                  // Only undo rows genuinely created in this turn (never pre-existing reused IDs!)
                  const ids = Array.isArray(r.createdIds) ? r.createdIds : [];
                  if (ids.length > 0) {
                    // Only offer Undo on tables where authenticated role holds DELETE (never subjects/folders!)
                    if (r.kind === 'create_task') {
                      newUndoTargets.push({ actionId: r.actionId, deleteKind: 'delete_task', targetIds: ids });
                    } else if (r.kind === 'create_session' || r.kind === 'create_exam') {
                      newUndoTargets.push({ actionId: r.actionId, deleteKind: 'delete_event', targetIds: ids });
                    } else if (r.kind === 'create_chapter') {
                      newUndoTargets.push({ actionId: r.actionId, deleteKind: 'delete_chapter', targetIds: ids });
                    }
                  }
                } else {
                  nextOutcomes[r.actionId] = { status: 'failed', error: r.error || 'Action failed.' };
                  failedCount += 1;
                }
              }
              if (newUndoTargets.length > 0) {
                setUndoByMsgId((prev) => ({
                  ...prev,
                  [msg.id]: [...(prev[msg.id] ?? []), ...newUndoTargets],
                }));
              }
            }
          } catch {
            for (const a of serverActions) {
              nextOutcomes[a.id] = {
                status: 'failed',
                error: 'Network error while applying changes. Click Confirm to retry safely.',
              };
              failedCount += 1;
            }
          }
        }

        const availableFiles = msg.stagedFilesRef ?? [];
        for (const saveAction of saveDocActions) {
          const p = saveAction.payload;
          const targetFileId = typeof p.fileId === 'string' ? p.fileId : null;
          const targetFileName = typeof p.fileName === 'string' ? p.fileName.toLowerCase() : null;
          const fileRef =
            (targetFileId ? availableFiles.find((f) => f.localId === targetFileId) : undefined) ??
            (targetFileName ? availableFiles.find((f) => f.fileName.toLowerCase() === targetFileName) : undefined) ??
            (availableFiles.length === 1 ? availableFiles[0] : undefined);

          if (!fileRef) {
            nextOutcomes[saveAction.id] = {
              status: 'failed',
              error: 'The staged file is no longer in browser memory. Re-attach it to save.',
            };
            failedCount += 1;
            continue;
          }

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
                setReservedActionIds((prev) => new Set(prev).add(saveAction.id));
              },
            );
            docReservationsRef.current.delete(saveAction.id);
            setReservedActionIds((prev) => {
              const next = new Set(prev);
              next.delete(saveAction.id);
              return next;
            });
            nextOutcomes[saveAction.id] = { status: 'applied' };
            appliedCount += 1;
            // Remove saved file from active conversation bar so it isn't re-suggested!
            setConvFilesByConvId((prev) => {
              const updated: Record<string, readonly StagedChatFile[]> = {};
              for (const [cid, list] of Object.entries(prev)) {
                updated[cid] = list.filter((f) => f.localId !== fileRef.localId);
              }
              return updated;
            });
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

  const handleUndoApplied = useCallback(
    async (msgId: string) => {
      const targets = undoByMsgId[msgId] ?? [];
      if (targets.length === 0 || confirmingRef.current || busyMessageId) return;
      confirmingRef.current = true;
      setBusyMessageId(msgId);

      const deleteActions: WorkspaceActionProposal[] = [];
      const metaByDeleteActionId = new Map<string, { readonly actionId: string; readonly targetId: string }>();
      for (const t of targets) {
        for (const tid of t.targetIds) {
          const delId = crypto.randomUUID();
          metaByDeleteActionId.set(delId, { actionId: t.actionId, targetId: tid });
          deleteActions.push({
            id: delId,
            kind: t.deleteKind,
            summary: `Undo ${t.deleteKind}`,
            destructive: true,
            payload:
              t.deleteKind === 'delete_task'
                ? { targetTaskId: tid, targetTitle: 'Undo' }
                : t.deleteKind === 'delete_event'
                  ? { targetEventId: tid, targetTitle: 'Undo' }
                  : { targetChapterId: tid, targetTitle: 'Undo' },
          });
        }
      }

      const succeededTargetIds = new Set<string>();
      let revertedCount = 0;
      let failedCount = 0;
      try {
        for (let i = 0; i < deleteActions.length; i += EXECUTE_CHUNK_SIZE) {
          const chunk = deleteActions.slice(i, i + EXECUTE_CHUNK_SIZE);
          try {
            const res = await fetch('/api/workspace-assistant/execute', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              cache: 'no-store',
              body: JSON.stringify({ actions: chunk }),
            });
            const data = (await res.json().catch(() => ({}))) as { execution?: WorkspaceBatchExecutionResult };
            if (!res.ok || !data.execution) {
              failedCount += chunk.length;
            } else {
              for (const r of data.execution.results) {
                if (r.ok) {
                  revertedCount += 1;
                  const meta = metaByDeleteActionId.get(r.actionId);
                  if (meta) succeededTargetIds.add(`${meta.actionId}::${meta.targetId}`);
                } else {
                  failedCount += 1;
                }
              }
            }
          } catch {
            failedCount += chunk.length;
          }
        }

        if (revertedCount > 0) {
          const remainingTargets: UndoTarget[] = [];
          const fullyUndoneActionIds: string[] = [];
          for (const t of targets) {
            const leftover = t.targetIds.filter((tid) => !succeededTargetIds.has(`${t.actionId}::${tid}`));
            if (leftover.length === 0) {
              fullyUndoneActionIds.push(t.actionId);
            } else {
              remainingTargets.push({ ...t, targetIds: leftover });
            }
          }

          if (fullyUndoneActionIds.length > 0) {
            setOutcomesByActionId((prev) => {
              const next = { ...prev };
              for (const aid of fullyUndoneActionIds) next[aid] = { status: 'undone' };
              return next;
            });
          }
          setUndoByMsgId((prev) => {
            const next = { ...prev };
            if (remainingTargets.length === 0) delete next[msgId];
            else next[msgId] = remainingTargets;
            return next;
          });
          invalidateCache(['tasks:', 'calendar:', 'subjects:', 'dashboard:']);
          void refreshSubjects();
          refreshReminders();
          notify(
            failedCount === 0
              ? `Undid ${revertedCount} item${revertedCount === 1 ? '' : 's'}.`
              : `Undid ${revertedCount} item${revertedCount === 1 ? '' : 's'} (${failedCount} failed — click Undo to retry).`,
            failedCount === 0 ? 'success' : 'error',
          );
        } else {
          notify('Could not undo the applied items.', 'error');
        }
      } catch {
        notify('Network error while undoing changes.', 'error');
      } finally {
        confirmingRef.current = false;
        setBusyMessageId(null);
      }
    },
    [busyMessageId, invalidateCache, notify, refreshReminders, refreshSubjects, undoByMsgId],
  );

  const handleCancelActions = useCallback((pending: readonly WorkspaceActionProposal[]) => {
    setOutcomesByActionId((prev) => {
      const next = { ...prev };
      for (const a of pending) next[a.id] = { status: 'cancelled' };
      return next;
    });
  }, []);

  const canSend =
    (inputText.trim().length > 0 || composerFiles.length > 0) &&
    sendingConvId === null &&
    !extractingFile;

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
      {draggingOver && (
        <div className="absolute inset-0 z-40 bg-black/85 backdrop-blur-sm border-2 border-dashed border-white/40 flex flex-col items-center justify-center gap-3 pointer-events-none">
          <Upload className="w-10 h-10 text-white" aria-hidden="true" />
          <p className="text-[18px] font-bold text-white">Drop up to 5 files to inspect in chat</p>
          <p className="text-[14px] text-zinc-400">
            JSON, ICS, CSV, DOCX, XLSX, PPTX, PDF, TXT — never added to Documents until you confirm
          </p>
        </div>
      )}

      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={ACCEPTED_FILE_EXTENSIONS}
        onChange={handleFileInputChange}
        className="hidden"
        aria-hidden="true"
      />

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

        <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
          <div className="flex-1 overflow-y-auto px-4 sm:px-8 py-8">
            <div className="w-full max-w-[820px] mx-auto">
              {messages.length === 0 ? (
                <div className="py-12 sm:py-16 space-y-8">
                  <div className="space-y-2.5">
                    <h2 className="text-[28px] sm:text-[32px] font-extrabold tracking-tight text-white">
                      Your personal academic assistant
                    </h2>
                    <p className="text-[16px] text-zinc-400 max-w-2xl leading-relaxed">
                      Ask any question, prioritize your week, draft emails, or organize tasks, exams, calendar sessions, and folders — or drop up to 5{' '}
                      <span className="text-zinc-200 font-medium">
                        JSON timetables, ICS calendars, DOCX, XLSX, CSV, or PDFs
                      </span>{' '}
                      to import weekly schedules and file documents into the right folder.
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
                        <span>Upload timetable or documents</span>
                      </div>
                      <p className="text-[14px] text-zinc-400">
                        Import a JSON/ICS/DOCX/XLSX timetable (even recurring weeks) or sort PDFs into folders.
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
                          {msg.attachedFiles && msg.attachedFiles.length > 0 && (
                            <div className="flex flex-wrap gap-1.5">
                              {msg.attachedFiles.map((af, idx) => (
                                <div
                                  key={idx}
                                  className="inline-flex items-center gap-2 rounded-lg border border-white/[0.16] bg-black/60 px-2.5 py-1 text-[12.5px] text-zinc-200"
                                >
                                  <Paperclip className="w-3.5 h-3.5 text-sky-400 shrink-0" aria-hidden="true" />
                                  <span className="font-semibold truncate max-w-[200px]">{af.fileName}</span>
                                  <span className="text-zinc-400">· {af.kindLabel}</span>
                                </div>
                              ))}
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
                          {msg.error ? (
                            <p
                              dir="auto"
                              className="text-[16px] leading-[1.7] text-zinc-100 whitespace-pre-wrap break-words"
                            >
                              {msg.text}
                            </p>
                          ) : (
                            <WorkspaceMessageContent text={msg.text} />
                          )}

                          {msg.generatedFile && <WorkspaceGeneratedFileCard file={msg.generatedFile} />}

                          {msg.error && msg.retryable && msg.retrySnapshot && (
                            <div className="mt-3">
                              <button
                                type="button"
                                disabled={sendingConvId !== null}
                                onClick={() => void dispatchChatRequest(msg.retrySnapshot!, msg.id)}
                                className={`inline-flex items-center gap-1.5 h-9 px-4 rounded-full border border-white/[0.2] bg-black hover:bg-white/[0.08] text-[13.5px] font-semibold text-white cursor-pointer disabled:opacity-50 ${FOCUS_RING}`}
                              >
                                <RotateCw className="w-3.5 h-3.5" aria-hidden="true" />
                                <span>Retry</span>
                              </button>
                            </div>
                          )}

                          {msg.snapshot && msg.snapshot.items.length > 0 && (
                            <div className="mt-4 rounded-2xl border border-white/[0.14] bg-[#050507] overflow-hidden">
                              <div className="px-4 sm:px-5 py-3 bg-black border-b border-white/[0.08] flex items-center justify-between gap-2">
                                <span className="text-[14px] font-bold text-white">
                                  {msg.snapshot.title}
                                </span>
                                <span
                                  style={NUMERAL_STYLE}
                                  className="text-[12px] text-zinc-400 tabular-nums"
                                >
                                  {msg.snapshot.items.length} {msg.snapshot.items.length === 1 ? 'item' : 'items'}
                                </span>
                              </div>
                              <div className="divide-y divide-white/[0.07]">
                                {msg.snapshot.items.map((item) => (
                                  <div
                                    key={item.id}
                                    className="px-4 sm:px-5 py-3.5 flex items-center justify-between gap-3 hover:bg-white/[0.02] transition-colors"
                                  >
                                    <div className="min-w-0 space-y-0.5">
                                      <p className="text-[14.5px] font-semibold text-white truncate">
                                        {item.title}
                                      </p>
                                      {item.subtitle && (
                                        <p className="text-[13px] text-zinc-400 truncate">
                                          {item.subtitle}
                                        </p>
                                      )}
                                    </div>
                                    <div className="text-right shrink-0 space-y-0.5">
                                      {item.meta && (
                                        <p
                                          style={NUMERAL_STYLE}
                                          className="text-[12.5px] font-semibold text-zinc-200 tabular-nums"
                                        >
                                          {item.meta}
                                        </p>
                                      )}
                                      {item.badge && (
                                        <span className="inline-flex items-center rounded-md border border-sky-500/25 bg-sky-500/10 px-1.5 py-0.5 text-[11px] font-semibold text-sky-300">
                                          {item.badge}
                                        </span>
                                      )}
                                    </div>
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}

                          {msg.actions && msg.actions.length > 0 ? (
                            <WorkspaceActionCards
                              messageId={msg.id}
                              actions={msg.actions}
                              warnings={msg.warnings}
                              folders={msg.folders}
                              reservedActionIds={reservedActionIds}
                              outcomes={outcomesByActionId}
                              busy={busyMessageId !== null}
                              undoableCount={(undoByMsgId[msg.id] ?? []).reduce(
                                (sum, t) => sum + t.targetIds.length,
                                0,
                              )}
                              deepLinks={deriveDeepLinks(msg.actions, outcomesByActionId)}
                              onConfirmSelected={(selected) => void handleConfirmActions(msg, selected)}
                              onCancelAll={handleCancelActions}
                              onUndoApplied={() => void handleUndoApplied(msg.id)}
                            />
                          ) : (
                            msg.warnings &&
                            msg.warnings.length > 0 && (
                              <div className="mt-3 rounded-xl border border-amber-500/25 bg-amber-500/[0.07] px-4 py-2.5 space-y-1">
                                {msg.warnings.map((w, i) => (
                                  <p key={i} className="text-[13px] text-amber-200/90">
                                    • {w}
                                  </p>
                                ))}
                              </div>
                            )
                          )}
                        </div>

                        <div className="flex items-center gap-3 pl-1 text-[12px] text-zinc-500">
                          <span>{msg.timestamp}</span>
                          {!msg.error && (
                            <button
                              type="button"
                              onClick={async () => {
                                try {
                                  await navigator.clipboard.writeText(msg.text);
                                  setCopiedMsgId(msg.id);
                                  setTimeout(() => setCopiedMsgId((cur) => (cur === msg.id ? null : cur)), 1800);
                                } catch {
                                  // Clipboard unavailable
                                }
                              }}
                              className={`inline-flex items-center gap-1 text-zinc-500 hover:text-zinc-200 transition-colors cursor-pointer rounded ${FOCUS_RING}`}
                            >
                              {copiedMsgId === msg.id ? (
                                <>
                                  <Check className="w-3.5 h-3.5 text-emerald-400" aria-hidden="true" />
                                  <span>Copied</span>
                                </>
                              ) : (
                                <>
                                  <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                                  <span>Copy</span>
                                </>
                              )}
                            </button>
                          )}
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

          <div className="shrink-0 px-4 sm:px-8 pb-5 pt-2 bg-gradient-to-t from-black via-black to-transparent">
            {/* Subtle pinned active files bar for multi-turn follow-ups */}
            {activeConvPinnedFiles.length > 0 && (
              <div className="w-full max-w-[820px] mx-auto mb-2 px-3 py-2 rounded-xl border border-white/[0.10] bg-[#050507]/90 flex flex-wrap items-center gap-2">
                <span className="text-[11.5px] font-bold uppercase tracking-[0.06em] text-zinc-500">
                  Active in chat:
                </span>
                {activeConvPinnedFiles.map((f) => (
                  <span
                    key={f.localId}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.12] bg-black px-2.5 py-0.5 text-[12.5px] text-zinc-200"
                  >
                    <FileKindIcon kind={f.structuredKind} />
                    <span className="max-w-[160px] truncate font-medium">{f.fileName}</span>
                    {f.libraryCompatible && !f.duplicateMatch && (
                      <span className="text-[11px] text-amber-300/80">· not in Docs</span>
                    )}
                    <button
                      type="button"
                      onClick={() =>
                        setConvFilesByConvId((prev) => ({
                          ...prev,
                          [activeConvId]: (prev[activeConvId] ?? []).filter((x) => x.localId !== f.localId),
                        }))
                      }
                      aria-label={`Detach ${f.fileName} from conversation`}
                      className={`text-zinc-500 hover:text-red-400 cursor-pointer rounded ${FOCUS_RING}`}
                    >
                      <X className="w-3 h-3" aria-hidden="true" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            <div className="w-full max-w-[820px] mx-auto rounded-[24px] border border-white/[0.15] bg-[#050507] p-4 transition-colors focus-within:border-white/40">
              {(composerFiles.length > 0 || extractingFile) && (
                <div className="pb-3 px-1 flex flex-wrap gap-2">
                  {extractingFile && (
                    <div className="inline-flex items-center gap-2 rounded-xl border border-white/[0.14] bg-black px-3 py-1.5 text-[13.5px] text-zinc-300">
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-sky-400" aria-hidden="true" />
                      <span>Reading file(s)…</span>
                    </div>
                  )}
                  {composerFiles.map((file) => (
                    <div
                      key={file.localId}
                      className="inline-flex flex-wrap items-center gap-2 rounded-xl border border-white/[0.18] bg-black px-3 py-1.5 text-[13.5px] text-white"
                    >
                      <FileKindIcon kind={file.structuredKind} />
                      <span className="max-w-[200px] truncate font-semibold">{file.fileName}</span>
                      <span className="text-[12px] text-zinc-400">
                        {formatKindBadge(file.structuredKind, file.extension)} · {fileSizeLabel(file.sizeBytes)}
                      </span>
                      {file.duplicateMatch ? (
                        <span className="text-[12px] font-semibold text-emerald-400">
                          · Already in {file.duplicateMatch.folderPath}
                        </span>
                      ) : file.extractionWarning === 'image_no_ocr' ? (
                        <span className="text-[12px] font-medium text-amber-300/90">
                          · Image (can file to Docs; photo OCR not enabled yet)
                        </span>
                      ) : (
                        <span className="text-[12px] font-medium text-amber-300/90">
                          · Staged (not in Docs)
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          setComposerFiles((prev) => prev.filter((item) => item.localId !== file.localId))
                        }
                        aria-label={`Remove ${file.fileName}`}
                        className={`ml-0.5 text-zinc-400 hover:text-red-400 cursor-pointer rounded ${FOCUS_RING}`}
                      >
                        <X className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <textarea
                ref={textareaRef}
                aria-label="Message your workspace assistant"
                maxLength={8000}
                rows={inputText.length > 240 ? 4 : inputText.length > 120 ? 3 : 2}
                value={inputText}
                onChange={(e) => setInputText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void sendMessage();
                  }
                }}
                placeholder={
                  composerFiles.length > 0
                    ? `Tell me what to do with ${composerFiles.length === 1 ? `"${composerFiles[0]!.fileName}"` : `these ${composerFiles.length} files`}, or press Enter to analyze…`
                    : 'Ask anything, plan your week, add tasks, upload timetables or PDFs…'
                }
                className="min-h-[54px] w-full resize-none bg-transparent px-1.5 py-1 text-[16.5px] leading-relaxed text-white placeholder:text-zinc-500 focus:outline-none caret-white"
              />

              <div className="mt-2 pt-3 border-t border-white/[0.08] flex items-center justify-between gap-3">
                <button
                  type="button"
                  disabled={extractingFile || sendingConvId !== null}
                  onClick={() => fileInputRef.current?.click()}
                  className={`inline-flex h-10 items-center gap-2 rounded-xl border border-white/[0.16] bg-black px-4 text-[14px] font-semibold text-white hover:border-white/30 hover:bg-white/[0.06] transition-colors disabled:opacity-50 cursor-pointer ${FOCUS_RING}`}
                  title="Upload up to 5 files (JSON, ICS, CSV, DOCX, XLSX, PPTX, PDF, TXT) — never uploaded to Documents until you confirm"
                >
                  <Paperclip className="w-4 h-4 text-zinc-300" aria-hidden="true" />
                  <span>Upload files</span>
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
