'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Check,
  ChevronRight,
  FileText,
  Folder,
  FolderOpen,
  Loader2,
  Plus,
  Search,
  Upload,
  X,
} from 'lucide-react';
import { browserSupabase } from '@/lib/supabase/client';
import { printMediumDate } from '@/lib/workspace/dates';
import {
  computeBlobSha256Hex,
  createSequentialHashRunner,
  describeDuplicateIndexStatus,
} from '@/lib/workspace/documentDedup';
import {
  discardPendingDocument,
  documentCategories,
  fileSizeLabel,
  findOwnerDocumentBySha256,
  readDocumentsIndexStatus,
  resolveAttachmentUiStatus,
  retryDocumentIndex,
  uploadDocument,
  verifyOwnerDocumentStillAttachable,
  type DocumentCategory,
  type DocumentFolder,
  type DocumentIndexState,
  type DocumentReservation,
  type DocumentUploadData,
  type OwnerDocumentDuplicateMatch,
} from '@/lib/workspace/documents';
import { ModalShell } from '../common/ModalShell';
import {
  CLOSE_ICON_BUTTON,
  FOCUS_RING,
  NUMERAL_STYLE,
  PRIMARY_PILL,
  SECONDARY_PILL,
} from '../common/uiTokens';
import { useWorkspace } from '../workspace/WorkspaceContext';
import type { Source } from './ChatProvider';

interface LibraryDocRow {
  readonly id: string;
  readonly title: string;
  readonly fileName: string;
  readonly sizeLabel: string;
  readonly dateLabel: string;
  readonly category: string;
  readonly subjectName: string;
}

interface QueuedUploadItem {
  readonly key: string;
  readonly file: File;
  readonly title: string;
  readonly fileName: string;
  readonly sizeLabel: string;
  readonly contentSha256?: string | null;
  readonly checkingDuplicate?: boolean;
  readonly duplicateMatch?: OwnerDocumentDuplicateMatch | null;
  readonly skipUpload?: boolean;
}

const PAGE_SIZE = 25;

function formatTitleFromFile(fileName: string): string {
  const withoutExt = fileName.replace(/\.[^/.]+$/, '');
  const cleaned = withoutExt.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned || fileName;
}

function guessCategory(fileName: string): DocumentUploadData['category'] {
  const lower = fileName.toLowerCase();
  if (/emploi[\s_-]*du[\s_-]*temps|timetable|schedule|planning|horaire|calendrier|edt\b/.test(lower)) {
    return 'schedule';
  }
  if (/summary|summar|resum|résum|fiche|synthese|synthèse|recap|cheat|formul/.test(lower)) {
    return 'summary';
  }
  if (/exam|concours|partiel|midterm|final|annale|bac|\bds\b/.test(lower)) {
    return 'past_exam';
  }
  if (/\btd\b|\btp\b|devoir|serie|série|exercice|exercise|problem|sheet|lab|corrig/.test(lower)) {
    return 'problem_set';
  }
  if (/cours|course|chapitre|chapter|lecture|poly|note|slide/.test(lower)) {
    return 'course_notes';
  }
  return 'summary';
}

function literalSearch(term: string): string {
  return JSON.stringify(term.trim().replace(/[.*+?^$(){}|[\]\\]/g, '\\$&'));
}

function categoryLabel(raw: string): string {
  if (Object.hasOwn(documentCategories, raw)) {
    return documentCategories[raw as DocumentCategory];
  }
  return raw;
}

function statusMeta(state?: DocumentIndexState): {
  readonly label: string;
  readonly cls: string;
} | null {
  if (!state) return null;
  const resolved = resolveAttachmentUiStatus(state, { checked: true });
  if (resolved.state === 'unsupported') {
    return { label: resolved.shortLabel, cls: 'text-zinc-400' };
  }
  if (resolved.tone === 'ready') return { label: resolved.shortLabel, cls: 'text-emerald-400' };
  if (resolved.tone === 'active') return { label: resolved.shortLabel, cls: 'text-sky-400' };
  if (resolved.tone === 'warn') return { label: resolved.shortLabel, cls: 'text-amber-300' };
  if (resolved.tone === 'error') return { label: resolved.shortLabel, cls: 'text-red-400' };
  return null;
}

function mapRawDocRow(row: {
  id: string | null;
  title: string | null;
  file_name: string | null;
  size_bytes: number | null;
  created_at: string | null;
  category: string | null;
  subject_name: string | null;
}): LibraryDocRow | null {
  if (!row.id) return null;
  return {
    id: row.id,
    title: row.title || row.file_name || 'Document',
    fileName: row.file_name || row.title || 'Document',
    sizeLabel: row.size_bytes === null ? '—' : fileSizeLabel(row.size_bytes),
    dateLabel: row.created_at ? printMediumDate(row.created_at) : '',
    category: row.category || 'summary',
    subjectName: row.subject_name || 'General',
  };
}

export function SourcePicker({
  onPick,
  close,
  selectedId,
}: {
  readonly onPick: (source: Source) => void;
  readonly close: () => void;
  readonly initial?: Source['kind'] | 'upload';
  readonly selectedId?: string;
}) {
  const { invalidateCache, notify } = useWorkspace();

  // Top-level screen inside locked Upload Modal -> Folder Browser flow
  const [screen, setScreen] = useState<'upload' | 'library'>('upload');

  // Multi-file upload queue state
  const [dragging, setDragging] = useState(false);
  const [queue, setQueue] = useState<QueuedUploadItem[]>([]);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<{ done: number; total: number } | null>(null);
  const [uploadError, setUploadError] = useState('');
  const [totalLibraryCount, setTotalLibraryCount] = useState<number | null>(null);
  const [revalidatingAttach, setRevalidatingAttach] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const activeQueueKeysRef = useRef(new Set<string>());
  const hashRunnerRef = useRef(createSequentialHashRunner());

  useEffect(() => {
    const runner = createSequentialHashRunner();
    hashRunnerRef.current = runner;
    const keys = activeQueueKeysRef.current;
    return () => {
      keys.clear();
      runner.dispose();
    };
  }, []);

  // Folder browser state (scales to hundreds of documents)
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [folderPath, setFolderPath] = useState<DocumentFolder[]>([]);
  const [folders, setFolders] = useState<DocumentFolder[]>([]);
  const [docs, setDocs] = useState<LibraryDocRow[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loadingLibrary, setLoadingLibrary] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [libraryError, setLibraryError] = useState('');
  const [indexStatuses, setIndexStatuses] = useState<Record<string, DocumentIndexState>>({});
  const fetchSeqRef = useRef(0);

  const activeFolderId = folderPath.at(-1)?.id ?? null;

  // Debounce search query
  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed === debouncedQuery) return;
    const timer = window.setTimeout(() => setDebouncedQuery(trimmed), 200);
    return () => window.clearTimeout(timer);
  }, [query, debouncedQuery]);

  // Preload lightweight total document count for the library button badge
  useEffect(() => {
    let active = true;
    const client = browserSupabase();
    void client
      .from('library_documents')
      .select('id', { count: 'exact', head: true })
      .then((res) => {
        if (!active || res.error) return;
        if (typeof res.count === 'number') setTotalLibraryCount(res.count);
      });
    return () => {
      active = false;
    };
  }, []);

  const loadLibraryPage = useCallback(
    async (offset: number, append: boolean) => {
      const seq = ++fetchSeqRef.current;
      const searching = debouncedQuery.length > 0;

      if (append) setLoadingMore(true);
      else setLoadingLibrary(true);
      setLibraryError('');

      try {
        const client = browserSupabase();

        // 1. Folders for current directory when not actively searching
        let nextFolders: DocumentFolder[] = [];
        if (!append && !searching) {
          const fQuery = client
            .from('document_folders')
            .select('id,name')
            .order('name')
            .order('id')
            .limit(100);
          if (activeFolderId === null) fQuery.is('parent_id', null);
          else fQuery.eq('parent_id', activeFolderId);
          const { data: fData, error: fErr } = await fQuery;
          if (fErr) throw new Error(fErr.message);
          nextFolders = fData ?? [];
        }

        // 2. Paginated documents for current folder (or global search across all folders)
        const dQuery = client
          .from('library_documents')
          .select('id,title,file_name,size_bytes,created_at,category,subject_name')
          .order('created_at', { ascending: false })
          .order('id')
          .range(offset, offset + PAGE_SIZE);

        if (!searching) {
          if (activeFolderId === null) dQuery.is('folder_id', null);
          else dQuery.eq('folder_id', activeFolderId);
        } else {
          const pat = literalSearch(debouncedQuery);
          dQuery.or(
            ['title', 'file_name', 'subject_name']
              .map((field) => `${field}.imatch.${pat}`)
              .join(','),
          );
        }

        const { data: dData, error: dErr } = await dQuery;
        if (dErr) throw new Error(dErr.message);
        if (seq !== fetchSeqRef.current) return;

        const rawRows = (dData ?? []).map(mapRawDocRow).filter((r): r is LibraryDocRow => r !== null);
        const pageHasMore = rawRows.length > PAGE_SIZE;
        const pageRows = pageHasMore ? rawRows.slice(0, PAGE_SIZE) : rawRows;

        if (!append) {
          setFolders(nextFolders);
          setDocs(pageRows);
        } else {
          setDocs((prev) => {
            const seen = new Set(prev.map((d) => d.id));
            return [...prev, ...pageRows.filter((d) => !seen.has(d.id))];
          });
        }
        setHasMore(pageHasMore);

        if (pageRows.length > 0) {
          void readDocumentsIndexStatus(
            client,
            pageRows.map((d) => d.id),
          )
            .then((map) => {
              if (seq === fetchSeqRef.current) {
                setIndexStatuses((prev) => ({ ...prev, ...map }));
              }
            })
            .catch(() => {});
        }
      } catch (cause) {
        if (seq === fetchSeqRef.current) {
          setLibraryError(cause instanceof Error ? cause.message : 'Could not load documents.');
        }
      } finally {
        if (seq === fetchSeqRef.current) {
          setLoadingLibrary(false);
          setLoadingMore(false);
        }
      }
    },
    [activeFolderId, debouncedQuery],
  );

  useEffect(() => {
    if (screen !== 'library') return;
    let active = true;
    queueMicrotask(() => {
      if (active) void loadLibraryPage(0, false);
    });
    return () => {
      active = false;
    };
  }, [screen, loadLibraryPage]);

  // Multi-file queue handlers with concurrency-1 SHA-256 duplicate detection (PR #4)
  function appendFiles(fileList: FileList | File[]) {
    if (uploading || revalidatingAttach) return;
    const incoming = Array.from(fileList);
    if (incoming.length === 0) return;
    setUploadError('');

    const seen = new Set(
      queue.map((item) => `${item.fileName.toLowerCase()}::${item.file.size}`),
    );
    const addedItems: QueuedUploadItem[] = [];
    for (const file of incoming) {
      const sig = `${file.name.toLowerCase()}::${file.size}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      addedItems.push({
        key: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        file,
        title: formatTitleFromFile(file.name),
        fileName: file.name,
        sizeLabel: fileSizeLabel(file.size),
        checkingDuplicate: true,
      });
    }

    if (addedItems.length === 0) return;

    for (const item of addedItems) {
      activeQueueKeysRef.current.add(item.key);
    }
    setQueue((prev) => [...prev, ...addedItems]);

    for (const item of addedItems) {
      void hashRunnerRef.current.enqueue({
        isCancelled: () => !activeQueueKeysRef.current.has(item.key),
        run: async () => {
          let sha256: string | null = null;
          let match: OwnerDocumentDuplicateMatch | null = null;
          try {
            sha256 = await computeBlobSha256Hex(item.file);
            if (!activeQueueKeysRef.current.has(item.key)) return;
            match = sha256
              ? await findOwnerDocumentBySha256(browserSupabase(), sha256).catch(() => null)
              : null;
          } catch {
            match = null;
          } finally {
            if (!activeQueueKeysRef.current.has(item.key)) return;
            setQueue((prev) =>
              prev.map((q) =>
                q.key === item.key
                  ? {
                      ...q,
                      contentSha256: sha256,
                      checkingDuplicate: false,
                      duplicateMatch: match,
                      skipUpload: Boolean(match && match.hashVerified && match.indexStatus === 'ready'),
                    }
                  : q,
              ),
            );
          }
        },
      });
    }
  }

  function handleFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    if (event.target.files) appendFiles(event.target.files);
    event.target.value = '';
  }

  function handleDrop(event: React.DragEvent<HTMLElement>) {
    event.preventDefault();
    setDragging(false);
    if (event.dataTransfer.files) appendFiles(event.dataTransfer.files);
  }

  function removeQueued(key: string) {
    if (uploading || revalidatingAttach) return;
    activeQueueKeysRef.current.delete(key);
    setQueue((prev) => prev.filter((item) => item.key !== key));
  }

  function toggleDuplicateCopy(key: string) {
    if (uploading || revalidatingAttach) return;
    setQueue((prev) =>
      prev.map((item) =>
        item.key === key ? { ...item, skipUpload: !item.skipUpload } : item,
      ),
    );
  }

  async function handleAttachExistingDuplicate(item: QueuedUploadItem) {
    if (!item.duplicateMatch || revalidatingAttach || uploading) return;
    setRevalidatingAttach(true);
    setUploadError('');
    try {
      const client = browserSupabase();
      const check = await verifyOwnerDocumentStillAttachable(
        client,
        item.duplicateMatch,
        item.contentSha256,
      );
      if (!activeQueueKeysRef.current.has(item.key)) return;
      if (!check.attachable) {
        setQueue((prev) =>
          prev.map((q) =>
            q.key === item.key
              ? { ...q, duplicateMatch: check.refreshed, skipUpload: false }
              : q,
          ),
        );
        setUploadError(
          check.refreshed
            ? 'That existing document changed. Review its updated status or upload this file.'
            : 'That existing document is no longer available. You can upload this file now.',
        );
        return;
      }
      const verified = check.refreshed;
      if (verified.indexStatus === 'failed' && verified.canRetry) {
        const retried = await retryDocumentIndex(client, verified.documentId);
        if (!activeQueueKeysRef.current.has(item.key)) return;
        if (
          !retried.ok &&
          retried.error !== 'already_ready' &&
          retried.error !== 'already_queued'
        ) {
          const retryErr =
            retried.error === 'retry_limit_reached'
              ? 'Indexing retry limit reached for that document. You can upload a fresh copy instead.'
              : 'Could not restart indexing for that document. You can upload a fresh copy instead.';
          setUploadError(retryErr);
          return;
        }
        if (retried.ok) {
          notify('Re-queued indexing for existing document', {
            kind: 'modify',
            subtitle: verified.title,
          });
        }
      }
      activeQueueKeysRef.current.delete(item.key);
      onPick({ id: verified.documentId, name: verified.title, kind: 'document' });
      close();
    } catch (cause) {
      if (activeQueueKeysRef.current.has(item.key)) {
        setUploadError(
          cause instanceof Error
            ? cause.message
            : 'Could not verify that existing document. Try again or upload a fresh copy.',
        );
      }
    } finally {
      setRevalidatingAttach(false);
    }
  }

  function pickExisting(doc: LibraryDocRow) {
    onPick({ id: doc.id, name: doc.title, kind: 'document' });
    close();
  }

  async function commitQueue() {
    if (uploading || revalidatingAttach || queue.length === 0) return;

    const toUpload = queue.filter((item) => !item.skipUpload);
    const reused = queue.filter((item) => item.skipUpload && item.duplicateMatch);

    if (toUpload.length === 0 && reused.length > 0) {
      await handleAttachExistingDuplicate(reused[0]);
      return;
    }

    setUploading(true);
    setUploadError('');
    setUploadProgress({ done: 0, total: toUpload.length });

    const client = browserSupabase();
    let attachedSource: Source | null = null;
    let uploadedCount = 0;

    try {
      for (const item of toUpload) {
        let reservation: DocumentReservation | undefined;
        try {
          const uploadInput: DocumentUploadData = {
            file: item.file,
            title: item.title,
            subjectId: null,
            category: guessCategory(item.fileName),
            contentSha256: item.contentSha256 ?? null,
          };
          await uploadDocument(client, null, uploadInput, undefined, (reserved) => {
            reservation = reserved;
          });
          uploadedCount += 1;
          setUploadProgress({ done: uploadedCount, total: toUpload.length });
          if (!attachedSource && reservation) {
            attachedSource = { id: reservation.id, name: item.title, kind: 'document' };
          }
          activeQueueKeysRef.current.delete(item.key);
          setQueue((prev) => prev.filter((q) => q.key !== item.key));
        } catch (cause) {
          if (reservation) {
            await discardPendingDocument(client, reservation.id).catch(() => {});
          }
          throw cause;
        }
      }

      invalidateCache(['documents:']);
      if (attachedSource) {
        onPick(attachedSource);
      } else if (reused[0]?.duplicateMatch) {
        onPick({ id: reused[0].duplicateMatch.documentId, name: reused[0].duplicateMatch.title, kind: 'document' });
      }
      notify(
        uploadedCount > 1 ? `${uploadedCount} documents uploaded` : 'Document attached',
        {
          kind: 'create',
          subtitle: attachedSource?.name,
        },
      );
      close();
    } catch (cause) {
      if (uploadedCount > 0) invalidateCache(['documents:']);
      setUploadError(
        cause instanceof Error ? cause.message : 'One or more files could not be uploaded.',
      );
    } finally {
      setUploading(false);
      setUploadProgress(null);
    }
  }

  const filesToUploadCount = queue.filter((q) => !q.skipUpload).length;
  const reusedCount = queue.filter((q) => q.skipUpload && q.duplicateMatch).length;

  const primaryCtaLabel = uploading && uploadProgress
    ? `Uploading ${uploadProgress.done + 1} of ${uploadProgress.total}…`
    : filesToUploadCount === 0 && reusedCount > 0
      ? 'Attach existing'
      : filesToUploadCount === 1
        ? 'Upload & attach'
        : `Upload ${filesToUploadCount} files`;

  const isBusy = uploading || revalidatingAttach;

  return (
    <ModalShell
      label={screen === 'upload' ? 'Upload documents' : 'Your documents'}
      titleId="attach-modal-heading"
      onClose={() => {
        if (!isBusy) close();
      }}
      closeDisabled={isBusy}
      closeOnBackdrop={!isBusy}
      maxWidthClass={screen === 'library' ? 'max-w-[700px]' : 'max-w-[580px]'}
      header={
        <div className="flex items-center justify-between gap-4">
          <div className="flex min-w-0 items-center gap-3.5">
            {screen === 'library' && (
              <button
                type="button"
                onClick={() => {
                  setScreen('upload');
                  setQuery('');
                  setDebouncedQuery('');
                }}
                aria-label="Back to upload"
                className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-white/[0.16] bg-[#050507] text-zinc-100 hover:bg-white/[0.10] hover:text-white cursor-pointer ${FOCUS_RING}`}
              >
                <ArrowLeft className="h-[18px] w-[18px]" aria-hidden="true" />
              </button>
            )}
            <div className="flex items-center gap-3 min-w-0">
              <h2
                id="attach-modal-heading"
                className="text-[24px] font-extrabold leading-none tracking-[-0.025em] text-white"
              >
                {screen === 'upload' ? 'Upload' : 'Your documents'}
              </h2>
              {screen === 'library' && totalLibraryCount !== null && (
                <span
                  style={NUMERAL_STYLE}
                  className="rounded-full border border-white/[0.16] bg-white/[0.07] px-3 py-0.5 text-[14.5px] font-bold tabular-nums text-zinc-100"
                >
                  {totalLibraryCount}
                </span>
              )}
            </div>
          </div>

          <button
            type="button"
            disabled={isBusy}
            onClick={() => {
              if (!isBusy) close();
            }}
            aria-label="Close"
            className={CLOSE_ICON_BUTTON}
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>
      }
      bodyClassName="flex-1 overflow-y-auto overscroll-contain p-6 scrollbar-hide"
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept=".pdf,.doc,.docx,.txt,.tex,.png,.jpg,.jpeg"
        onChange={handleFileChange}
        className="hidden"
      />

      {screen === 'upload' ? (
        <div
          onDragOver={(e) => {
            e.preventDefault();
            if (!dragging) setDragging(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false);
          }}
          onDrop={handleDrop}
          className="flex flex-col gap-5"
        >
          {uploadError && (
            <p
              role="alert"
              className="rounded-xl border border-red-500/35 bg-red-500/10 px-4 py-3.5 text-[15px] font-medium text-red-200"
            >
              {uploadError}
            </p>
          )}

          {queue.length === 0 ? (
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className={`group flex min-h-[220px] w-full flex-col items-center justify-center rounded-2xl border border-dashed bg-[#000000] px-6 py-10 text-center transition-colors cursor-pointer ${FOCUS_RING} ${
                dragging
                  ? 'border-white/60 bg-white/[0.05]'
                  : 'border-white/[0.22] hover:border-white/45'
              }`}
            >
              <Upload className="mb-4 h-8 w-8 text-zinc-100 group-hover:text-white" aria-hidden="true" />
              <span className="text-[19.5px] font-extrabold tracking-[-0.015em] text-white">
                Drop files or browse
              </span>
              <span className="mt-2 text-[15.5px] font-medium text-zinc-300">
                Single or multiple files · PDF, DOCX, TXT, PNG, JPG
              </span>
            </button>
          ) : (
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-3">
                <span className="text-[15.5px] font-bold text-zinc-200">
                  Selected files ({queue.length})
                </span>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => fileInputRef.current?.click()}
                  className={`inline-flex h-9 items-center gap-1.5 rounded-xl border border-white/[0.16] bg-[#000000] px-3.5 text-[14.5px] font-semibold text-zinc-100 hover:border-white/35 hover:text-white cursor-pointer disabled:opacity-40 ${FOCUS_RING}`}
                >
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  <span>Add more</span>
                </button>
              </div>

              <div className="max-h-[270px] overflow-y-auto rounded-2xl border border-white/[0.14] bg-[#000000] divide-y divide-white/[0.08] scrollbar-hide">
                {queue.map((item) => {
                  const match = !item.checkingDuplicate ? item.duplicateMatch : null;
                  const badge = match
                    ? describeDuplicateIndexStatus(match.indexStatus, match.hashVerified)
                    : null;
                  const isFailedRetryable = Boolean(
                    match && match.indexStatus === 'failed' && match.canRetry,
                  );
                  return (
                    <div
                      key={item.key}
                      className="flex items-start justify-between gap-3 px-5 py-4"
                    >
                      <div className="flex min-w-0 items-start gap-3.5">
                        <FileText className="mt-0.5 h-5 w-5 shrink-0 text-zinc-300" aria-hidden="true" />
                        <div className="min-w-0">
                          <p className="truncate text-[16.5px] font-bold text-white leading-snug">
                            {item.fileName}
                          </p>
                          <div className="mt-1 flex flex-wrap items-center gap-2 text-[14.5px]">
                            <span style={NUMERAL_STYLE} className="font-medium tabular-nums text-zinc-300">
                              {item.sizeLabel}
                            </span>
                            {item.checkingDuplicate && (
                              <>
                                <span className="text-zinc-500" aria-hidden="true">·</span>
                                <span className="text-zinc-400">Checking library…</span>
                              </>
                            )}
                            {match && badge && (
                              <>
                                <span className="text-zinc-500" aria-hidden="true">·</span>
                                <span
                                  className={
                                    badge.tone === 'ready'
                                      ? 'font-semibold text-emerald-400'
                                      : badge.tone === 'failed'
                                        ? 'font-semibold text-red-400'
                                        : 'font-semibold text-amber-300'
                                  }
                                >
                                  {badge.label}: {match.title}
                                </span>
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => void handleAttachExistingDuplicate(item)}
                                  className="font-semibold text-white underline underline-offset-4 hover:text-zinc-200 cursor-pointer"
                                >
                                  {isFailedRetryable ? 'Retry & attach' : 'Attach existing'}
                                </button>
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => toggleDuplicateCopy(item.key)}
                                  className="font-semibold text-zinc-300 underline underline-offset-4 hover:text-white cursor-pointer"
                                >
                                  {item.skipUpload ? 'Upload copy' : 'Skip upload'}
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      </div>

                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => removeQueued(item.key)}
                        aria-label={`Remove ${item.fileName}`}
                        className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-zinc-300 hover:bg-white/[0.08] hover:text-white cursor-pointer disabled:opacity-40 ${FOCUS_RING}`}
                      >
                        <X className="h-[18px] w-[18px]" aria-hidden="true" />
                      </button>
                    </div>
                  );
                })}
              </div>

              <button
                type="button"
                disabled={isBusy}
                onClick={() => void commitQueue()}
                className={`${PRIMARY_PILL} h-12 w-full text-[16px]`}
              >
                {uploading && <Loader2 className="h-[18px] w-[18px] animate-spin" aria-hidden="true" />}
                <span>{primaryCtaLabel}</span>
              </button>
            </div>
          )}

          <button
            type="button"
            disabled={isBusy}
            onClick={() => setScreen('library')}
            className={`flex h-14 w-full items-center justify-between rounded-2xl border border-white/[0.12] bg-[#000000] px-5 text-left text-[16.5px] font-bold text-white transition-colors hover:border-white/30 hover:bg-white/[0.05] cursor-pointer disabled:opacity-40 ${FOCUS_RING}`}
          >
            <span className="flex items-center gap-3">
              <FolderOpen className="h-5 w-5 text-zinc-300" aria-hidden="true" />
              <span>From your documents</span>
              {totalLibraryCount !== null && totalLibraryCount > 0 && (
                <span style={NUMERAL_STYLE} className="text-[15px] font-semibold tabular-nums text-zinc-300">
                  ({totalLibraryCount})
                </span>
              )}
            </span>
            <ChevronRight className="h-5 w-5 text-zinc-300" aria-hidden="true" />
          </button>
        </div>
      ) : (
        <div className="flex flex-col gap-5">
          {/* Large full-width search bar */}
          <div className="flex h-[52px] w-full items-center rounded-xl border border-white/[0.18] bg-[#000000] px-4 transition-colors focus-within:border-white/50">
            <Search className="mr-3 h-5 w-5 shrink-0 text-zinc-200" aria-hidden="true" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search by title, filename, or subject…"
              aria-label="Search documents"
              className="w-full bg-transparent text-[16.5px] font-medium text-white placeholder:text-zinc-400 focus:outline-none caret-white"
            />
            {query && (
              <button
                type="button"
                onClick={() => {
                  setQuery('');
                  setDebouncedQuery('');
                }}
                aria-label="Clear search"
                className="text-zinc-200 hover:text-white cursor-pointer"
              >
                <X className="h-5 w-5" aria-hidden="true" />
              </button>
            )}
          </div>

          {/* Crisp Folder Breadcrumb Bar */}
          {!debouncedQuery && (
            <nav aria-label="Folder path" className="flex flex-wrap items-center gap-1.5 text-[15.5px] font-bold">
              <button
                type="button"
                onClick={() => setFolderPath([])}
                className={`rounded-lg px-2.5 py-1 transition-colors cursor-pointer ${FOCUS_RING} ${
                  folderPath.length === 0
                    ? 'text-white'
                    : 'text-zinc-300 hover:bg-white/[0.07] hover:text-white'
                }`}
              >
                Documents
              </button>
              {folderPath.map((folder, idx) => {
                const isLast = idx === folderPath.length - 1;
                return (
                  <span key={folder.id} className="inline-flex items-center gap-1.5">
                    <ChevronRight className="h-4 w-4 text-zinc-500" aria-hidden="true" />
                    <button
                      type="button"
                      onClick={() => setFolderPath(folderPath.slice(0, idx + 1))}
                      className={`max-w-[220px] truncate rounded-lg px-2.5 py-1 transition-colors cursor-pointer ${FOCUS_RING} ${
                        isLast
                          ? 'text-white'
                          : 'text-zinc-300 hover:bg-white/[0.07] hover:text-white'
                      }`}
                    >
                      {folder.name}
                    </button>
                  </span>
                );
              })}
            </nav>
          )}

          {/* Folder & Document List */}
          {loadingLibrary ? (
            <div role="status" className="rounded-2xl border border-white/[0.12] bg-[#000000] px-5 py-14 text-center text-[16.5px] font-medium text-zinc-200">
              Loading documents…
            </div>
          ) : libraryError ? (
            <div role="alert" className="rounded-2xl border border-red-500/30 bg-[#000000] px-5 py-12 text-center text-[16px] text-red-200">
              Could not load documents.{' '}
              <button
                type="button"
                onClick={() => void loadLibraryPage(0, false)}
                className="underline font-bold text-white cursor-pointer"
              >
                Retry
              </button>
            </div>
          ) : (
            <div className="space-y-4">
              {!debouncedQuery && folders.length > 0 && (
                <div className="overflow-hidden rounded-2xl border border-white/[0.14] bg-[#000000] divide-y divide-white/[0.08]">
                  {folders.map((folder) => (
                    <button
                      key={folder.id}
                      type="button"
                      onClick={() => setFolderPath((prev) => [...prev, folder])}
                      className={`flex w-full items-center justify-between gap-4 px-5 py-4 text-left transition-colors hover:bg-white/[0.05] cursor-pointer ${FOCUS_RING}`}
                    >
                      <span className="flex min-w-0 items-center gap-3.5">
                        <Folder className="h-5 w-5 shrink-0 text-zinc-200" aria-hidden="true" />
                        <span className="truncate text-[17px] font-bold text-white">
                          {folder.name}
                        </span>
                      </span>
                      <ChevronRight className="h-5 w-5 shrink-0 text-zinc-400" aria-hidden="true" />
                    </button>
                  ))}
                </div>
              )}

              {docs.length === 0 ? (
                folders.length === 0 && (
                  <div className="rounded-2xl border border-white/[0.12] bg-[#000000] px-5 py-14 text-center text-[16.5px] font-medium text-zinc-300">
                    {debouncedQuery
                      ? `No documents matching "${debouncedQuery}".`
                      : folderPath.length > 0
                        ? 'This folder has no files.'
                        : 'No documents uploaded yet.'}
                  </div>
                )
              ) : (
                <div className="max-h-[420px] overflow-y-auto rounded-2xl border border-white/[0.14] bg-[#000000] divide-y divide-white/[0.08] scrollbar-hide">
                  {docs.map((doc) => {
                    const status = statusMeta(indexStatuses[doc.id]);
                    const isSelected = selectedId === doc.id;
                    return (
                      <button
                        key={doc.id}
                        type="button"
                        onClick={() => pickExisting(doc)}
                        className={`flex w-full items-center justify-between gap-4 px-5 py-4 text-left transition-colors cursor-pointer ${FOCUS_RING} ${
                          isSelected ? 'bg-white/[0.09]' : 'hover:bg-white/[0.05]'
                        }`}
                      >
                        <div className="flex min-w-0 items-start gap-3.5">
                          <FileText className="mt-0.5 h-5 w-5 shrink-0 text-zinc-300" aria-hidden="true" />
                          <div className="min-w-0">
                            <span className="block truncate text-[17px] font-bold leading-snug text-white">
                              {doc.title}
                            </span>
                            <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[14.5px] font-medium text-zinc-300">
                              <span className="font-semibold text-zinc-100">{doc.subjectName}</span>
                              <span className="text-zinc-500" aria-hidden="true">·</span>
                              <span>{categoryLabel(doc.category)}</span>
                              <span className="text-zinc-500" aria-hidden="true">·</span>
                              <span style={NUMERAL_STYLE} className="tabular-nums">{doc.sizeLabel}</span>
                              {doc.dateLabel && (
                                <>
                                  <span className="text-zinc-500 hidden sm:inline" aria-hidden="true">·</span>
                                  <span style={NUMERAL_STYLE} className="hidden sm:inline tabular-nums">
                                    {doc.dateLabel}
                                  </span>
                                </>
                              )}
                            </div>
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-2.5">
                          {status && (
                            <span className={`text-[14px] font-bold ${status.cls}`}>
                              {status.label}
                            </span>
                          )}
                          {isSelected && (
                            <Check className="h-5 w-5 text-white" aria-hidden="true" />
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}

              {hasMore && (
                <div className="flex justify-center pt-1">
                  <button
                    type="button"
                    disabled={loadingMore}
                    onClick={() => void loadLibraryPage(docs.length, true)}
                    className={`${SECONDARY_PILL} h-11 px-6 text-[15px]`}
                  >
                    {loadingMore ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                        <span>Loading…</span>
                      </>
                    ) : (
                      <span>Load more documents</span>
                    )}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </ModalShell>
  );
}
