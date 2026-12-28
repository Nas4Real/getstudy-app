'use client';

import React, { lazy, Suspense, useCallback, useMemo, useRef, useEffect, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { CreateFolderModal, DeleteFolderModal } from './FolderModals';
import { NotificationBell } from '../notifications/NotificationBell';
import { useChats } from '../ai/ChatProvider';
import type { DocumentItem } from '../modals/DocumentDetailsModal';
import { useResource } from '../workspace/useResource';
import { useWorkspace } from '../workspace/WorkspaceContext';
import { browserSupabase } from '@/lib/supabase/client';
import { type Client } from '@/lib/workspace/data';
import { printMediumDate } from '@/lib/workspace/dates';
import { discardPendingDocument, downloadDocument, fileSizeLabel, readDirectoryFiles, readDirectoryFolders, readDocumentFolderPaths,
  readDocumentsIndexStatus, readPendingUploads, removeDocument, retryDocumentIndex, uploadDocument,
  type DirectoryQuery, type DocumentFolder, type DocumentFolderPathOption, type DocumentIndexState, type FolderPathCursor } from '@/lib/workspace/documents';

import {
  Plus,
  Search,
  X,
  ArrowLeft,
  HardDrive,
  ChevronLeft,
  ChevronRight,
  FolderOpen,
  Folder,
  FileText,
  SearchX,
  FolderPlus,
  Trash2,
  SearchCheck,
  Clock,
  Loader2,
  AlertCircle,
  CircleDashed,
} from 'lucide-react';
const UploadDocumentModal = lazy(() =>
  import('../modals/UploadDocumentModal').then((m) => ({ default: m.UploadDocumentModal }))
);
const DocumentDetailsModal = lazy(() =>
  import('../modals/DocumentDetailsModal').then((m) => ({ default: m.DocumentDetailsModal }))
);
import { FOCUS_RING, NUMERAL_STYLE as LANDING_NUMERAL_STYLE, SANS_STYLE as LANDING_SANS_STYLE } from '../common/uiTokens';

const ROW_INDEX_BADGE: Record<
  Exclude<DocumentIndexState['status'], 'unsupported'>,
  {
    label: string;
    tooltip: string;
    badgeClass: string;
    icon: 'ready' | 'queued' | 'indexing' | 'failed' | 'not_indexed';
  }
> = {
  ready: {
    label: 'Indexed',
    tooltip: 'Indexed — searchable in AI Assistant',
    badgeClass: 'text-emerald-400 bg-emerald-500/[0.10] border border-emerald-500/20',
    icon: 'ready',
  },
  queued: {
    label: 'Queued',
    tooltip: 'Queued for indexing',
    badgeClass: 'text-amber-400 bg-amber-500/[0.10] border border-amber-500/20',
    icon: 'queued',
  },
  indexing: {
    label: 'Indexing',
    tooltip: 'Indexing document for search…',
    badgeClass: 'text-sky-400 bg-sky-500/[0.10] border border-sky-500/20',
    icon: 'indexing',
  },
  failed: {
    label: 'Index failed',
    tooltip: 'Indexing failed — open details to retry',
    badgeClass: 'text-red-400 bg-red-500/[0.10] border border-red-500/25',
    icon: 'failed',
  },
  not_indexed: {
    label: 'Not indexed',
    tooltip: 'Not indexed yet',
    badgeClass: 'text-zinc-400 bg-white/[0.05] border border-white/[0.10]',
    icon: 'not_indexed',
  },
};

function renderRowIndexIcon(kind: 'ready' | 'queued' | 'indexing' | 'failed' | 'not_indexed') {
  switch (kind) {
    case 'ready':
      return <SearchCheck className="w-3.5 h-3.5" strokeWidth={2.2} aria-hidden="true" />;
    case 'queued':
      return <Clock className="w-3.5 h-3.5" strokeWidth={2} aria-hidden="true" />;
    case 'indexing':
      return <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={2.2} aria-hidden="true" />;
    case 'failed':
      return <AlertCircle className="w-3.5 h-3.5" strokeWidth={2} aria-hidden="true" />;
    default:
      return <CircleDashed className="w-3.5 h-3.5" strokeWidth={2} aria-hidden="true" />;
  }
}

function useDirectoryPage<T>(
  namespace: string,
  ownerId: string,
  read: (client: Client, query: DirectoryQuery) => Promise<{ rows: T[]; hasNext: boolean }>,
  folderId: string | null,
  search = '',
  initialRoot?: { rows: T[]; hasNext: boolean },
) {
  const scope = JSON.stringify([folderId, search]);
  const [position, setPosition] = useState({ scope, page: 0 });
  const page = position.scope === scope ? position.page : 0;
  if (position.scope !== scope) setPosition({ scope, page: 0 });
  const load = useCallback(async () => ({
    ...await read(browserSupabase(), { folderId, search, page }), scope, page,
  }), [read, folderId, search, page, scope]);
  const isDefaultRoot = folderId === null && search === '' && page === 0;
  const initialData = useMemo(
    () => (isDefaultRoot && initialRoot ? { ...initialRoot, scope, page: 0 } : undefined),
    [isDefaultRoot, initialRoot, scope],
  );
  const resource = useResource(load, 0, {
    ownerId,
    key: `documents:${namespace}:${scope}:${page}`,
    staleTimeMs: 30_000,
    initialData,
  });
  const data = resource.value?.scope === scope && resource.value.page === page ? resource.value : undefined;
  const emptyPage = page > 0 && data?.rows.length === 0 && !resource.pending;
  useEffect(() => {
    if (!emptyPage) return;
    let active = true;
    queueMicrotask(() => {
      if (active) setPosition({ scope, page: page - 1 });
    });
    return () => {
      active = false;
    };
  }, [emptyPage, scope, page]);
  return {
    rows: data?.rows ?? [],
    hasNext: data?.hasNext ?? false,
    page,
    pending: !resource.error && (!data || resource.pending),
    error: resource.error,
    refresh: resource.refresh,
    goTo: (nextPage: number) => setPosition({ scope, page: nextPage }),
  };
}

function DirectoryPagination({ label, page, hasNext, pending, goTo }: {
  label: string; page: number; hasNext: boolean; pending: boolean; goTo: (page: number) => void;
}) {
  if (page === 0 && !hasNext) return null;
  const buttonClass = 'px-3 py-1.5 rounded-lg border border-borderPanel bg-cardBg text-sm text-zinc-200 disabled:opacity-50';
  return (
    <nav aria-label={label} className="mt-3 flex items-center justify-end gap-3">
      <button type="button" className={buttonClass} disabled={page === 0 || pending} onClick={() => goTo(page - 1)}>Previous</button>
      <span className="text-xs text-zinc-400">Page {page + 1}</span>
      <button type="button" className={buttonClass} disabled={!hasNext || pending} onClick={() => goTo(page + 1)}>Next</button>
    </nav>
  );
}

export interface InitialDocumentsData {
  readonly folders?: Awaited<ReturnType<typeof readDirectoryFolders>>;
  readonly files?: Awaited<ReturnType<typeof readDirectoryFiles>>;
  readonly pending?: Awaited<ReturnType<typeof readPendingUploads>>;
}

export function DocumentsView({ initialData }: { readonly initialData?: InitialDocumentsData } = {}) {
  const router = useRouter();
  const { setConversations, setActiveConvId } = useChats();
  const { user, subjects, invalidateCache, notify: onShowToast } = useWorkspace();
  const [path, setPath] = useState<DocumentFolder[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [settledSearch, setSettledSearch] = useState('');
  const [isUploadModalOpen, setIsUploadModalOpen] = useState(false);
  const [selectedDoc, setSelectedDoc] = useState<DocumentItem | null>(null);
  const [folderAction, setFolderAction] = useState<'create' | 'delete'>();
  const [newFolderName, setNewFolderName] = useState('');
  const [selectedTargetFolder, setSelectedTargetFolder] = useState<DocumentFolderPathOption>({
    id: null,
    name: 'Documents',
    parentId: null,
    path: 'Documents',
  });
  const [folderPathOptions, setFolderPathOptions] = useState<DocumentFolderPathOption[]>([
    { id: null, name: 'Documents', parentId: null, path: 'Documents' },
  ]);
  const [folderPathCursor, setFolderPathCursor] = useState<FolderPathCursor | null>(null);
  const [folderPathSearch, setFolderPathSearch] = useState('');
  const [settledFolderPathSearch, setSettledFolderPathSearch] = useState('');
  const [folderPathError, setFolderPathError] = useState('');
  const [loadingFolderPaths, setLoadingFolderPaths] = useState(false);
  const [loadingMoreFolderPaths, setLoadingMoreFolderPaths] = useState(false);
  const [pathMenuOpen, setPathMenuOpen] = useState(false);
  const [folderBusy, setFolderBusy] = useState(false);
  const [folderError, setFolderError] = useState('');
  const [discarding, setDiscarding] = useState<string>();
  const [discardError, setDiscardError] = useState('');
  const pathPickerRef = useRef<HTMLDivElement>(null);
  const pathTriggerRef = useRef<HTMLButtonElement>(null);
  const folderPathSeqRef = useRef(0);
  const activeFolder = path.at(-1);
  const folderId = activeFolder?.id ?? null;
  const currentPath = path.map((folder) => folder.name);
  const currentFullPath = ['Documents', ...currentPath].join(' / ');
  const currentFolderOption: DocumentFolderPathOption = folderId
    ? {
        id: folderId,
        name: activeFolder?.name ?? 'Current folder',
        parentId: path.at(-2)?.id ?? null,
        path: currentFullPath,
      }
    : { id: null, name: 'Documents', parentId: null, path: 'Documents' };
  const term = searchQuery.trim();
  const searching = term !== settledSearch;
  useEffect(() => {
    if (!searching) return;
    const timer = window.setTimeout(() => setSettledSearch(term), 250);
    return () => window.clearTimeout(timer);
  }, [searching, term]);

  useEffect(() => {
    if (!pathMenuOpen) return;
    const handleOutside = (e: MouseEvent) => {
      if (pathPickerRef.current && !pathPickerRef.current.contains(e.target as Node)) {
        setPathMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [pathMenuOpen]);

  const folderPage = useDirectoryPage('folders', user.id, readDirectoryFolders, folderId, settledSearch, initialData?.folders);
  const filePage = useDirectoryPage('files', user.id, readDirectoryFiles, folderId, settledSearch, initialData?.files);
  const pendingPage = useDirectoryPage('pending', user.id, readPendingUploads, folderId, '', initialData?.pending);

  function navigate(next: DocumentFolder[]) {
    setSearchQuery('');
    setSettledSearch('');
    setDiscardError('');
    setPath(next);
  }

  async function discardUpload(id: string) {
    if (discarding) return;
    setDiscarding(id);
    setDiscardError('');
    try {
      const discarded = await discardPendingDocument(browserSupabase(), id);
      onShowToast(discarded ? 'Unfinished upload discarded.' : 'The upload finished and is in your library.');
    } catch {
      setDiscardError('Could not discard the upload. If it finished, it will appear in the file list.');
    } finally {
      refreshAllDocuments();
      setDiscarding(undefined);
    }
  }

  useEffect(() => {
    if (folderPathSearch === settledFolderPathSearch) return;
    const timer = window.setTimeout(() => setSettledFolderPathSearch(folderPathSearch), 180);
    return () => window.clearTimeout(timer);
  }, [folderPathSearch, settledFolderPathSearch]);

  useEffect(() => {
    let active = true;
    if (folderAction !== 'create') {
      folderPathSeqRef.current += 1;
      queueMicrotask(() => {
        if (!active) return;
        setLoadingFolderPaths(false);
        setLoadingMoreFolderPaths(false);
      });
      return () => {
        active = false;
      };
    }
    const seq = ++folderPathSeqRef.current;
    const rootOption: DocumentFolderPathOption = { id: null, name: 'Documents', parentId: null, path: 'Documents' };
    const currentOption: DocumentFolderPathOption | null = folderId
      ? {
          id: folderId,
          name: activeFolder?.name ?? 'Current folder',
          parentId: path.at(-2)?.id ?? null,
          path: currentFullPath,
        }
      : null;

    queueMicrotask(() => {
      if (!active || folderPathSeqRef.current !== seq) return;
      setLoadingFolderPaths(true);
      setLoadingMoreFolderPaths(false);
      setFolderPathCursor(null);
      setFolderPathError('');

      void readDocumentFolderPaths(browserSupabase(), {
        search: settledFolderPathSearch,
        pageSize: 50,
      })
        .then((page) => {
          if (!active || folderPathSeqRef.current !== seq) return;
          const termLower = settledFolderPathSearch.trim().toLowerCase();
          const includeRoot = !termLower || 'documents'.includes(termLower);
          const list: DocumentFolderPathOption[] = [];
          if (includeRoot) list.push(rootOption);
          if (currentOption && !termLower && !page.items.some((item) => item.id === currentOption.id)) {
            list.push(currentOption);
          }
          list.push(...page.items);
          setFolderPathOptions(list);
          setFolderPathCursor(page.nextCursor);
        })
        .catch((cause: unknown) => {
          if (!active || folderPathSeqRef.current !== seq) return;
          setFolderPathOptions([]);
          setFolderPathCursor(null);
          setFolderPathError(cause instanceof Error ? cause.message : 'Could not load destination folders.');
        })
        .finally(() => {
          if (active && folderPathSeqRef.current === seq) setLoadingFolderPaths(false);
        });
    });

    return () => {
      active = false;
    };
  }, [folderAction, settledFolderPathSearch, folderId, activeFolder?.name, currentFullPath, path]);

  async function loadMoreFolderPaths() {
    if (!folderPathCursor || loadingMoreFolderPaths || loadingFolderPaths) return;
    const seq = ++folderPathSeqRef.current;
    setLoadingMoreFolderPaths(true);
    setFolderPathError('');
    try {
      const page = await readDocumentFolderPaths(browserSupabase(), {
        search: settledFolderPathSearch,
        pageSize: 50,
        cursor: folderPathCursor,
      });
      if (folderPathSeqRef.current !== seq) return;
      setFolderPathOptions((prev) => {
        const seen = new Set(prev.map((item) => item.id));
        return [...prev, ...page.items.filter((item) => !seen.has(item.id))];
      });
      setFolderPathCursor(page.nextCursor);
    } catch (cause) {
      if (folderPathSeqRef.current === seq) {
        setFolderPathError(cause instanceof Error ? cause.message : 'Could not load more folders.');
      }
    } finally {
      if (folderPathSeqRef.current === seq) setLoadingMoreFolderPaths(false);
    }
  }

  function openFolderAction(action: 'create' | 'delete') {
    setFolderError('');
    setFolderPathError('');
    setPathMenuOpen(false);
    if (action === 'create') {
      setNewFolderName('');
      setFolderPathSearch('');
      setSettledFolderPathSearch('');
      setFolderPathCursor(null);
      setSelectedTargetFolder(currentFolderOption);
      setFolderPathOptions(
        folderId
          ? [{ id: null, name: 'Documents', parentId: null, path: 'Documents' }, currentFolderOption]
          : [{ id: null, name: 'Documents', parentId: null, path: 'Documents' }]
      );
    }
    setFolderAction(action);
  }

  function handleAskAiDocument(doc: DocumentItem) {
    const id = `conv-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setConversations((list) => [
      {
        id,
        title: doc.title,
        timestamp: 'Just now',
        messages: [],
        source: { id: doc.id, name: doc.title, kind: 'document' },
      },
      ...list,
    ]);
    setActiveConvId(id);
    router.push('/ai-assistant');
  }

  async function saveFolder(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (folderBusy) return;
    const name = newFolderName.trim();
    if (folderAction === 'create' && (!name || name === '.' || name === '..' || /[\/\\\u0000-\u001f\u007f]/u.test(name))) {
      setFolderError('Enter a valid folder name without slashes.');
      return;
    }
    setFolderBusy(true);
    setFolderError('');
    try {
      const client = browserSupabase();
      if (folderAction === 'create') {
        const targetParentId = selectedTargetFolder.id;
        const { data: created, error } = await client
          .from('document_folders')
          .insert({ name, parent_id: targetParentId })
          .select('id')
          .single();
        if (error?.code === '23505') throw new Error('A folder with that name already exists in this path.');
        if (error) throw new Error('Could not create this folder. Try again.');
        onShowToast('Folder created', {
          kind: 'create',
          subtitle: name,
          undo: created
            ? {
                restoredMessage: 'Folder removed',
                onUndo: async () => {
                  const { error: delError } = await browserSupabase()
                    .from('document_folders')
                    .delete()
                    .eq('id', created.id);
                  if (delError?.code === '23503') throw new Error('Folder is no longer empty.');
                  if (delError) throw new Error('Could not remove folder.');
                  invalidateCache(['documents:']);
                  folderPage.refresh();
                },
              }
            : undefined,
        });
      } else if (activeFolder) {
        const deletedFolder = activeFolder;
        const deletedParentId = path.at(-2)?.id ?? null;
        const { error } = await client.from('document_folders').delete().eq('id', deletedFolder.id);
        if (error?.code === '23503') throw new Error('Empty the folder before deleting it.');
        if (error) throw new Error('Could not delete this folder. Try again.');
        navigate(path.slice(0, -1));
        onShowToast('Folder deleted', {
          kind: 'delete',
          subtitle: deletedFolder.name,
          undo: {
            restoredMessage: 'Folder restored',
            onUndo: async () => {
              const { error: insError } = await browserSupabase()
                .from('document_folders')
                .insert({ name: deletedFolder.name, parent_id: deletedParentId });
              if (insError) throw new Error('Could not restore folder.');
              invalidateCache(['documents:']);
              folderPage.refresh();
            },
          },
        });
      }
      setFolderAction(undefined);
      setPathMenuOpen(false);
      invalidateCache(['documents:']);
      folderPage.refresh();
    } catch (cause) {
      setFolderError(cause instanceof Error ? cause.message : 'Could not save the folder.');
    } finally {
      setFolderBusy(false);
    }
  }

  const currentFolders = searching ? [] : folderPage.rows;
  const pendingUploads = pendingPage.rows;
  const currentFolderDocs = (searching ? [] : filePage.rows).flatMap((row): DocumentItem[] => {
    if (!row.id || !row.storage_path || !row.file_name || !row.title || !row.created_at || !row.category) return [];
    return [{
      id: row.id, storagePath: row.storage_path, fileName: row.file_name, title: row.title,
      subject: row.subject_name ?? 'No subject', subjectColor: row.subject_color ?? '#71717a',
      date: printMediumDate(row.created_at),
      size: row.size_bytes === null ? '—' : fileSizeLabel(row.size_bytes),
      type: row.file_name.includes('.') ? row.file_name.split('.').at(-1)!.toUpperCase() : 'File',
      category: row.category,
    }];
  });

  const visibleIdsKey = useMemo(() => {
    if (searching) return '';
    return filePage.rows
      .filter((row) => Boolean(row.id && row.storage_path && row.file_name && row.title && row.created_at && row.category))
      .map((row) => row.id)
      .join(',');
  }, [searching, filePage.rows]);
  const loadIndexStatuses = useCallback(async () => {
    const ids = visibleIdsKey ? visibleIdsKey.split(',') : [];
    const statuses = ids.length > 0 ? await readDocumentsIndexStatus(browserSupabase(), ids) : {};
    return { idsKey: visibleIdsKey, statuses };
  }, [visibleIdsKey]);
  const indexStatusResource = useResource(loadIndexStatuses, 0, {
    ownerId: user.id,
    key: `documents:index-status:${visibleIdsKey}`,
    staleTimeMs: 10_000,
  });
  const indexStatuses =
    indexStatusResource.value?.idsKey === visibleIdsKey ? indexStatusResource.value.statuses : {};
  const hasActiveIndexing = Object.values(indexStatuses).some(
    (entry) => entry.status === 'queued' || entry.status === 'indexing',
  );
  const refreshIndexStatuses = indexStatusResource.refresh;
  useEffect(() => {
    if (!hasActiveIndexing) return;
    let timer: number | undefined;
    let delayMs = 4_000;
    let cancelled = false;

    const schedule = () => {
      if (cancelled || document.visibilityState !== 'visible') return;
      timer = window.setTimeout(() => {
        if (cancelled) return;
        if (document.visibilityState === 'visible') {
          invalidateCache(['documents:index-status:']);
          refreshIndexStatuses();
          delayMs = Math.min(30_000, Math.round(delayMs * 1.75));
        }
        schedule();
      }, delayMs);
    };

    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        if (timer !== undefined) window.clearTimeout(timer);
        delayMs = 4_000;
        invalidateCache(['documents:index-status:']);
        refreshIndexStatuses();
        schedule();
      } else if (timer !== undefined) {
        window.clearTimeout(timer);
        timer = undefined;
      }
    };

    schedule();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [hasActiveIndexing, invalidateCache, refreshIndexStatuses]);

  function refreshAllDocuments() {
    invalidateCache(['documents:']);
    filePage.refresh();
    pendingPage.refresh();
    refreshIndexStatuses();
  }

  async function handleRetryDocumentIndex(docId: string) {
    const result = await retryDocumentIndex(browserSupabase(), docId);
    invalidateCache(['documents:index-status:']);
    refreshIndexStatuses();
    if (result.ok) {
      onShowToast('Indexing queued.');
      return;
    }
    if (result.error === 'already_ready') {
      onShowToast('Document is already indexed.');
      return;
    }
    if (result.error === 'already_queued') {
      onShowToast('Indexing is already in progress.');
      return;
    }
    if (result.error === 'retry_limit_reached') {
      throw new Error('Manual retry limit reached for this file version.');
    }
    throw new Error('Could not queue indexing retry. Try again.');
  }

  const foldersScrollRef = useRef<HTMLDivElement>(null);

  const scrollFoldersBy = (delta: number) => {
    foldersScrollRef.current?.scrollBy({ left: delta, behavior: 'smooth' });
  };

  const navigateUp = () => navigate(path.slice(0, -1));
  const navigateToBreadcrumb = (index: number) => navigate(path.slice(0, index + 1));

  return (
    <div
      id="page-documents"
      style={LANDING_SANS_STYLE}
      className="flex flex-col h-full w-full bg-black text-white relative overflow-hidden"
    >
      {/* Header — TasksView design system, larger scale */}
      <header className="px-4 sm:px-8 pt-6 sm:pt-8 pb-5 shrink-0 flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/[0.08] bg-black/95 sticky top-0 z-30">
        <div>
          <h1 className="text-[30px] sm:text-[34px] font-extrabold tracking-[-0.025em] text-white leading-none mb-2">
            Documents
          </h1>
          <p className="text-[15.5px] font-medium text-zinc-200 leading-snug">
            Course directories, tutorial sheets, and uploaded files.
          </p>
        </div>

        <div className="flex items-center gap-3 w-full sm:w-auto justify-end">
          <NotificationBell />
          <button
            type="button"
            onClick={() => openFolderAction('create')}
            className={`rounded-full border border-white/[0.16] bg-[#050507] hover:bg-white/[0.08] hover:border-white/30 px-5 py-3 text-[15px] font-bold text-white inline-flex items-center gap-2 transition-colors cursor-pointer shrink-0 ${FOCUS_RING}`}
          >
            <FolderPlus className="w-[18px] h-[18px]" aria-hidden="true" />
            <span>New Folder</span>
          </button>
          <button
            type="button"
            onClick={() => setIsUploadModalOpen(true)}
            className={`bg-white hover:bg-white/90 text-black px-6 py-3 rounded-full text-[15px] font-bold flex items-center gap-2 transition-colors active:scale-95 cursor-pointer shrink-0 ${FOCUS_RING}`}
          >
            <Plus className="w-[18px] h-[18px] stroke-[2.5]" aria-hidden="true" />
            <span>Upload</span>
          </button>
        </div>
      </header>

        {/* Main Body */}
        <div className="flex-1 overflow-y-auto px-4 sm:px-8 py-6 sm:py-8 pb-20 md:pb-10 flex flex-col gap-6 scrollbar-hide">
          {/* Full-Width Minimal Obsidian Search Bar */}
          <div className="shrink-0 w-full">
            <div className="flex items-center bg-[#050507] border border-white/[0.12] focus-within:border-white/35 rounded-2xl px-5 h-[56px] sm:h-[60px] transition-colors">
              <Search className="w-5 h-5 text-white/55 mr-3.5 shrink-0" aria-hidden="true" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);

                }}
                aria-label="Search documents"
                placeholder="Search this folder by file, subject or directory..."
                className="bg-transparent border-none outline-none text-[16px] text-white w-full placeholder:text-white/50 font-medium caret-white"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('');


                  }}
                  aria-label="Clear search"
                  className={`text-white/55 hover:text-white p-1.5 rounded-lg hover:bg-white/[0.08] transition-colors cursor-pointer shrink-0 ${FOCUS_RING}`}
                >
                  <X className="w-[18px] h-[18px]" aria-hidden="true" />
                </button>
              )}
            </div>
          </div>

          {/* Directory Breadcrumb Bar (pure obsidian tokens) */}
          <nav
            aria-label="Directory path"
            className="shrink-0 flex flex-wrap items-center justify-between gap-3 px-4 sm:px-5 py-3.5 rounded-2xl border border-white/[0.12] bg-[#050507]"
          >
            <div className="flex items-center gap-2 flex-wrap text-[15px]">
              {currentPath.length > 0 && (
                <button
                  type="button"
                  onClick={navigateUp}
                  className={`mr-1 px-3.5 py-2 rounded-xl bg-[#000000] hover:bg-white/[0.04] border border-white/[0.14] hover:border-white/25 text-white/85 hover:text-white text-[14px] font-bold flex items-center gap-2 transition-colors cursor-pointer ${FOCUS_RING}`}
                  title="Go up one folder level"
                >
                  <ArrowLeft className="w-4 h-4" aria-hidden="true" />
                  <span>Back</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => navigateToBreadcrumb(-1)}
                className={`flex items-center gap-2 px-3.5 py-2 rounded-xl transition-colors cursor-pointer border ${FOCUS_RING} ${
                  currentPath.length === 0
                    ? 'font-bold text-white bg-[#000000] border-white/[0.18]'
                    : 'font-semibold text-white/60 hover:text-white hover:bg-[#000000] border-transparent hover:border-white/[0.12]'
                }`}
              >
                <HardDrive
                  className={`w-[18px] h-[18px] shrink-0 ${
                    currentPath.length === 0 ? 'text-white/85' : 'text-white/55'
                  }`}
                  aria-hidden="true"
                />
                <span>Documents</span>
              </button>

              {currentPath.map((segment, idx) => {
                const isLast = idx === currentPath.length - 1;
                return (
                  <React.Fragment key={segment}>
                    <ChevronRight className="w-4 h-4 text-white/40 shrink-0" aria-hidden="true" />
                    <button
                      type="button"
                      onClick={() => navigateToBreadcrumb(idx)}
                      className={`flex items-center gap-2 px-3.5 py-2 rounded-xl transition-colors cursor-pointer border ${FOCUS_RING} ${
                        isLast
                          ? 'font-bold text-white bg-[#000000] border-white/[0.18]'
                          : 'font-semibold text-white/60 hover:text-white hover:bg-[#000000] border-transparent hover:border-white/[0.12]'
                      }`}
                    >
                      <FolderOpen
                        className={`w-[18px] h-[18px] shrink-0 ${
                          isLast ? 'text-white/85' : 'text-white/55'
                        }`}
                        aria-hidden="true"
                      />
                      <span>{segment}</span>
                    </button>
                  </React.Fragment>
                );
              })}
            </div>

            <div className="flex items-center gap-3 flex-wrap">
              <div
                style={LANDING_NUMERAL_STYLE}
                className="text-[14px] font-semibold text-white/55 tabular-nums"
              >
                {`${currentFolders.length} ${currentFolders.length === 1 ? 'folder' : 'folders'} · ${currentFolderDocs.length} ${currentFolderDocs.length === 1 ? 'file' : 'files'}`}
              </div>
              {activeFolder && (
                <button
                  type="button"
                  onClick={() => openFolderAction('delete')}
                  className={`inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-red-500/15 hover:bg-red-500/25 border border-red-500/35 hover:border-red-500/50 text-[14.5px] font-bold text-red-400 hover:text-red-300 transition-colors cursor-pointer shrink-0 ${FOCUS_RING}`}
                >
                  <Trash2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>Delete Folder</span>
                </button>
              )}
            </div>
          </nav>

        {discardError && <p role="alert" className="text-sm text-red-400">{discardError}</p>}
        {pendingPage.error && <p role="alert" className="text-sm text-red-300">
          Could not load unfinished uploads. <button type="button" className="underline" onClick={pendingPage.refresh}>Retry</button>
        </p>}
        {(pendingUploads.length > 0 || pendingPage.page > 0) && (
          <section className="space-y-3" aria-label="Unfinished uploads">
            <h2 className="text-lg font-bold text-white">Unfinished uploads</h2>
            {pendingUploads.map(({ id, title, file_name }) => id && (
              <div key={id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-borderPanel bg-cardBg p-4">
                <div className="min-w-0 break-words">
                  <p className="text-sm font-semibold text-white">{title}</p>
                  <p className="text-xs text-zinc-400">{file_name}</p>
                </div>
                <button type="button" disabled={Boolean(discarding) || pendingPage.pending} onClick={() => void discardUpload(id)}
                  className="rounded-lg border border-red-500/25 px-3 py-1.5 text-sm text-red-300 hover:bg-red-500/10 disabled:opacity-50">
                  {discarding === id ? 'Discarding…' : 'Discard upload'}
                </button>
              </div>
            ))}
            <DirectoryPagination label="Unfinished upload pages" {...pendingPage} />
          </section>
        )}
        {folderPage.error && <p role="alert" className="text-sm text-red-300">
          Could not load subfolders. <button type="button" className="underline" onClick={folderPage.refresh}>Retry</button>
        </p>}
          {/* Framed Header Box 1 — Horizontally Scrollable Directories */}
          {(currentFolders.length > 0 || folderPage.page > 0) && (
            <section className="shrink-0 rounded-2xl bg-[#050507] border border-white/[0.12] overflow-hidden">
              <div className="px-5 sm:px-6 py-4 bg-[#000000] border-b border-white/[0.08] flex items-center justify-between gap-3">
                <h2 className="text-[14.5px] sm:text-[15.5px] font-extrabold text-white/80 uppercase tracking-[0.09em]">
                  {currentPath.length === 0
                    ? 'Directories'
                    : `Subfolders · ${currentPath[currentPath.length - 1]}`}
                </h2>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => scrollFoldersBy(-320)}
                    aria-label="Scroll folders left"
                    className={`w-8 h-8 rounded-lg bg-[#050507] border border-white/[0.12] hover:border-white/30 hover:bg-white/[0.06] text-white/70 hover:text-white flex items-center justify-center transition-colors cursor-pointer ${FOCUS_RING}`}
                  >
                    <ChevronLeft className="w-4 h-4" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    onClick={() => scrollFoldersBy(320)}
                    aria-label="Scroll folders right"
                    className={`w-8 h-8 rounded-lg bg-[#050507] border border-white/[0.12] hover:border-white/30 hover:bg-white/[0.06] text-white/70 hover:text-white flex items-center justify-center transition-colors cursor-pointer ${FOCUS_RING}`}
                  >
                    <ChevronRight className="w-4 h-4" aria-hidden="true" />
                  </button>
                </div>
              </div>

              <div
                ref={foldersScrollRef}
                className="flex overflow-x-auto scrollbar-hide divide-x divide-white/[0.08] scroll-smooth snap-x snap-mandatory"
              >
                {currentFolders.map((folder) => (
                  <button
                    key={folder.id}
                    type="button"
                    onClick={() => navigate([...path, folder])}
                    className={`min-w-[270px] sm:min-w-[310px] shrink-0 snap-start px-6 py-5 sm:py-6 hover:bg-white/[0.03] transition-colors cursor-pointer group text-left flex flex-col gap-2 ${FOCUS_RING}`}
                  >
                    <div className="flex items-center justify-between gap-3">
                      <span className="flex items-center gap-3 min-w-0">
                        <Folder
                          className="w-[22px] h-[22px] text-white/60 group-hover:text-white transition-colors shrink-0"
                          aria-hidden="true"
                        />
                        <span className="text-[18px] sm:text-[19px] font-bold text-white tracking-tight truncate">
                          {folder.name}
                        </span>
                      </span>
                      <ChevronRight
                        className="w-5 h-5 text-white/45 group-hover:text-white group-hover:translate-x-0.5 transition-all shrink-0"
                        aria-hidden="true"
                      />
                    </div>
                    <span
                      style={LANDING_NUMERAL_STYLE}
                      className="text-[14.5px] font-medium text-white/55 tabular-nums pl-[34px]"
                    >
                      Open folder
                    </span>
                  </button>
                ))}
              </div>
            <DirectoryPagination label="Folder pages" {...folderPage} />
            </section>
          )}

          {/* Framed Header Box 2 — Files */}
          <section className="shrink-0">
            {filePage.error ? <p role="alert" className="p-4 text-rose-300">
              Could not load files. <button type="button" className="underline" onClick={filePage.refresh}>Retry</button>
            </p> : searching || filePage.pending ? <p role="status" className="p-4 text-zinc-400">Loading files…</p> :
            currentFolderDocs.length === 0 ? (
              searchQuery.trim() ? (
                <div className="rounded-2xl bg-[#060609] border border-white/[0.08] shadow-[0_20px_40px_-15px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)] py-14 sm:py-16 px-6 text-center flex flex-col items-center justify-center">
                  <div className="w-14 h-14 rounded-2xl bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-zinc-300 mb-4 shadow-inner">
                    <SearchX className="w-6 h-6" aria-hidden="true" />
                  </div>
                  <h3 className="text-xl sm:text-2xl font-bold text-white mb-2.5 tracking-tight">
                    No files matching &ldquo;{searchQuery}&rdquo;
                  </h3>
                  <p className="text-base sm:text-[17px] font-medium text-zinc-200 max-w-md mb-7 leading-relaxed">
                    Try another keyword or clear your search filter.
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      setSearchQuery('');
                    }}
                    className={`px-7 py-3 bg-white hover:bg-zinc-200 text-black rounded-full text-[15px] sm:text-base font-bold transition-all shadow-md cursor-pointer active:scale-95 ${FOCUS_RING}`}
                  >
                    Clear Search
                  </button>
                </div>
              ) : !activeFolder ? (
                <div className="rounded-2xl bg-[#060609] border border-white/[0.08] shadow-[0_20px_40px_-15px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)] py-14 sm:py-16 px-6 text-center flex flex-col items-center justify-center">
                  <div className="w-14 h-14 rounded-2xl bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-zinc-300 mb-4 shadow-inner">
                    <FolderPlus className="w-6 h-6" aria-hidden="true" />
                  </div>
                  <h3 className="text-xl sm:text-2xl font-bold text-white mb-2.5 tracking-tight">
                    No documents yet
                  </h3>
                  <p className="text-base sm:text-[17px] font-medium text-zinc-200 max-w-md mb-7 leading-relaxed">
                    Upload course notes, problem sets, or exam papers to organize your library.
                  </p>
                  <button
                    type="button"
                    onClick={() => setIsUploadModalOpen(true)}
                    className={`px-7 py-3 bg-white hover:bg-zinc-200 text-black rounded-full text-[15px] sm:text-base font-bold inline-flex items-center gap-2 transition-all shadow-md cursor-pointer active:scale-95 ${FOCUS_RING}`}
                  >
                    <Plus className="w-4 h-4 stroke-[2.5]" aria-hidden="true" />
                    <span>Upload Document</span>
                  </button>
                </div>
              ) : (
                <div className="rounded-2xl bg-[#060609] border border-white/[0.08] shadow-[0_20px_40px_-15px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)] py-14 sm:py-16 px-6 text-center flex flex-col items-center justify-center">
                  <div className="w-14 h-14 rounded-2xl bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-zinc-300 mb-4 shadow-inner">
                    <FolderOpen className="w-6 h-6" aria-hidden="true" />
                  </div>
                  <h3 className="text-xl sm:text-2xl font-bold text-white mb-2.5 tracking-tight">
                    This folder is empty
                  </h3>
                  <p className="text-base sm:text-[17px] font-medium text-zinc-200 max-w-md mb-7 leading-relaxed">
                    Upload a document directly into this directory.
                  </p>
                  <button
                    type="button"
                    onClick={() => setIsUploadModalOpen(true)}
                    className={`px-7 py-3 bg-white hover:bg-zinc-200 text-black rounded-full text-[15px] sm:text-base font-bold inline-flex items-center gap-2 transition-all shadow-md cursor-pointer active:scale-95 ${FOCUS_RING}`}
                  >
                    <Plus className="w-4 h-4 stroke-[2.5]" aria-hidden="true" />
                    <span>Upload Here</span>
                  </button>
                </div>
              )
            ) : (
              <div className="rounded-2xl bg-[#050507] border border-white/[0.12] overflow-hidden">
                {/* Framed Obsidian Header Bar */}
                <div className="grid grid-cols-1 sm:grid-cols-[1fr_155px_110px_145px] items-center gap-4 px-5 sm:px-6 py-4 bg-[#000000] border-b border-white/[0.08]">
                  <div className="text-[14.5px] sm:text-[15.5px] font-extrabold text-white/80 uppercase tracking-[0.09em]">
                    {searchQuery
                      ? `Results for "${searchQuery}"`
                      : currentPath.length === 0
                      ? 'Files'
                      : `Files · ${currentPath[currentPath.length - 1]}`}
                  </div>
                  <div className="hidden sm:block text-[13px] font-bold text-white/55 uppercase tracking-[0.09em]">
                    Subject
                  </div>
                  <div className="hidden sm:block text-[13px] font-bold text-white/55 uppercase tracking-[0.09em] text-right">
                    Size
                  </div>
                  <div className="hidden sm:block text-[13px] font-bold text-white/55 uppercase tracking-[0.09em] text-right">
                    Updated
                  </div>
                </div>

                {/* Clean Larger File Rows */}
                <div className="divide-y divide-white/[0.06]">
                  {currentFolderDocs.map((doc) => {
                    const subFolder = activeFolder?.name;
                    const indexState = indexStatuses[doc.id];
                    const badge =
                      indexState && indexState.status !== 'unsupported'
                        ? ROW_INDEX_BADGE[indexState.status]
                        : null;
                    return (
                      <button
                        key={doc.id}
                        type="button"
                        onClick={() => setSelectedDoc(doc)}
                        className={`grid grid-cols-1 sm:grid-cols-[1fr_155px_110px_145px] items-center gap-2.5 sm:gap-4 px-5 sm:px-6 py-5 sm:py-[22px] hover:bg-white/[0.025] transition-colors cursor-pointer group w-full text-left ${FOCUS_RING}`}
                      >
                        <div className="flex items-start gap-4 min-w-0 sm:pr-3">
                          <FileText
                            className="w-[22px] h-[22px] text-white/55 group-hover:text-white transition-colors shrink-0 mt-0.5"
                            aria-hidden="true"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2 min-w-0 flex-wrap sm:flex-nowrap">
                              <span className="text-[17.5px] sm:text-[19px] font-bold text-white tracking-tight truncate">
                                {doc.title}
                              </span>
                              <span
                                style={LANDING_NUMERAL_STYLE}
                                className="text-[12px] font-bold text-white/65 bg-white/[0.06] px-2 py-0.5 rounded uppercase tracking-[0.06em] shrink-0"
                              >
                                {doc.type}
                              </span>
                              {badge && (
                                <span
                                  role="img"
                                  data-testid="doc-index-badge"
                                  data-status={indexState.status}
                                  title={badge.tooltip}
                                  aria-label={badge.label}
                                  className={`inline-flex items-center justify-center w-[22px] h-[22px] rounded shrink-0 ${badge.badgeClass}`}
                                >
                                  {renderRowIndexIcon(badge.icon)}
                                </span>
                              )}
                            </div>
                            {subFolder && (
                              <span className="text-[14.5px] sm:text-[15px] font-medium text-white/55 block truncate mt-1">
                                {subFolder}
                              </span>
                            )}
                            <div
                              style={LANDING_NUMERAL_STYLE}
                              className="flex sm:hidden items-center gap-2 text-[14px] font-medium text-white/60 mt-2 tabular-nums"
                            >
                              <span className="text-white/85 font-semibold">{doc.subject}</span>
                              <span>·</span>
                              <span>{doc.size}</span>
                              <span>·</span>
                              <span>{doc.date}</span>
                            </div>
                          </div>
                        </div>

                        <div className="hidden sm:block text-[15.5px] font-semibold text-white/85 truncate">
                          {doc.subject}
                        </div>

                        <div
                          style={LANDING_NUMERAL_STYLE}
                          className="hidden sm:block text-[15.5px] font-medium text-white/70 tabular-nums text-right"
                        >
                          {doc.size}
                        </div>

                        <div
                          style={LANDING_NUMERAL_STYLE}
                          className="hidden sm:block text-[15.5px] font-medium text-white/65 tabular-nums text-right"
                        >
                          {doc.date}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            {!searching && <DirectoryPagination label="File pages" {...filePage} />}
          </section>
        </div>

        <Suspense fallback={null}>
      {isUploadModalOpen && <UploadDocumentModal subjects={subjects} onClose={() => setIsUploadModalOpen(false)}
        onUpload={async (input, reservation, onReserved) => {
          await uploadDocument(browserSupabase(), folderId, input, reservation, (item) => {
            invalidateCache(['documents:pending:']);
            onReserved(item);
          });
          filePage.goTo(0);
          refreshAllDocuments();
          onShowToast('Document uploaded', { kind: 'create', subtitle: input.title });
        }}
        onDiscard={async (reservation) => {
          const discarded = await discardPendingDocument(browserSupabase(), reservation.id);
          if (!discarded) onShowToast('The upload finished and is in your library.');
          refreshAllDocuments();
        }} />}

      {selectedDoc && <DocumentDetailsModal
        document={{
          ...selectedDoc,
          folderPath: currentFullPath,
          indexState: indexStatuses[selectedDoc.id],
        }}
        onClose={() => setSelectedDoc(null)}
        onDownload={() => downloadDocument(browserSupabase(), selectedDoc.storagePath, selectedDoc.fileName)}
        onRetryIndex={() => handleRetryDocumentIndex(selectedDoc.id)}
        onAskAi={handleAskAiDocument}
        onDelete={async () => {
          const deletedTitle = selectedDoc.title;
          await removeDocument(browserSupabase(), selectedDoc);
          refreshAllDocuments();
          onShowToast('Document deleted', { kind: 'delete', subtitle: deletedTitle });
        }} />}
      </Suspense>
      {folderAction === 'create' && (
        <CreateFolderModal
          folderBusy={folderBusy}
          folderId={folderId}
          newFolderName={newFolderName}
          folderError={folderError}
          selectedTarget={selectedTargetFolder}
          currentFolderOption={currentFolderOption}
          pathMenuOpen={pathMenuOpen}
          folderPathSearch={folderPathSearch}
          settledFolderPathSearch={settledFolderPathSearch}
          folderPathError={folderPathError}
          loadingFolderPaths={loadingFolderPaths}
          loadingMoreFolderPaths={loadingMoreFolderPaths}
          folderPathOptions={folderPathOptions}
          folderPathCursor={folderPathCursor}
          pathPickerRef={pathPickerRef}
          pathTriggerRef={pathTriggerRef}
          onNameChange={setNewFolderName}
          onClearError={() => setFolderError('')}
          onTogglePathMenu={() => setPathMenuOpen((prev) => !prev)}
          onClosePathMenu={() => setPathMenuOpen(false)}
          onFolderPathSearchChange={setFolderPathSearch}
          onSelectTargetFolder={setSelectedTargetFolder}
          onLoadMoreFolderPaths={() => void loadMoreFolderPaths()}
          onClose={() => setFolderAction(undefined)}
          onSubmit={saveFolder}
        />
      )}

      {folderAction === 'delete' && activeFolder && (
        <DeleteFolderModal
          activeFolder={activeFolder}
          currentFullPath={currentFullPath}
          folderBusy={folderBusy}
          folderError={folderError}
          onClose={() => setFolderAction(undefined)}
          onSubmit={saveFolder}
        />
      )}
    </div>
  );
}
