'use client';

import React, { lazy, Suspense, useCallback, useRef, useEffect, useState, type FormEvent } from 'react';
import { Dialog } from '../common/Dialog';
import type { DocumentItem } from '../modals/DocumentDetailsModal';
import { useResource } from '../workspace/useResource';
import { useWorkspace } from '../workspace/WorkspaceContext';
import { browserSupabase } from '@/lib/supabase/client';
import { check, type Client } from '@/lib/workspace/data';
import { discardPendingDocument, downloadDocument, fileSizeLabel, readDirectoryFiles, readDirectoryFolders,
  readDocumentsIndexStatus, readPendingUploads, removeDocument, retryDocumentIndex, uploadDocument,
  type DirectoryQuery, type DocumentFolder, type DocumentIndexState } from '@/lib/workspace/documents';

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
  { label: string; dotClass: string; badgeClass: string }
> = {
  ready: {
    label: 'Indexed',
    dotClass: 'bg-emerald-400',
    badgeClass: 'text-emerald-300/90 bg-emerald-500/[0.08] border border-emerald-500/20',
  },
  queued: {
    label: 'Queued',
    dotClass: 'bg-amber-400',
    badgeClass: 'text-amber-300/90 bg-amber-500/[0.08] border border-amber-500/20',
  },
  indexing: {
    label: 'Indexing',
    dotClass: 'bg-sky-400 animate-pulse',
    badgeClass: 'text-sky-300/90 bg-sky-500/[0.08] border border-sky-500/20',
  },
  failed: {
    label: 'Index failed',
    dotClass: 'bg-red-400',
    badgeClass: 'text-red-300/95 bg-red-500/[0.1] border border-red-500/25',
  },
  not_indexed: {
    label: 'Not indexed',
    dotClass: 'bg-zinc-400',
    badgeClass: 'text-zinc-300/80 bg-white/[0.05] border border-white/[0.1]',
  },
};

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
  const { user, subjects, invalidateCache, notify: onShowToast } = useWorkspace();
  const [path, setPath] = useState<DocumentFolder[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [settledSearch, setSettledSearch] = useState('');
  const [isUploadModalOpen, setIsUploadModalOpen] = useState(false);
  const [selectedDoc, setSelectedDoc] = useState<DocumentItem | null>(null);
  const [folderAction, setFolderAction] = useState<'create' | 'delete'>();
  const [folderBusy, setFolderBusy] = useState(false);
  const [folderError, setFolderError] = useState('');
  const [discarding, setDiscarding] = useState<string>();
  const [discardError, setDiscardError] = useState('');
  const activeFolder = path.at(-1);
  const folderId = activeFolder?.id ?? null;
  const currentPath = path.map((folder) => folder.name);
  const term = searchQuery.trim();
  const searching = term !== settledSearch;
  useEffect(() => {
    if (!searching) return;
    const timer = window.setTimeout(() => setSettledSearch(term), 250);
    return () => window.clearTimeout(timer);
  }, [searching, term]);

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
    setFolderAction(action);
  }

  async function saveFolder(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (folderBusy) return;
    const name = String(new FormData(event.currentTarget).get('name') ?? '').trim();
    if (folderAction === 'create' && (!name || name === '.' || name === '..' || /[\/\\\u0000-\u001f\u007f]/u.test(name))) {
      setFolderError('Enter a valid folder name without slashes.');
      return;
    }
    setFolderBusy(true);
    setFolderError('');
    try {
      const client = browserSupabase();
      if (folderAction === 'create') {
        const { error } = await client.from('document_folders').insert({ name, parent_id: folderId });
        if (error?.code === '23505') throw new Error('A folder with that name already exists here.');
        if (error) throw new Error('Could not create this folder. Try again.');
        onShowToast('Folder created.');
      } else if (activeFolder) {
        const { error } = await client.from('document_folders').delete().eq('id', activeFolder.id);
        if (error?.code === '23503') throw new Error('Empty the folder before deleting it.');
        if (error) throw new Error('Could not delete this folder. Try again.');
        navigate(path.slice(0, -1));
        onShowToast('Folder deleted.');
      }
      setFolderAction(undefined);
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
          <button type="button" onClick={() => openFolderAction('create')}
            className="rounded-full border border-white/20 px-4 py-2 text-sm font-bold text-white hover:bg-white/10">
            New Folder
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

            <div
              style={LANDING_NUMERAL_STYLE}
              className="text-[14px] font-semibold text-white/55 tabular-nums"
            >
              {currentFolders.length} folder{currentFolders.length !== 1 ? 's' : ''} · {currentFolderDocs.length} file{currentFolderDocs.length !== 1 ? 's' : ''}
            </div>
          </nav>

        {activeFolder && <button type="button" onClick={() => openFolderAction('delete')}
          className="self-start text-sm text-red-300 hover:underline">Delete Folder</button>}
        {discardError && <p role="alert" className="text-sm text-red-300">{discardError}</p>}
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
                                  data-testid="doc-index-badge"
                                  data-status={indexState.status}
                                  className={`inline-flex items-center gap-1.5 text-[11.5px] font-semibold px-2 py-0.5 rounded-full shrink-0 ${badge.badgeClass}`}
                                >
                                  <span className={`w-1.5 h-1.5 rounded-full ${badge.dotClass}`} aria-hidden="true" />
                                  <span>{badge.label}</span>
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
        document={{ ...selectedDoc, indexState: indexStatuses[selectedDoc.id] }}
        onClose={() => setSelectedDoc(null)}
        onDownload={() => downloadDocument(browserSupabase(), selectedDoc.storagePath, selectedDoc.fileName)}
        onRetryIndex={() => handleRetryDocumentIndex(selectedDoc.id)}
        onDelete={async () => {
          await removeDocument(browserSupabase(), selectedDoc);
          refreshAllDocuments();
          onShowToast('Document deleted.');
        }} />}
      </Suspense>
      {folderAction && <Dialog label={folderAction === 'create' ? 'New Folder' : 'Delete Folder'}
        onClose={() => { if (!folderBusy) setFolderAction(undefined); }}>
        <div className="fixed inset-0 grid place-items-center bg-black/80 p-4 backdrop-blur-sm">
          <form onSubmit={saveFolder} className="grid w-full max-w-sm gap-4 rounded-2xl border border-borderPanel bg-[#101013] p-5 shadow-2xl">
            <h2 className="text-lg font-bold text-white">{folderAction === 'create' ? 'New Folder' : 'Delete Folder'}</h2>
            {folderAction === 'create' ? (
              <label className="grid gap-2 text-sm text-zinc-300">Folder name
                <input name="name" data-autofocus required maxLength={120} disabled={folderBusy}
                  className="rounded-xl border border-borderPanel bg-cardBg p-2.5 text-white" />
              </label>
            ) : <p className="text-sm text-zinc-300">Delete the empty folder “{activeFolder?.name}”?</p>}
            {folderError && <p role="alert" className="text-sm text-red-300">{folderError}</p>}
            <div className="flex justify-end gap-2">
              <button type="button" disabled={folderBusy} onClick={() => setFolderAction(undefined)}
                className="rounded-full border border-borderPanel px-4 py-2 text-sm text-white">Cancel</button>
              <button type="submit" disabled={folderBusy}
                className="rounded-full bg-white px-4 py-2 text-sm font-bold text-black disabled:opacity-50">
                {folderBusy ? 'Saving…' : folderAction === 'create' ? 'Create Folder' : 'Delete Folder'}
              </button>
            </div>
          </form>
        </div>
      </Dialog>}
    </div>
  );
}
