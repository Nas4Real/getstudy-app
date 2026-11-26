'use client';

import React, { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Dialog } from '../common/Dialog';
import { UploadDocumentModal } from '../modals/UploadDocumentModal';
import { DocumentDetailsModal, type DocumentItem } from '../modals/DocumentDetailsModal';
import { useResource } from '../workspace/useResource';
import { useWorkspace } from '../workspace/WorkspaceContext';
import { browserSupabase } from '@/lib/supabase/client';
import { check, type Client } from '@/lib/workspace/data';
import { discardPendingDocument, downloadDocument, fileSizeLabel, readDirectoryFiles, readDirectoryFolders,
  readPendingUploads, removeDocument, uploadDocument, type DirectoryQuery, type DocumentFolder } from '@/lib/workspace/documents';

const folderColor = '#38bdf8';

function useDirectoryPage<T>(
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
  const resource = useResource(load);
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
  const { subjects, notify: onShowToast } = useWorkspace();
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

  const folderPage = useDirectoryPage(readDirectoryFolders, folderId, settledSearch);
  const filePage = useDirectoryPage(readDirectoryFiles, folderId, settledSearch);
  const pendingPage = useDirectoryPage(readPendingUploads, folderId);

  function refreshUploads() {
    filePage.refresh();
    pendingPage.refresh();
  }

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
      refreshUploads();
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

  return (
    <div id="page-documents" className="flex flex-col h-full w-full text-zinc-200">
      {/* Header & Primary Actions */}
      <header className="px-4 sm:px-8 pt-5 sm:pt-8 pb-4 sm:pb-5 shrink-0 flex flex-col sm:flex-row items-start justify-between gap-4 border-b border-borderPanel bg-panel/85 backdrop-blur-md sticky top-0 z-10">
        <div>
          <div className="flex items-center gap-3 flex-wrap mb-1.5 sm:mb-2">
            <h1 className="text-2xl sm:text-3xl font-bold text-white tracking-tight leading-none">
              Documents & File System
            </h1>
            {!searching && !filePage.pending && !filePage.error &&
              <span className="text-xs sm:text-[12.5px] font-bold px-3 py-1 rounded-full bg-[#18181c] text-zinc-300 border border-borderPanel">
                {currentFolderDocs.length} shown
              </span>}
          </div>
          <p className="text-sm font-medium text-textMuted">
            Browse folders and manage your private study files.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 w-full sm:w-auto">
          <button type="button" onClick={() => openFolderAction('create')} disabled={folderPage.pending || Boolean(folderPage.error)}
            className="justify-center border border-borderPanel bg-cardBg hover:bg-cardHover text-white px-5 py-2.5 rounded-full text-sm font-bold flex items-center gap-2 disabled:opacity-50">
            <iconify-icon icon="lucide:folder-plus" width="16" /> New Folder
          </button>
          <button
            type="button"
            onClick={() => setIsUploadModalOpen(true)}
            disabled={filePage.pending || Boolean(filePage.error)}
            className="w-full sm:w-auto justify-center bg-white hover:bg-zinc-200 text-black px-5 sm:px-6 py-2.5 rounded-full text-sm font-bold flex items-center gap-2 transition-all shadow-sm active:scale-95 cursor-pointer"
          >
            <iconify-icon icon="lucide:plus" width="16" />
            <span>Upload Document</span>
          </button>
        </div>
      </header>

      {/* Main Body */}
      <div className="flex-1 overflow-y-auto px-4 sm:px-8 pb-20 md:pb-10 flex flex-col gap-6 scrollbar-hide">
        {/* Search Bar */}
        <div className="relative w-full group">
          <div className="relative flex items-center bg-[#0d0d11] border border-[#272730] focus-within:border-zinc-400 rounded-2xl px-4 sm:px-5 h-12 sm:h-[52px] shadow-sm transition-all">
            <iconify-icon icon="lucide:search" width="20" className="text-zinc-400 mr-3.5 shrink-0" />
            <input
              type="text"
              maxLength={480}
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
              }}
              aria-label="Search this folder"
              placeholder="Search this folder..."
              className="bg-transparent border-none outline-none text-[15px] text-white w-full placeholder:text-textSubtle font-medium"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                }}
                aria-label="Clear document search"
                className="text-zinc-400 hover:text-white mr-2.5 cursor-pointer p-1"
              >
                <iconify-icon icon="lucide:x" width="18" />
              </button>
            )}
          </div>
        </div>

        {/* ======================================================== */}
        {/* DIRECTORY BREADCRUMBS & NAVIGATION BAR */}
        {/* ======================================================== */}
        <div className="flex flex-wrap items-center justify-between gap-3 p-3.5 rounded-xl border border-[#232328] bg-[#0c0c0f]">
          <div className="flex items-center gap-2 flex-wrap text-[13.5px]">
            {/* Back button if inside a subfolder */}
            {currentPath.length > 0 && (
              <button
                type="button"
                onClick={() => navigate(path.slice(0, -1))}
                className="mr-1 px-3 py-1.5 rounded-lg bg-[#18181e] hover:bg-[#22222a] border border-[#2c2c34] text-zinc-200 hover:text-white text-[12px] font-bold flex items-center gap-1.5 transition-all shadow-sm active:scale-95 cursor-pointer"
                title="Go up one folder level"
              >
                <iconify-icon icon="lucide:arrow-left" width="14" />
                <span>Back</span>
              </button>
            )}

            {/* Root "Documents" segment */}
            <button
              type="button"
              onClick={() => navigate([])}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md transition-colors cursor-pointer ${
                currentPath.length === 0
                  ? 'font-bold text-white bg-white/10'
                  : 'font-semibold text-zinc-400 hover:text-white hover:bg-cardHover'
              }`}
            >
              <iconify-icon icon="lucide:hard-drive" width="15" className="text-zinc-400" />
              <span>Documents</span>
            </button>

            {/* Path segments */}
            {currentPath.map((segment, idx) => {
              const isLast = idx === currentPath.length - 1;
              return (
                <React.Fragment key={idx}>
                  <iconify-icon icon="lucide:chevron-right" width="14" className="text-zinc-400" />
                  <button
                    type="button"
                    onClick={() => navigate(path.slice(0, idx + 1))}
                    className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md transition-colors cursor-pointer ${
                      isLast
                        ? 'font-bold text-cyan-400 bg-cyan-500/10 border border-cyan-500/30'
                        : 'font-semibold text-zinc-400 hover:text-white hover:bg-cardHover'
                    }`}
                  >
                    <iconify-icon icon="lucide:folder-open" width="15" className="text-cyan-400" />
                    <span>{segment}</span>
                  </button>
                </React.Fragment>
              );
            })}
          </div>

          <div className="flex items-center gap-3 text-[12px] font-medium text-zinc-400">
            {activeFolder && <button type="button" onClick={() => openFolderAction('delete')}
              className="rounded-lg border border-red-500/25 px-2 py-1 text-red-300 hover:bg-red-500/10">Delete Folder</button>}
            {!searching && !folderPage.pending && !filePage.pending && !folderPage.error && !filePage.error &&
              <>Showing {currentFolders.length} folder{currentFolders.length !== 1 ? 's' : ''} • {currentFolderDocs.length} file{currentFolderDocs.length !== 1 ? 's' : ''}</>}
          </div>
        </div>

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

        {/* ======================================================== */}
        {/* FOLDERS GRID (Browse into folders by clicking) */}
        {/* ======================================================== */}
        {folderPage.error && <p role="alert" className="text-sm text-red-300">
          Could not load subfolders. <button type="button" className="underline" onClick={folderPage.refresh}>Retry</button>
        </p>}
        {!searching && (currentFolders.length > 0 || folderPage.page > 0) && (
          <section>
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-lg sm:text-xl font-bold text-white tracking-tight flex items-center gap-2.5">
                <iconify-icon icon="lucide:folder" width="20" className="text-zinc-400" />
                <span>
                  {currentPath.length === 0
                    ? 'Root Directories'
                    : `Subfolders in ${currentPath[currentPath.length - 1]}`}
                </span>
              </h2>
              <span className="text-[12.5px] font-medium text-zinc-400">
                Click any folder to navigate inside
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              {currentFolders.map((folder) => (
                <button
                  key={folder.id}
                  type="button"
                  onClick={() => navigate([...path, folder])}
                  className="bg-[#0e0e12] border border-[#232328] hover:border-zinc-500 hover:bg-[#141419] rounded-2xl p-5 cursor-pointer transition-all group shadow-sm flex flex-col justify-between active:scale-[0.98] relative overflow-hidden text-left w-full focus-visible:ring-2 focus-visible:ring-cyan-400 focus-visible:outline-none"
                >
                  {/* Subtle Accent Glow */}
                  <div
                    className="absolute top-0 right-0 w-24 h-24 rounded-full blur-2xl opacity-10 pointer-events-none group-hover:opacity-20 transition-opacity"
                    style={{ backgroundColor: folderColor }}
                  />

                  <div className="flex items-start justify-between mb-3">
                    <div
                      className="w-12 h-12 rounded-xl flex items-center justify-center border shadow-inner transition-transform group-hover:scale-105"
                      style={{
                        backgroundColor: `${folderColor}15`,
                        borderColor: `${folderColor}35`,
                        color: folderColor,
                      }}
                    >
                      <iconify-icon icon="lucide:folder" width="24" />
                    </div>
                  </div>

                  <div>
                    <h3 className="text-[15px] font-bold text-white group-hover:text-cyan-200 transition-colors mb-1 flex items-center justify-between">
                      <span>{folder.name}</span>
                      <iconify-icon
                        icon="lucide:chevron-right"
                        width="15"
                        className="text-textSubtle group-hover:translate-x-1 group-hover:text-white transition-all"
                      />
                    </h3>
                  </div>
                </button>
              ))}
            </div>
            <DirectoryPagination label="Folder pages" {...folderPage} />
          </section>
        )}

        {/* ======================================================== */}
        {/* FILES TABLE IN CURRENT DIRECTORY */}
        {/* ======================================================== */}
        <section>
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-lg sm:text-xl font-bold text-white tracking-tight flex items-center gap-2.5">
              <iconify-icon icon="lucide:file-text" width="20" className="text-zinc-400" />
              <span>
                {searchQuery
                  ? `Search Results for "${searchQuery}" (${currentFolderDocs.length})`
                  : currentPath.length === 0
                  ? `Files (${currentFolderDocs.length})`
                  : `Files in /${currentPath.join('/')} (${currentFolderDocs.length})`}
              </span>
            </h2>
            {currentPath.length > 0 && (
              <span className="text-[12px] font-mono text-zinc-400">
                Directory: /{currentPath.join('/')}
              </span>
            )}
          </div>

          {filePage.error && !searching ? (
            <p role="alert" className="rounded-xl border border-red-500/25 p-4 text-sm text-red-300">
              Could not load files. <button type="button" className="underline" onClick={filePage.refresh}>Retry</button>
            </p>
          ) : searching || filePage.pending ? (
            <p role="status" className="p-4 text-sm text-zinc-400">Loading documents…</p>
          ) : currentFolderDocs.length === 0 ? (
            searchQuery.trim() ? (
              <div className="bg-[#0b0b0e] border border-[#222228] rounded-2xl py-16 sm:py-20 px-6 sm:px-12 text-center flex flex-col items-center justify-center my-2 animate-in fade-in duration-200">
                <div className="w-16 h-16 rounded-2xl bg-[#1c1c20] border border-[#2e2e34] flex items-center justify-center text-zinc-400 mb-4 shadow-xl">
                  <iconify-icon icon="lucide:search-x" width="34" />
                </div>
                <h3 className="text-xl sm:text-xl font-bold text-white mb-2 tracking-tight">
                  No documents matching "{searchQuery}"
                </h3>
                <p className="text-[14.5px] sm:text-[15px] text-zinc-400 max-w-md mb-6 leading-relaxed">
                  We couldn't find any file with that name in this folder or search scope.
                </p>
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('');
                  }}
                  className="px-6 py-2.5 bg-cardHover hover:bg-[#27272a] text-zinc-100 hover:text-white border border-[#272730] hover:border-zinc-500 rounded-full text-sm font-bold transition-all shadow-md cursor-pointer active:scale-95"
                >
                  Clear Search
                </button>
              </div>
            ) : currentPath.length === 0 && currentFolders.length === 0 ? (
              <div className="bg-[#0b0b0e] border border-[#222228] rounded-2xl py-16 sm:py-20 px-6 sm:px-12 text-center flex flex-col items-center justify-center my-2 animate-in fade-in zoom-in-95 duration-200">
                <div className="w-16 h-16 rounded-3xl bg-gradient-to-b from-[#1c1c22] to-[#121216] border border-borderPanel flex items-center justify-center text-cyan-400 mb-4 shadow-xl">
                  <iconify-icon icon="lucide:folder-plus" width="34" />
                </div>
                <h3 className="text-xl sm:text-xl font-bold text-white mb-2 tracking-tight">
                  No documents in your library yet
                </h3>
                <p className="text-[14.5px] sm:text-[15px] text-zinc-400 max-w-md mb-6 leading-relaxed">
                  Upload your syllabus notes, tutorial problem sheets, exam papers, and course polycopiés to organize them across subjects.
                </p>
                <button
                  type="button"
                  onClick={() => setIsUploadModalOpen(true)}
                  className="px-6 py-3 bg-white hover:bg-zinc-200 text-black rounded-full text-[14px] font-bold transition-all shadow-md flex items-center gap-2 cursor-pointer active:scale-95"
                >
                  <iconify-icon icon="lucide:plus" width="16" />
                  <span>Upload Your First Document</span>
                </button>
              </div>
            ) : (
              <div className="bg-[#0b0b0e] border border-[#222228] rounded-2xl py-16 sm:py-20 px-6 sm:px-12 text-center flex flex-col items-center justify-center my-2 animate-in fade-in duration-200">
                <div className="w-16 h-16 rounded-2xl bg-[#16161c] border border-[#27272f] flex items-center justify-center text-zinc-300 mb-4 shadow-inner">
                  <iconify-icon icon="lucide:folder-open" width="34" />
                </div>
                <h3 className="text-xl sm:text-xl font-bold text-white mb-2 tracking-tight">
                  No files in this folder yet
                </h3>
                <p className="text-[14.5px] sm:text-[15px] text-zinc-400 max-w-md mb-6 leading-relaxed">
                  You can upload lecture notes, problem sets, or past exams directly into this directory.
                </p>
                <button
                  type="button"
                  onClick={() => setIsUploadModalOpen(true)}
                  className="px-6 py-2.5 bg-white text-black rounded-full text-[14px] font-bold hover:bg-zinc-200 transition-all shadow-md flex items-center gap-2 cursor-pointer active:scale-95"
                >
                  <iconify-icon icon="lucide:plus" width="16" />
                  <span>Upload File Here</span>
                </button>
              </div>
            )
          ) : (
            <div className="w-full flex flex-col bg-[#0b0b0e] border border-[#222228] rounded-2xl overflow-hidden shadow-sm">
              <div className="overflow-x-auto scrollbar-hide">
                <div className="min-w-[680px]">
                  {/* Table Header */}
                  <div className="grid grid-cols-[1fr_165px_115px_115px_145px] items-center gap-4 px-6 py-4 border-b border-[#202026] bg-[#08080a]">
                    <div className="text-[12.5px] font-bold text-zinc-400 tracking-wider uppercase">Name & Path</div>
                    <div className="text-[12.5px] font-bold text-zinc-400 tracking-wider uppercase">Subject</div>
                    <div className="text-[12.5px] font-bold text-zinc-400 tracking-wider uppercase">Format</div>
                    <div className="text-[12.5px] font-bold text-zinc-400 tracking-wider uppercase">Size</div>
                    <div className="text-[12.5px] font-bold text-zinc-400 tracking-wider uppercase">Date</div>
                  </div>

                  {/* Table Rows */}
                  <div className="flex flex-col divide-y divide-[#1c1c22]">
                    {currentFolderDocs.map((doc) => (
                      <button
                        key={doc.id}
                        type="button"
                        onClick={() => setSelectedDoc(doc)}
                        className="grid grid-cols-[1fr_165px_115px_115px_145px] items-center gap-4 px-6 py-[18px] hover:bg-[#131317] transition-colors cursor-pointer group w-full text-left focus-visible:ring-2 focus-visible:ring-cyan-400 focus-visible:outline-none"
                      >
                        <div className="flex items-center gap-4 min-w-0 pr-4">
                          <div
                            className="w-11 h-11 rounded-xl flex items-center justify-center shrink-0 border"
                            style={{
                              backgroundColor: `${doc.subjectColor}15`,
                              borderColor: `${doc.subjectColor}35`,
                              color: doc.subjectColor,
                            }}
                          >
                            <iconify-icon icon="lucide:file-text" width="21" />
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <span className="text-[15.5px] font-bold text-zinc-100 group-hover:text-white transition-colors truncate">
                                {doc.title}
                              </span>
                            </div>
                            <span className="text-[13px] font-mono text-zinc-400 block truncate mt-0.5">
                              {doc.fileName}
                            </span>
                          </div>
                        </div>

                        <div className="flex items-center gap-2.5">
                          <span
                            className="text-[13px] font-bold px-3 py-1 rounded-full border"
                            style={{
                              backgroundColor: `${doc.subjectColor}15`,
                              borderColor: `${doc.subjectColor}35`,
                              color: doc.subjectColor,
                            }}
                          >
                            {doc.subject}
                          </span>
                        </div>

                        <div>
                          <span className="px-3 py-1 rounded-lg bg-[#16161c] border border-borderPanel text-zinc-200 text-[12.5px] font-bold tracking-wide">
                            {doc.type}
                          </span>
                        </div>

                        <div className="text-[14px] font-medium text-zinc-300">{doc.size}</div>
                        <div className="text-[14px] font-medium text-zinc-300">{doc.date}</div>
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          )}
          {!searching && <DirectoryPagination label="File pages" {...filePage} />}
        </section>
      </div>

      {isUploadModalOpen && <UploadDocumentModal subjects={subjects} onClose={() => setIsUploadModalOpen(false)}
        onUpload={async (input, reservation, onReserved) => {
          await uploadDocument(browserSupabase(), folderId, input, reservation, onReserved);
          filePage.goTo(0);
          refreshUploads();
          onShowToast('Document uploaded.');
        }}
        onDiscard={async (reservation) => {
          const discarded = await discardPendingDocument(browserSupabase(), reservation.id);
          if (!discarded) onShowToast('The upload finished and is in your library.');
          refreshUploads();
        }} />}

      {selectedDoc && <DocumentDetailsModal document={selectedDoc} onClose={() => setSelectedDoc(null)}
        onDownload={() => downloadDocument(browserSupabase(), selectedDoc.storagePath, selectedDoc.fileName)}
        onDelete={async () => {
          await removeDocument(browserSupabase(), selectedDoc);
          refreshUploads();
          onShowToast('Document deleted.');
        }} />}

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
