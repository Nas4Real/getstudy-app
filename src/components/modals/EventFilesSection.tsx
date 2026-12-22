import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Download,
  File as FileIcon,
  FileSpreadsheet,
  FileText,
  Image as ImageIcon,
  Plus,
  Search,
  Undo2,
  X,
} from 'lucide-react';
import { browserSupabase } from '@/lib/supabase/client';
import {
  applyAttachmentDetach,
  applyAttachmentDirectAttach,
} from '@/lib/workspace/attachedFiles';
import {
  attachEventDocument,
  detachChapterDocument,
  detachEventDocument,
  downloadDocument,
  readAttachableLibraryDocuments,
  readEventDocuments,
  type AttachableLibraryCursor,
} from '@/lib/workspace/documents';
import { useWorkspace } from '../workspace/WorkspaceContext';
import { FOCUS_RING, NUMERAL_STYLE as LANDING_NUMERAL_STYLE, SANS_STYLE as LANDING_SANS_STYLE } from '../common/uiTokens';
import type { SessionAttachedFile } from '@/types';

interface EventFilesSectionProps {
  title?: string;
  variant?: 'session' | 'exam';
  eventId?: string;
  subjectId?: string;
  initialFiles?: SessionAttachedFile[];
  autoLoadDirect?: boolean;
  sectionRef?: React.RefObject<HTMLDivElement | null>;
  onReloadFiles?: () => Promise<SessionAttachedFile[]>;
  onFilesChange?: (files: SessionAttachedFile[]) => void;
}

function renderFileIcon(file: SessionAttachedFile) {
  const ext = file.fileName.split('.').at(-1)?.toLowerCase() ?? '';
  if (file.type === 'pdf') return <FileText className="w-[19px] h-[19px]" aria-hidden="true" />;
  if (file.type === 'image') return <ImageIcon className="w-[19px] h-[19px]" aria-hidden="true" />;
  if (['xlsx', 'xls', 'csv'].includes(ext)) return <FileSpreadsheet className="w-[19px] h-[19px]" aria-hidden="true" />;
  return <FileIcon className="w-[19px] h-[19px]" aria-hidden="true" />;
}

function getFileExt(file: SessionAttachedFile) {
  const ext = file.fileName.split('.').at(-1)?.toUpperCase();
  if (ext && ext.length <= 6) return ext;
  if (file.type === 'pdf') return 'PDF';
  if (file.type === 'image') return 'IMG';
  return 'FILE';
}

function getChapterLinks(file: SessionAttachedFile): { chapterId: string; chapterTitle?: string }[] {
  if (file.chapterLinks && file.chapterLinks.length > 0) return file.chapterLinks;
  if (file.chapterId) return [{ chapterId: file.chapterId }];
  return [];
}

function isDirectAttached(file: SessionAttachedFile): boolean {
  return file.directAttached ?? file.source !== 'chapter';
}

function docCanDetach(file: SessionAttachedFile): boolean {
  return isDirectAttached(file) || getChapterLinks(file).length > 0;
}

export const EventFilesSection: React.FC<EventFilesSectionProps> = ({
  title = 'Files',
  variant = 'session',
  eventId,
  subjectId,
  initialFiles,
  autoLoadDirect = true,
  sectionRef,
  onReloadFiles,
  onFilesChange,
}) => {
  const isExam = variant === 'exam';
  const { notify, invalidateCache } = useWorkspace();
  const [files, setFiles] = useState<SessionAttachedFile[]>(() => initialFiles ?? []);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [libraryDocs, setLibraryDocs] = useState<SessionAttachedFile[]>([]);
  const [nextCursor, setNextCursor] = useState<AttachableLibraryCursor | null>(null);
  const [loadingLibrary, setLoadingLibrary] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [pickerReloadTick, setPickerReloadTick] = useState(0);
  const [query, setQuery] = useState('');
  const [settledQuery, setSettledQuery] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmUnlinkId, setConfirmUnlinkId] = useState<string | null>(null);
  const [downloadingAll, setDownloadingAll] = useState(false);
  const [downloadedIds, setDownloadedIds] = useState<string[]>([]);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchSeqRef = useRef(0);
  const activeEventIdRef = useRef(eventId);
  useEffect(() => {
    activeEventIdRef.current = eventId;
  }, [eventId]);

  const [prevEventId, setPrevEventId] = useState(eventId);
  if (prevEventId !== eventId) {
    setPrevEventId(eventId);
    setPickerOpen(false);
    setLoadingLibrary(false);
    setLoadingMore(false);
    setQuery('');
    setSettledQuery('');
    setLibraryDocs([]);
    setNextCursor(null);
    setBusyId(null);
    setConfirmUnlinkId(null);
    setError('');
    setDownloadedIds([]);
  }

  useEffect(() => {
    searchSeqRef.current += 1;
  }, [eventId]);

  const [prevInitialFilesSync, setPrevInitialFilesSync] = useState<{
    initialFiles: SessionAttachedFile[] | undefined;
    autoLoadDirect: boolean;
  }>({ initialFiles, autoLoadDirect });
  if (prevInitialFilesSync.initialFiles !== initialFiles || prevInitialFilesSync.autoLoadDirect !== autoLoadDirect) {
    setPrevInitialFilesSync({ initialFiles, autoLoadDirect });
    if (initialFiles) {
      setFiles(initialFiles);
    } else if (!autoLoadDirect) {
      setFiles([]);
    }
  }

  useEffect(() => {
    if (!eventId || !autoLoadDirect) return;
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      setLoading(true);
      setError('');
      void readEventDocuments(browserSupabase(), eventId)
        .then((loaded) => {
          if (!active) return;
          setFiles(loaded);
        })
        .catch((cause: unknown) => {
          if (!active) return;
          setError(cause instanceof Error ? cause.message : 'Could not load attached files.');
        })
        .finally(() => {
          if (active) setLoading(false);
        });
    });
    return () => {
      active = false;
    };
  }, [eventId, autoLoadDirect]);

  useEffect(() => {
    if (query === settledQuery) return;
    const timer = window.setTimeout(() => setSettledQuery(query), 180);
    return () => window.clearTimeout(timer);
  }, [query, settledQuery]);

  useEffect(() => {
    let active = true;
    if (!pickerOpen) {
      searchSeqRef.current += 1;
      queueMicrotask(() => {
        if (!active) return;
        setLoadingLibrary(false);
        setLoadingMore(false);
      });
      return () => {
        active = false;
      };
    }
    const seq = ++searchSeqRef.current;
    queueMicrotask(() => {
      if (!active || searchSeqRef.current !== seq) return;
      setLoadingLibrary(true);
      setLoadingMore(false);
      setError('');
      void readAttachableLibraryDocuments(browserSupabase(), {
        eventId,
        preferredSubjectId: subjectId,
        search: settledQuery,
        pageSize: 25,
      })
        .then((page) => {
          if (!active || searchSeqRef.current !== seq) return;
          setLibraryDocs(page.items);
          setNextCursor(page.nextCursor);
        })
        .catch((cause: unknown) => {
          if (!active || searchSeqRef.current !== seq) return;
          setError(cause instanceof Error ? cause.message : 'Could not load your documents.');
        })
        .finally(() => {
          if (active && searchSeqRef.current === seq) setLoadingLibrary(false);
        });
    });
    return () => {
      active = false;
    };
  }, [pickerOpen, eventId, subjectId, settledQuery, pickerReloadTick]);

  useEffect(() => {
    if (pickerOpen) {
      requestAnimationFrame(() => searchInputRef.current?.focus());
    }
  }, [pickerOpen]);

  const directAttachedIds = useMemo(
    () => new Set(files.filter((item) => isDirectAttached(item)).map((item) => item.id)),
    [files],
  );
  const allDownloaded = files.length > 0 && files.every((f) => downloadedIds.includes(f.id));

  const availableDocs = useMemo(
    () => libraryDocs.filter((doc) => !directAttachedIds.has(doc.id)),
    [libraryDocs, directAttachedIds],
  );

  async function loadMoreLibraryDocs() {
    if (!nextCursor || loadingMore || loadingLibrary) return;
    const seq = ++searchSeqRef.current;
    setLoadingMore(true);
    setError('');
    try {
      const page = await readAttachableLibraryDocuments(browserSupabase(), {
        eventId,
        preferredSubjectId: subjectId,
        search: settledQuery,
        pageSize: 25,
        cursor: nextCursor,
      });
      if (searchSeqRef.current !== seq) return;
      setLibraryDocs((prev) => {
        const seen = new Set(prev.map((item) => item.id));
        return [...prev, ...page.items.filter((item) => !seen.has(item.id))];
      });
      setNextCursor(page.nextCursor);
    } catch (cause) {
      if (searchSeqRef.current === seq) {
        setError(cause instanceof Error ? cause.message : 'Could not load more documents.');
      }
    } finally {
      if (searchSeqRef.current === seq) setLoadingMore(false);
    }
  }

  async function syncAuthoritativeFiles(targetEventId: string, fallback: SessionAttachedFile[]) {
    try {
      const reloaded = onReloadFiles
        ? await onReloadFiles()
        : autoLoadDirect
          ? await readEventDocuments(browserSupabase(), targetEventId)
          : fallback;
      if (activeEventIdRef.current === targetEventId) {
        setFiles(reloaded);
      }
      onFilesChange?.(reloaded);
    } catch {
      if (activeEventIdRef.current === targetEventId) {
        setFiles(fallback);
      }
      onFilesChange?.(fallback);
    }
  }

  async function handleAttach(doc: SessionAttachedFile) {
    const targetEventId = eventId;
    if (!targetEventId || busyId) return;
    setBusyId(doc.id);
    setError('');
    try {
      await attachEventDocument(browserSupabase(), targetEventId, doc.id);
      const optimistic = applyAttachmentDirectAttach(files, doc);
      invalidateCache(['dashboard:', 'calendar:']);
      await syncAuthoritativeFiles(targetEventId, optimistic);
      if (activeEventIdRef.current === targetEventId) {
        setLibraryDocs((prev) => prev.filter((item) => item.id !== doc.id));
      }
      notify('File attached.');
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : 'Could not attach file.';
      if (activeEventIdRef.current === targetEventId) {
        setError(msg);
      }
      notify(msg);
    } finally {
      if (activeEventIdRef.current === targetEventId) {
        setBusyId(null);
      }
    }
  }

  async function handleDetachDirect(doc: SessionAttachedFile) {
    const targetEventId = eventId;
    if (!targetEventId || busyId) return;
    setBusyId(doc.id);
    setError('');
    try {
      await detachEventDocument(browserSupabase(), targetEventId, doc.id);
      const chapterLinks = getChapterLinks(doc);
      const optimistic = applyAttachmentDetach(files, doc.id, { kind: 'direct' });
      invalidateCache(['dashboard:', 'calendar:', 'subjects:']);
      await syncAuthoritativeFiles(targetEventId, optimistic);
      if (activeEventIdRef.current === targetEventId && pickerOpen) {
        setPickerReloadTick((n) => n + 1);
      }
      notify(
        chapterLinks.length > 0
          ? 'Detached direct link (file remains linked via chapter).'
          : 'File detached.',
      );
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : 'Could not detach file.';
      if (activeEventIdRef.current === targetEventId) {
        setError(msg);
      }
      notify(msg);
    } finally {
      if (activeEventIdRef.current === targetEventId) {
        setBusyId(null);
      }
    }
  }

  async function handleUnlinkChapter(doc: SessionAttachedFile, chapterId: string) {
    const targetEventId = eventId;
    if (!targetEventId || busyId) return;
    setBusyId(doc.id);
    setError('');
    setConfirmUnlinkId(null);
    try {
      await detachChapterDocument(browserSupabase(), chapterId, doc.id);
      const optimistic = applyAttachmentDetach(files, doc.id, { kind: 'chapter', chapterId });
      const stillPresent = optimistic.some((item) => item.id === doc.id);
      invalidateCache(['dashboard:', 'calendar:', 'subjects:']);
      await syncAuthoritativeFiles(targetEventId, optimistic);
      notify(
        stillPresent
          ? 'Unlinked from chapter (file remains linked through another source).'
          : 'File unlinked from chapter.',
      );
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : 'Could not unlink file from chapter.';
      if (activeEventIdRef.current === targetEventId) {
        setError(msg);
      }
      notify(msg);
    } finally {
      if (activeEventIdRef.current === targetEventId) {
        setBusyId(null);
      }
    }
  }

  async function handleDownload(doc: SessionAttachedFile) {
    if (busyId) return;
    setBusyId(doc.id);
    setError('');
    try {
      await downloadDocument(browserSupabase(), doc.storagePath, doc.fileName);
      setDownloadedIds((prev) => (prev.includes(doc.id) ? prev : [...prev, doc.id]));
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : 'Could not download file.';
      setError(msg);
      notify(msg);
    } finally {
      setBusyId(null);
    }
  }

  async function handleDownloadAll() {
    if (downloadingAll || !files.length) return;
    setDownloadingAll(true);
    setError('');
    try {
      for (const file of files) {
        await downloadDocument(browserSupabase(), file.storagePath, file.fileName);
      }
      setDownloadedIds(files.map((f) => f.id));
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : 'Could not download all files.';
      setError(msg);
      notify(msg);
    } finally {
      setDownloadingAll(false);
    }
  }

  const isSearching = loadingLibrary || query !== settledQuery;

  return (
    <div
      ref={sectionRef}
      className={`pt-5 border-t ${isExam ? 'border-white/[0.1]' : 'border-white/[0.06]'} flex flex-col gap-2.5`}
    >
      <div className="flex items-center justify-between gap-2">
        <h3
          className={
            isExam
              ? 'text-[18px] sm:text-[19px] font-extrabold text-white tracking-[-0.02em]'
              : 'text-[20px] sm:text-[21px] font-extrabold text-white tracking-[-0.02em] leading-tight'
          }
        >
          {title}
        </h3>

        <div className="flex items-center gap-2">
          {files.length > 1 && (
            <button
              type="button"
              disabled={downloadingAll}
              onClick={() => void handleDownloadAll()}
              className={`px-2.5 py-1 rounded-lg text-[13.5px] font-semibold transition-colors cursor-pointer disabled:opacity-50 ${FOCUS_RING} ${
                allDownloaded
                  ? 'text-emerald-400'
                  : isExam
                    ? 'text-white/75 hover:text-white hover:bg-white/[0.06]'
                    : 'text-zinc-300 hover:text-white hover:bg-white/[0.06]'
              }`}
            >
              {downloadingAll
                ? 'Saving…'
                : allDownloaded
                  ? 'All saved'
                  : `Download all (${files.length})`}
            </button>
          )}

          {eventId && (
            pickerOpen ? (
              <button
                type="button"
                onClick={() => {
                  setPickerOpen(false);
                  setQuery('');
                  setSettledQuery('');
                }}
                aria-label="Close file picker"
                className={`w-8 h-8 rounded-full bg-red-500/[0.12] border border-red-500/30 text-red-400 hover:bg-red-500/20 hover:border-red-400/50 hover:text-red-300 flex items-center justify-center transition-colors cursor-pointer shrink-0 ${FOCUS_RING}`}
              >
                <Undo2 className="w-4 h-4" aria-hidden="true" />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setPickerOpen(true)}
                className={`inline-flex items-center gap-1.5 h-8 px-2.5 -mr-2 rounded-lg ${
                  isExam ? 'text-white/75' : 'text-zinc-300'
                } hover:text-white hover:bg-white/[0.06] text-[14px] font-semibold transition-colors cursor-pointer ${FOCUS_RING}`}
              >
                <Plus className="w-4 h-4" aria-hidden="true" />
                <span>Attach</span>
              </button>
            )
          )}
        </div>
      </div>

      {error && (
        <p role="alert" className="text-[13px] text-rose-300">
          {error}
        </p>
      )}

      {pickerOpen && (
        <div className="rounded-xl bg-[#000000] border border-white/[0.1] overflow-hidden flex flex-col">
          <div className="px-3.5 py-2.5 border-b border-white/[0.08] flex items-center gap-2.5">
            <Search className="w-4 h-4 text-zinc-500 shrink-0" aria-hidden="true" />
            <input
              ref={searchInputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search your documents to attach..."
              aria-label="Search library documents"
              className="flex-1 bg-transparent text-[14.5px] text-white placeholder:text-zinc-500 focus:outline-none min-w-0"
            />
          </div>
          <div className="max-h-56 overflow-y-auto divide-y divide-white/[0.06]">
            {isSearching ? (
              <p role="status" className="px-4 py-3 text-[14px] text-zinc-400">
                {settledQuery.trim() ? 'Searching documents…' : 'Loading documents…'}
              </p>
            ) : availableDocs.length === 0 && !nextCursor ? (
              <p className="px-4 py-3 text-[14px] text-zinc-400">
                {settledQuery.trim()
                  ? 'No matching documents found in your library.'
                  : 'No additional documents available to attach.'}
              </p>
            ) : (
              <>
                {availableDocs.map((doc) => (
                  <button
                    key={doc.id}
                    type="button"
                    disabled={busyId === doc.id}
                    onClick={() => void handleAttach(doc)}
                    className="w-full px-3.5 py-2.5 flex items-center justify-between gap-3 text-left hover:bg-white/[0.04] transition-colors cursor-pointer disabled:opacity-50"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="w-9 h-9 rounded-lg bg-[#060609] border border-white/[0.08] flex items-center justify-center text-zinc-200 shrink-0">
                        {renderFileIcon(doc)}
                      </div>
                      <div className="min-w-0">
                        <p className="text-[14.5px] font-bold text-white truncate">{doc.title}</p>
                        <p
                          style={LANDING_NUMERAL_STYLE}
                          className="text-[12.5px] text-zinc-400 truncate tabular-nums"
                        >
                          {doc.size} · {getFileExt(doc)}
                        </p>
                      </div>
                    </div>
                    <span className="text-[13px] font-bold text-sky-400 shrink-0">
                      {busyId === doc.id ? 'Attaching…' : 'Attach'}
                    </span>
                  </button>
                ))}
                {nextCursor && (
                  <div className="px-3.5 py-2 flex justify-center">
                    <button
                      type="button"
                      disabled={loadingMore}
                      onClick={() => void loadMoreLibraryDocs()}
                      className={`px-3 py-1.5 rounded-lg text-[13px] font-semibold text-zinc-300 hover:text-white hover:bg-white/[0.06] transition-colors cursor-pointer disabled:opacity-50 ${FOCUS_RING}`}
                    >
                      {loadingMore ? 'Loading more…' : 'Load more documents'}
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {loading ? (
        <div className="py-2 text-[15px] text-zinc-400">Loading files…</div>
      ) : files.length > 0 ? (
        <div className={`divide-y ${isExam ? 'divide-white/[0.08]' : 'divide-white/[0.06]'}`}>
          {files.map((file) => {
            const isDownloaded = downloadedIds.includes(file.id);
            const direct = isDirectAttached(file);
            const chapterLinks = getChapterLinks(file);
            const primaryChapter = chapterLinks[0];
            const isConfirmingChapterUnlink = confirmUnlinkId === file.id && !direct && Boolean(primaryChapter);

            const sourceBadge =
              direct && chapterLinks.length > 0
                ? 'Direct · Chapter'
                : !direct && chapterLinks.length > 1
                  ? `${chapterLinks.length} Chapters`
                  : !direct && chapterLinks.length === 1
                    ? 'Chapter'
                    : null;

            return (
              <div
                key={file.id}
                className="group py-3.5 first:pt-1.5 last:pb-0.5 flex flex-col gap-2"
              >
                <div className="flex items-center justify-between gap-4">
                  <div className="flex items-center gap-3.5 min-w-0">
                    <div
                      className={`w-11 h-11 rounded-xl bg-[#000000] border flex items-center justify-center shrink-0 ${
                        isExam ? 'border-white/[0.1] text-white/85' : 'border-white/[0.08] text-zinc-200'
                      }`}
                    >
                      {renderFileIcon(file)}
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 min-w-0">
                        <div
                          style={LANDING_SANS_STYLE}
                          className={`${
                            isExam ? 'text-[15.5px]' : 'text-[16px]'
                          } font-bold text-white tracking-[-0.01em] truncate`}
                        >
                          {file.title}
                        </div>
                        {sourceBadge && (
                          <span className="text-[11px] font-semibold px-1.5 py-0.5 rounded bg-white/[0.06] text-zinc-400 shrink-0">
                            {sourceBadge}
                          </span>
                        )}
                      </div>
                      <div
                        style={LANDING_NUMERAL_STYLE}
                        className={`${
                          isExam ? 'text-[13px] text-white/55' : 'text-[13.5px] text-zinc-400'
                        } font-medium tabular-nums tracking-[0.01em] mt-0.5`}
                      >
                        {file.size} · {getFileExt(file)}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      disabled={busyId === file.id}
                      onClick={() => void handleDownload(file)}
                      aria-label={`Download ${file.title}`}
                      className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-[13.5px] font-semibold border transition-colors cursor-pointer shrink-0 disabled:opacity-50 ${FOCUS_RING} ${
                        isDownloaded
                          ? 'text-emerald-400 bg-emerald-500/12 border-emerald-500/30'
                          : isExam
                            ? 'text-white/85 bg-[#000000] border-white/[0.14] hover:text-white hover:bg-white/[0.06] hover:border-white/25'
                            : 'text-zinc-200 bg-[#000000] border-white/[0.1] hover:text-white hover:bg-white/[0.05] hover:border-white/[0.2]'
                      }`}
                    >
                      {isDownloaded ? (
                        <Check className="w-[15px] h-[15px]" aria-hidden="true" />
                      ) : (
                        <Download className="w-[15px] h-[15px]" aria-hidden="true" />
                      )}
                      <span>{isDownloaded ? 'Saved' : 'Download'}</span>
                    </button>

                    {eventId && docCanDetach(file) && (
                      <button
                        type="button"
                        disabled={busyId === file.id}
                        onClick={() => {
                          if (direct) {
                            void handleDetachDirect(file);
                          } else if (primaryChapter) {
                            setConfirmUnlinkId(isConfirmingChapterUnlink ? null : file.id);
                          }
                        }}
                        aria-label={
                          direct
                            ? `Detach ${file.title}`
                            : `Unlink ${file.title} from chapter`
                        }
                        title={
                          direct && chapterLinks.length > 0
                            ? 'Detach direct link (keeps chapter link)'
                            : direct
                              ? 'Detach from event'
                              : 'Unlink from chapter (affects all exams using this chapter)'
                        }
                        className={`w-7 h-7 -mr-1 rounded-lg text-zinc-500 hover:text-white hover:bg-white/[0.08] flex items-center justify-center opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity cursor-pointer disabled:opacity-40 shrink-0 ${FOCUS_RING}`}
                      >
                        <X className="w-[15px] h-[15px]" aria-hidden="true" />
                      </button>
                    )}
                  </div>
                </div>

                {isConfirmingChapterUnlink && primaryChapter && (
                  <div className="rounded-xl bg-amber-500/[0.08] border border-amber-500/25 px-3.5 py-2 flex items-center justify-between gap-3 text-[12.5px] text-amber-200">
                    <span>
                      Unlink from {primaryChapter.chapterTitle ? `"${primaryChapter.chapterTitle}"` : 'this chapter'}? This also removes it from other exams testing this chapter.
                    </span>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => setConfirmUnlinkId(null)}
                        className={`px-2.5 py-1 rounded-lg text-zinc-300 hover:text-white hover:bg-white/[0.08] font-semibold cursor-pointer ${FOCUS_RING}`}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={busyId === file.id}
                        onClick={() => void handleUnlinkChapter(file, primaryChapter.chapterId)}
                        className={`px-2.5 py-1 rounded-lg bg-red-500/20 border border-red-500/40 text-red-300 hover:bg-red-500/30 font-bold cursor-pointer disabled:opacity-50 ${FOCUS_RING}`}
                      >
                        Unlink
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <div className="py-2 text-[15px] text-zinc-400 leading-relaxed">
          No files attached yet.
        </div>
      )}
    </div>
  );
};
