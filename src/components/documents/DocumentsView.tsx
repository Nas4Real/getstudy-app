'use client';

import React, { lazy, Suspense, useCallback, useRef, useEffect, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { Dialog } from '../common/Dialog';
import { useChats } from '../ai/ChatProvider';
import type { DocumentItem } from '../modals/DocumentDetailsModal';
import { useResource } from '../workspace/useResource';
import { useWorkspace } from '../workspace/WorkspaceContext';
import { browserSupabase } from '@/lib/supabase/client';
import { type Client } from '@/lib/workspace/data';
import { discardPendingDocument, downloadDocument, fileSizeLabel, readAllDocumentFolders, readDirectoryFiles, readDirectoryFolders,
  readDocumentsIndexStatus, readPendingUploads, removeDocument, retryDocumentIndex, uploadDocument,
  type DirectoryQuery, type DocumentFolder, type DocumentFolderPathOption, type DocumentIndexState } from '@/lib/workspace/documents';

import {
  Plus,
  Search,
  X,
  ArrowLeft,
  HardDrive,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  Check,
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

const LANDING_SANS_STYLE: React.CSSProperties = {
  fontFamily: '"Plus Jakarta Sans", sans-serif',
};

const LANDING_NUMERAL_STYLE: React.CSSProperties = {
  fontFamily: '"Space Grotesk", "Plus Jakarta Sans", sans-serif',
};

const FOCUS_RING =
  'focus:outline-none focus-visible:ring-2 focus-visible:ring-white/45 focus-visible:ring-offset-1 focus-visible:ring-offset-black';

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
  folderId: string | null, search = '',
) {
  const scope = JSON.stringify([folderId, search]);
  const [position, setPosition] = useState({ scope, page: 0 });
  const page = position.scope === scope ? position.page : 0;
  if (position.scope !== scope) setPosition({ scope, page: 0 });
  const load = useCallback(async () => ({
    ...await read(browserSupabase(), { folderId, search, page }), scope, page,
  }), [read, folderId, search, page, scope]);
  const resource = useResource(load, 0, {
    ownerId,
    key: `documents:${namespace}:${scope}:${page}`,
    staleTimeMs: 30_000,
  });
  const data = resource.value?.scope === scope && resource.value.page === page ? resource.value : undefined;
  const emptyPage = page > 0 && data?.rows.length === 0 && !resource.pending;
  useEffect(() => {
    if (emptyPage) setPosition({ scope, page: page - 1 });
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

export function DocumentsView() {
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
  const [targetParentId, setTargetParentId] = useState<string | null>(null);
  const [folderPathOptions, setFolderPathOptions] = useState<DocumentFolderPathOption[]>([
    { id: null, name: 'Documents', parentId: null, path: 'Documents' },
  ]);
  const [loadingFolderPaths, setLoadingFolderPaths] = useState(false);
  const [pathMenuOpen, setPathMenuOpen] = useState(false);
  const [folderBusy, setFolderBusy] = useState(false);
  const [folderError, setFolderError] = useState('');
  const [discarding, setDiscarding] = useState<string>();
  const [discardError, setDiscardError] = useState('');
  const pathPickerRef = useRef<HTMLDivElement>(null);
  const activeFolder = path.at(-1);
  const folderId = activeFolder?.id ?? null;
  const currentPath = path.map((folder) => folder.name);
  const currentFullPath = ['Documents', ...currentPath].join(' / ');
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

  const folderPage = useDirectoryPage('folders', user.id, readDirectoryFolders, folderId, settledSearch);
  const filePage = useDirectoryPage('files', user.id, readDirectoryFiles, folderId, settledSearch);
  const pendingPage = useDirectoryPage('pending', user.id, readPendingUploads, folderId);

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

  function openFolderAction(action: 'create' | 'delete') {
    setFolderError('');
    setPathMenuOpen(false);
    if (action === 'create') {
      setNewFolderName('');
      setTargetParentId(folderId);
      setFolderPathOptions(
        folderId
          ? [
              { id: null, name: 'Documents', parentId: null, path: 'Documents' },
              {
                id: folderId,
                name: activeFolder?.name ?? 'Current folder',
                parentId: path.at(-2)?.id ?? null,
                path: currentFullPath,
              },
            ]
          : [{ id: null, name: 'Documents', parentId: null, path: 'Documents' }]
      );
      setLoadingFolderPaths(true);
      void readAllDocumentFolders(browserSupabase())
        .then((options) => setFolderPathOptions(options))
        .catch(() => {
          // Keep current directory option if listing fails.
        })
        .finally(() => setLoadingFolderPaths(false));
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
        const { error } = await client.from('document_folders').insert({ name, parent_id: targetParentId });
        if (error?.code === '23505') throw new Error('A folder with that name already exists in this path.');
        if (error) throw new Error('Could not create this folder. Try again.');
        const dest = folderPathOptions.find((opt) => opt.id === targetParentId)?.path ?? 'Documents';
        onShowToast(targetParentId === folderId ? 'Folder created.' : `Folder created in ${dest}.`);
      } else if (activeFolder) {
        const { error } = await client.from('document_folders').delete().eq('id', activeFolder.id);
        if (error?.code === '23503') throw new Error('Empty the folder before deleting it.');
        if (error) throw new Error('Could not delete this folder. Try again.');
        navigate(path.slice(0, -1));
        onShowToast('Folder deleted.');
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
      date: new Intl.DateTimeFormat('en', { dateStyle: 'medium' }).format(new Date(row.created_at)),
      size: row.size_bytes === null ? '—' : fileSizeLabel(row.size_bytes),
      type: row.file_name.includes('.') ? row.file_name.split('.').at(-1)!.toUpperCase() : 'File',
      category: row.category,
    }];
  });

  const visibleIdsKey = currentFolderDocs.map((d) => d.id).join(',');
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
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        invalidateCache(['documents:index-status:']);
        refreshIndexStatuses();
      }
    }, 8_000);
    return () => window.clearInterval(interval);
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
      <header className="px-4 sm:px-8 pt-6 sm:pt-8 pb-5 shrink-0 flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/[0.08] bg-black/95 sticky top-0 z-10">
        <div>
          <h1 className="text-[28px] sm:text-[34px] font-bold text-white tracking-tight leading-none mb-2">
            Documents
          </h1>
          <p className="text-[15px] font-medium text-white/55">
            Course directories, tutorial sheets, and uploaded files.
          </p>
        </div>

        <div className="flex items-center gap-3 w-full sm:w-auto justify-end">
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
                {currentFolders.length} folder{currentFolders.length !== 1 ? 's' : ''} · {currentFolderDocs.length} file{currentFolderDocs.length !== 1 ? 's' : ''}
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
                <div className="rounded-2xl bg-[#050507] border border-white/[0.12] py-16 px-6 text-center flex flex-col items-center justify-center">
                  <SearchX className="w-9 h-9 text-white/55 mb-4" aria-hidden="true" />
                  <h3 className="text-xl font-bold text-white mb-2 tracking-tight">
                    No files matching "{searchQuery}"
                  </h3>
                  <p className="text-[15px] text-white/55 max-w-sm mb-6">
                    Try another keyword or clear your search filter.
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      setSearchQuery('');


                    }}
                    className={`px-6 py-2.5 bg-[#000000] hover:bg-white/[0.08] text-white border border-white/[0.16] rounded-full text-[15px] font-semibold transition-colors cursor-pointer ${FOCUS_RING}`}
                  >
                    Clear Search
                  </button>
                </div>
              ) : !activeFolder ? (
                <div className="rounded-2xl bg-[#050507] border border-white/[0.12] py-16 px-6 text-center flex flex-col items-center justify-center">
                  <FolderPlus className="w-9 h-9 text-white/55 mb-4" aria-hidden="true" />
                  <h3 className="text-xl font-bold text-white mb-2 tracking-tight">
                    No documents yet
                  </h3>
                  <p className="text-[15px] text-white/55 max-w-sm mb-6">
                    Upload course notes, problem sets, or exam papers to organize your library.
                  </p>
                  <button
                    type="button"
                    onClick={() => setIsUploadModalOpen(true)}
                    className={`px-6 py-3 bg-white hover:bg-white/90 text-black rounded-full text-[15px] font-bold inline-flex items-center gap-2 transition-colors cursor-pointer ${FOCUS_RING}`}
                  >
                    <Plus className="w-[18px] h-[18px] stroke-[2.5]" aria-hidden="true" />
                    <span>Upload Document</span>
                  </button>
                </div>
              ) : (
                <div className="rounded-2xl bg-[#050507] border border-white/[0.12] py-16 px-6 text-center flex flex-col items-center justify-center">
                  <FolderOpen className="w-9 h-9 text-white/55 mb-4" aria-hidden="true" />
                  <h3 className="text-xl font-bold text-white mb-2 tracking-tight">
                    This folder is empty
                  </h3>
                  <p className="text-[15px] text-white/55 max-w-sm mb-6">
                    Upload a document directly into this directory.
                  </p>
                  <button
                    type="button"
                    onClick={() => setIsUploadModalOpen(true)}
                    className={`px-6 py-3 bg-white hover:bg-white/90 text-black rounded-full text-[15px] font-bold inline-flex items-center gap-2 transition-colors cursor-pointer ${FOCUS_RING}`}
                  >
                    <Plus className="w-[18px] h-[18px] stroke-[2.5]" aria-hidden="true" />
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
          onShowToast('Document uploaded.');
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
          await removeDocument(browserSupabase(), selectedDoc);
          refreshAllDocuments();
          onShowToast('Document deleted.');
        }} />}
      </Suspense>
      {folderAction === 'create' && (() => {
        const selectedTarget =
          folderPathOptions.find((opt) => opt.id === targetParentId) ??
          { id: null, name: 'Documents', parentId: null, path: 'Documents' };
        const closeCreate = () => {
          if (folderBusy) return;
          if (pathMenuOpen) {
            setPathMenuOpen(false);
            return;
          }
          setFolderAction(undefined);
        };
        return (
          <Dialog label="New Folder" onClose={closeCreate}>
            <div
              style={LANDING_SANS_STYLE}
              className="fixed inset-0 z-[120] flex items-center justify-center p-4 bg-black/85"
              onClick={closeCreate}
            >
              <section
                tabIndex={-1}
                onClick={(e) => e.stopPropagation()}
                className="relative w-full max-w-[560px] rounded-2xl bg-[#050507] border border-white/[0.14] flex flex-col outline-none focus:outline-none focus-visible:outline-none"
              >
                <form onSubmit={saveFolder} noValidate className="flex flex-col">
                  {/* 1. Direct Quick-Capture Canvas (matches NewTaskModal / NewSessionModal) */}
                  <div className="px-6 pt-5 pb-4 flex flex-col gap-1.5">
                    <div className="flex items-start justify-between gap-3">
                      <input
                        name="name"
                        type="text"
                        autoFocus
                        data-autofocus
                        required
                        maxLength={120}
                        disabled={folderBusy}
                        value={newFolderName}
                        onChange={(e) => {
                          setNewFolderName(e.target.value);
                          if (folderError) setFolderError('');
                        }}
                        aria-label="Folder name"
                        aria-invalid={!!folderError}
                        placeholder="Folder name..."
                        className="flex-1 min-w-0 bg-transparent text-[21px] sm:text-[22px] font-extrabold text-white placeholder:text-white/45 outline-none tracking-[-0.025em] leading-[1.25] caret-white"
                      />

                      <button
                        type="button"
                        disabled={folderBusy}
                        onClick={() => setFolderAction(undefined)}
                        aria-label="Close new folder popup"
                        title="Close (Esc)"
                        className={`w-8 h-8 -mr-1 -mt-0.5 rounded-full text-white/65 hover:text-white hover:bg-white/[0.08] flex items-center justify-center transition-colors cursor-pointer shrink-0 ${FOCUS_RING}`}
                      >
                        <X className="w-[18px] h-[18px]" aria-hidden="true" />
                      </button>
                    </div>

                    {folderError && (
                      <p role="alert" className="text-[13px] font-medium text-red-400">
                        {folderError}
                      </p>
                    )}
                  </div>

                  {/* 2. Destination Path Bar (visible & changeable) */}
                  <div className="px-6 pb-4">
                    <div ref={pathPickerRef} className="relative">
                      <button
                        type="button"
                        disabled={folderBusy}
                        aria-label={`Folder path: ${selectedTarget.path}`}
                        aria-haspopup="listbox"
                        aria-expanded={pathMenuOpen}
                        onClick={() => setPathMenuOpen((prev) => !prev)}
                        className={`w-full min-h-[42px] px-3.5 py-2 rounded-xl bg-[#000000] border transition-colors flex items-center justify-between gap-2.5 text-left cursor-pointer ${FOCUS_RING} ${
                          pathMenuOpen
                            ? 'border-white/40 text-white'
                            : 'border-white/[0.14] hover:border-white/30 text-white/85'
                        }`}
                      >
                        <span className="flex items-center gap-2.5 min-w-0">
                          <Folder className="w-4 h-4 text-white/55 shrink-0" aria-hidden="true" />
                          <span className="text-[12px] font-bold uppercase tracking-[0.07em] text-white/45 shrink-0">
                            Path
                          </span>
                          <span
                            style={LANDING_NUMERAL_STYLE}
                            className="text-[13.5px] font-semibold text-white/85 truncate"
                          >
                            {selectedTarget.path}
                            {newFolderName.trim() ? (
                              <>
                                <span className="text-white/40"> / </span>
                                <span className="text-white font-bold">{newFolderName.trim()}</span>
                              </>
                            ) : null}
                          </span>
                        </span>
                        <ChevronDown
                          className={`w-4 h-4 text-white/55 shrink-0 transition-transform ${
                            pathMenuOpen ? 'rotate-180 text-white' : ''
                          }`}
                          aria-hidden="true"
                        />
                      </button>

                      {pathMenuOpen && (
                        <div
                          role="listbox"
                          aria-label="Choose destination folder"
                          className="absolute left-0 right-0 top-full mt-2 z-50 max-h-56 overflow-y-auto overscroll-contain rounded-xl border border-white/[0.16] bg-[#000000] p-1.5"
                        >
                          {loadingFolderPaths && folderPathOptions.length <= 1 ? (
                            <div className="px-3 py-2 text-[13px] text-white/55">Loading folders…</div>
                          ) : (
                            <div className="space-y-0.5">
                              {folderPathOptions.map((opt) => {
                                const isSelected = opt.id === targetParentId;
                                return (
                                  <button
                                    key={opt.id ?? '__root__'}
                                    type="button"
                                    role="option"
                                    aria-selected={isSelected}
                                    onClick={() => {
                                      setTargetParentId(opt.id);
                                      setPathMenuOpen(false);
                                      if (folderError) setFolderError('');
                                    }}
                                    className={`w-full flex items-center justify-between gap-2 px-3 py-2 rounded-lg text-[13.5px] font-semibold transition-colors cursor-pointer text-left ${FOCUS_RING} ${
                                      isSelected
                                        ? 'bg-white/[0.08] text-white'
                                        : 'text-white/80 hover:text-white hover:bg-white/[0.06]'
                                    }`}
                                  >
                                    <span className="flex items-center gap-2 min-w-0">
                                      {opt.id === null ? (
                                        <HardDrive className="w-3.5 h-3.5 text-white/55 shrink-0" aria-hidden="true" />
                                      ) : (
                                        <Folder className="w-3.5 h-3.5 text-white/55 shrink-0" aria-hidden="true" />
                                      )}
                                      <span className="truncate">{opt.path}</span>
                                    </span>
                                    {isSelected && <Check className="w-4 h-4 text-white shrink-0" aria-hidden="true" />}
                                  </button>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* 3. Framed #000000 Footer (1:1 match with NewTaskModal / NewSessionModal) */}
                  <div className="px-5 sm:px-6 py-3.5 border-t border-white/[0.1] bg-[#000000] rounded-b-2xl flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1 -ml-2">
                      {targetParentId !== folderId && (
                        <button
                          type="button"
                          onClick={() => setTargetParentId(folderId)}
                          className={`inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg text-[13px] font-semibold text-white/65 hover:text-white hover:bg-white/[0.08] transition-colors cursor-pointer ${FOCUS_RING}`}
                        >
                          <span>Use current path</span>
                        </button>
                      )}
                    </div>

                    <button
                      type="submit"
                      disabled={folderBusy}
                      className={`inline-flex items-center gap-1.5 px-5 py-2 rounded-full bg-white hover:bg-white/90 text-black text-[14px] font-bold transition-colors cursor-pointer shrink-0 ml-auto disabled:opacity-50 ${FOCUS_RING}`}
                    >
                      <Plus className="w-4 h-4 stroke-[2.5]" aria-hidden="true" />
                      <span>{folderBusy ? 'Saving…' : 'Create Folder'}</span>
                    </button>
                  </div>
                </form>
              </section>
            </div>
          </Dialog>
        );
      })()}

      {folderAction === 'delete' && activeFolder && (
        <Dialog label="Delete Folder" onClose={() => { if (!folderBusy) setFolderAction(undefined); }}>
          <div
            style={LANDING_SANS_STYLE}
            className="fixed inset-0 z-[120] flex items-center justify-center p-4 bg-black/85"
            onClick={() => { if (!folderBusy) setFolderAction(undefined); }}
          >
            <section
              tabIndex={-1}
              data-autofocus
              onClick={(e) => e.stopPropagation()}
              className="relative w-full max-w-[460px] rounded-2xl bg-[#050507] border border-white/[0.14] overflow-hidden flex flex-col outline-none"
            >
              <form onSubmit={saveFolder} className="flex flex-col">
                <div className="px-6 pt-6 pb-5 flex items-start gap-4">
                  <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-red-500/35 bg-red-500/15 text-red-400">
                    <Trash2 className="w-5 h-5" aria-hidden="true" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <h2 className="text-[18px] font-extrabold text-white tracking-[-0.02em]">
                      Delete Folder
                    </h2>
                    <p className="text-[14px] text-white/65 mt-1.5 leading-relaxed">
                      Delete the empty folder <strong className="text-white">“{activeFolder.name}”</strong>? This action cannot be undone.
                    </p>
                    <p
                      style={LANDING_NUMERAL_STYLE}
                      className="text-[12.5px] font-medium text-white/45 mt-2 truncate"
                    >
                      {currentFullPath}
                    </p>
                    {folderError && (
                      <p role="alert" className="text-[13px] font-medium text-red-400 mt-3">
                        {folderError}
                      </p>
                    )}
                  </div>
                </div>

                <div className="px-6 py-3.5 border-t border-white/[0.1] bg-[#000000] flex items-center justify-end gap-2.5">
                  <button
                    type="button"
                    disabled={folderBusy}
                    onClick={() => setFolderAction(undefined)}
                    className={`px-4 py-2 rounded-full border border-white/[0.14] bg-[#050507] hover:bg-white/[0.08] text-[13.5px] font-semibold text-white/85 hover:text-white transition-colors cursor-pointer disabled:opacity-50 ${FOCUS_RING}`}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={folderBusy}
                    className={`inline-flex items-center gap-2 px-5 py-2 rounded-full bg-red-500 hover:bg-red-600 text-[13.5px] font-bold text-white transition-colors cursor-pointer disabled:opacity-50 ${FOCUS_RING}`}
                  >
                    <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>{folderBusy ? 'Deleting…' : 'Delete Folder'}</span>
                  </button>
                </div>
              </form>
            </section>
          </div>
        </Dialog>
      )}
    </div>
  );
}
