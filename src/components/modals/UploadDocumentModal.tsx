import React, { useState, useRef, useEffect, memo } from 'react';
import {
  X,
  Upload,
  FileText,
  Tag,
  ChevronDown,
  Check,
  Loader2,
  Plus,
} from 'lucide-react';
import { Dialog } from '../common/Dialog';
import { AiAssistantInlineHint } from './AiAssistantInlineHint';
import { FOCUS_RING, NUMERAL_STYLE as LANDING_NUMERAL_STYLE, SANS_STYLE as LANDING_SANS_STYLE } from '../common/uiTokens';
import { browserSupabase } from '@/lib/supabase/client';
import {
  computeBlobSha256Hex,
  documentCategories,
  fileSizeLabel,
  findOwnerDocumentBySha256,
  retryDocumentIndex,
  verifyOwnerDocumentStillAttachable,
  type DocumentCategory,
  type DocumentReservation,
  type DocumentUploadData,
  type OwnerDocumentDuplicateMatch,
} from '@/lib/workspace/documents';
import {
  createSequentialHashRunner,
  describeDuplicateIndexStatus,
} from '@/lib/workspace/documentDedup';
import type { SubjectRow } from '@/lib/workspace/data';

interface UploadDocumentModalProps {
  subjects: SubjectRow[];
  onClose: () => void;
  onUpload: (input: DocumentUploadData, reservation: DocumentReservation | undefined,
    onReserved: (value: DocumentReservation) => void) => Promise<void>;
  onDiscard: (reservation: DocumentReservation) => Promise<void>;
  onAttachExisting?: (doc: { readonly id: string; readonly title: string }) => void;
}

interface QueuedFileItem {
  id: string;
  title: string;
  fileName: string;
  fileSize: string;
  category: DocumentUploadData['category'];
  file: File;
  contentSha256?: string | null;
  checkingDuplicate?: boolean;
  revalidatingAttach?: boolean;
  duplicateMatch?: OwnerDocumentDuplicateMatch | null;
  reservation?: DocumentReservation;
}

const CATEGORIES = Object.keys(documentCategories) as DocumentCategory[];

const formatDefaultTitleFromFileName = (fileName: string): string => {
  const withoutExt = fileName.replace(/\.[^/.]+$/, '');
  const cleaned = withoutExt.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned || fileName;
};

const guessCategory = (fileName: string): DocumentUploadData['category'] => {
  const lower = fileName.toLowerCase();
  if (/emploi[\s_-]*du[\s_-]*temps|timetable|schedule|planning|horaire|calendrier|edt\b/.test(lower)) {
    return 'schedule';
  }
  if (
    /summary|summar|resum|résum|fiche|synthese|synthèse|recap|cheat|formul/.test(lower)
  ) {
    return 'summary';
  }
  if (/exam|concours|partiel|midterm|final|annale|bac|\bds\b/.test(lower)) {
    return 'past_exam';
  }
  if (
    /\btd\b|\btp\b|devoir|serie|série|exercice|exercise|problem|sheet|lab|corrig/.test(lower)
  ) {
    return 'problem_set';
  }
  if (/cours|course|chapitre|chapter|lecture|poly|note|slide/.test(lower)) {
    return 'course_notes';
  }
  return 'summary';
};

const UploadDocumentModalComponent: React.FC<UploadDocumentModalProps> = ({
  onClose, onUpload, subjects, onDiscard, onAttachExisting,
}) => {
  const [queuedFiles, setQueuedFiles] = useState<QueuedFileItem[]>([]);
  const [queueError, setQueueError] = useState('');
  const [editingCategoryId, setEditingCategoryId] = useState<string | null>(null);
  const [selectedSubjectId, setSelectedSubjectId] = useState<string>('');
  const [isDragging, setIsDragging] = useState(false);
  const [subjectMenuOpen, setSubjectMenuOpen] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [isRevalidating, setIsRevalidating] = useState(false);
  const busy = useRef(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const subjectRef = useRef<HTMLDivElement>(null);
  const activeItemIdsRef = useRef<Set<string>>(new Set());
  const hashRunnerRef = useRef(createSequentialHashRunner());

  useEffect(() => {
    const runner = createSequentialHashRunner();
    hashRunnerRef.current = runner;
    const ids = activeItemIdsRef.current;
    return () => {
      ids.clear();
      runner.dispose();
    };
  }, []);

  useEffect(() => {
    if (!subjectMenuOpen) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (subjectRef.current && !subjectRef.current.contains(e.target as Node)) {
        setSubjectMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [subjectMenuOpen]);

  const appendFiles = (fileList: FileList | File[]) => {
    if (busy.current) return;
    const incoming = Array.from(fileList);
    if (incoming.length === 0) return;

    const newItems: QueuedFileItem[] = incoming.map((file, idx) => ({
      id: `qf-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
      title: formatDefaultTitleFromFileName(file.name),
      file, fileName: file.name,
      fileSize: fileSizeLabel(file.size),
      category: guessCategory(file.name),
      checkingDuplicate: true,
    }));

    for (const item of newItems) {
      activeItemIdsRef.current.add(item.id);
    }
    setQueuedFiles((prev) => [...prev, ...newItems]);
    setQueueError('');

    // Bounded sequential SHA-256 preflight (1 file in memory at a time; fails open on error).
    for (const item of newItems) {
      void hashRunnerRef.current.enqueue({
        isCancelled: () => !activeItemIdsRef.current.has(item.id),
        run: async () => {
          let sha256: string | null = null;
          let match: OwnerDocumentDuplicateMatch | null = null;
          try {
            sha256 = await computeBlobSha256Hex(item.file);
            if (!activeItemIdsRef.current.has(item.id)) return;
            match = sha256
              ? await findOwnerDocumentBySha256(browserSupabase(), sha256).catch(() => null)
              : null;
          } catch {
            match = null;
          } finally {
            if (activeItemIdsRef.current.has(item.id)) {
              setQueuedFiles((prev) =>
                prev.map((entry) =>
                  entry.id === item.id
                    ? { ...entry, contentSha256: sha256, duplicateMatch: match, checkingDuplicate: false }
                    : entry,
                ),
              );
            }
          }
        },
      });
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      appendFiles(e.target.files);
      e.target.value = '';
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLElement>) => {
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      appendFiles(e.dataTransfer.files);
    }
  };

  const handleTitleChange = (id: string, nextTitle: string) => {
    setQueuedFiles((prev) =>
      prev.map((item) => (item.id === id ? { ...item, title: nextTitle } : item))
    );
    if (queueError) setQueueError('');
  };

  const handleCategoryChange = (id: string, nextCategory: DocumentUploadData['category']) => {
    setQueuedFiles((prev) =>
      prev.map((item) =>
        item.id === id
          ? { ...item, category: nextCategory }
          : item
      )
    );
    setEditingCategoryId(null);
  };

  const currentSubject = subjects.find(s => s.id === selectedSubjectId);
  const reserved = queuedFiles.some(item => item.reservation);

  async function handleRemoveFile(id: string) {
    if (busy.current) return;
    const item = queuedFiles.find(entry => entry.id === id);
    busy.current = true;
    setIsUploading(true);
    try {
      if (item?.reservation) await onDiscard(item.reservation);
      activeItemIdsRef.current.delete(id);
      setQueuedFiles(prev => prev.filter(entry => entry.id !== id));
      setQueueError('');
    } catch {
      setQueueError('Could not discard the pending upload. Try again.');
    } finally {
      busy.current = false;
      setIsUploading(false);
    }
  }

  async function handleClose() {
    if (busy.current) return;
    if (reserved) {
      busy.current = true;
      try {
        for (const item of queuedFiles) {
          if (item.reservation) await onDiscard(item.reservation);
        }
      } catch {
        setQueueError('Could not discard the pending upload. Try again.');
        return;
      } finally {
        busy.current = false;
      }
    }
    onClose();
  }

  async function handleAttachExisting(item: QueuedFileItem) {
    if (busy.current || reserved || !onAttachExisting || !item.duplicateMatch || item.reservation) return;
    busy.current = true;
    setIsRevalidating(true);
    setQueueError('');
    setQueuedFiles((prev) =>
      prev.map((entry) => (entry.id === item.id ? { ...entry, revalidatingAttach: true } : entry)),
    );
    try {
      const client = browserSupabase();
      const checkRes = await verifyOwnerDocumentStillAttachable(
        client,
        item.duplicateMatch,
        item.contentSha256,
      );
      if (!activeItemIdsRef.current.has(item.id)) return;
      if (!checkRes.attachable) {
        setQueuedFiles((prev) =>
          prev.map((entry) =>
            entry.id === item.id
              ? { ...entry, duplicateMatch: checkRes.refreshed, revalidatingAttach: false }
              : entry,
          ),
        );
        setQueueError(
          checkRes.refreshed
            ? 'That existing document changed. Review its updated status or upload this file.'
            : 'That existing document is no longer available. You can upload this file now.',
        );
        return;
      }

      if (checkRes.refreshed.indexStatus === 'failed' && checkRes.refreshed.canRetry) {
        const retryRes = await retryDocumentIndex(client, checkRes.refreshed.documentId);
        if (!activeItemIdsRef.current.has(item.id)) return;
        if (
          !retryRes.ok &&
          retryRes.error !== 'already_ready' &&
          retryRes.error !== 'already_queued'
        ) {
          setQueuedFiles((prev) =>
            prev.map((entry) =>
              entry.id === item.id ? { ...entry, revalidatingAttach: false } : entry,
            ),
          );
          setQueueError(
            retryRes.error === 'retry_limit_reached'
              ? 'Indexing retry limit reached for that document. You can upload a fresh copy instead.'
              : 'Could not restart indexing for that document. You can upload a fresh copy instead.',
          );
          return;
        }
      }

      activeItemIdsRef.current.delete(item.id);
      setQueuedFiles((prev) => prev.filter((entry) => entry.id !== item.id));
      onAttachExisting({
        id: checkRes.refreshed.documentId,
        title: checkRes.refreshed.title,
      });
    } catch (cause) {
      if (activeItemIdsRef.current.has(item.id)) {
        setQueuedFiles((prev) =>
          prev.map((entry) => (entry.id === item.id ? { ...entry, revalidatingAttach: false } : entry)),
        );
        setQueueError(
          cause instanceof Error
            ? cause.message
            : 'Could not attach the existing document. You can upload this file instead.',
        );
      }
    } finally {
      busy.current = false;
      setIsRevalidating(false);
    }
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (busy.current || !queuedFiles.length) return;
    busy.current = true;
    setIsUploading(true);
    setQueueError('');
    setSubjectMenuOpen(false);
    setEditingCategoryId(null);
    try {
      // Remove only published files. On failure retry with the original reservation.
      for (const item of queuedFiles) {
        await onUpload({
          file: item.file,
          title: item.title.trim() || formatDefaultTitleFromFileName(item.file.name),
          category: item.category,
          subjectId: currentSubject?.id ?? null,
          contentSha256: item.contentSha256,
        }, item.reservation, reservation => {
          setQueuedFiles(prev => prev.map(entry => entry.id === item.id ? { ...entry, reservation } : entry));
        });
        activeItemIdsRef.current.delete(item.id);
        setQueuedFiles(prev => prev.filter(entry => entry.id !== item.id));
      }
      onClose();
    } catch (cause) {
      setQueueError(cause instanceof Error ? cause.message : 'Could not finish uploading. Try again.');
    } finally {
      busy.current = false;
      setIsUploading(false);
    }
  }

  return (
    <Dialog
      label="Upload Documents"
      onClose={() => {
        if (subjectMenuOpen) {
          setSubjectMenuOpen(false);
        } else if (editingCategoryId) {
          setEditingCategoryId(null);
        } else {
          handleClose();
        }
      }}
    >
      <div
        style={LANDING_SANS_STYLE}
        className="fixed inset-0 z-[120] flex items-center justify-center p-4 bg-black/85"
        onClick={handleClose}
      >
        <section
          tabIndex={-1}
          data-autofocus
          onClick={(e) => e.stopPropagation()}
          onDragOver={(e) => {
            e.preventDefault();
            if (!isDragging) setIsDragging(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node)) {
              setIsDragging(false);
            }
          }}
          onDrop={handleDrop}
          className={`relative w-full max-w-[580px] rounded-2xl bg-[#050507] border transition-colors flex flex-col outline-none focus:outline-none focus-visible:outline-none ${
            isDragging ? 'border-white/45' : 'border-white/[0.14]'
          }`}
        >
          <form inert={isUploading} onSubmit={handleSubmit} noValidate className="flex flex-col">
            {/* Hidden Multi-File Input */}
            <input
              id="doc-file-input"
              type="file"
              multiple
              ref={fileInputRef}
              onChange={handleFileChange}
              className="hidden"
              accept=".pdf,.docx,.doc,.txt,.tex,.png,.jpg,.jpeg"
            />

            {/* 1. Solid #000000 Framed Header */}
            <div className="px-6 py-4 bg-[#000000] border-b border-white/[0.1] rounded-t-2xl flex items-center justify-between gap-3">
              <div className="flex items-baseline gap-2.5 min-w-0">
                <h2 className="text-[19px] sm:text-[20px] font-extrabold text-white tracking-[-0.025em] leading-none">
                  Upload files
                </h2>
                {queuedFiles.length > 0 && (
                  <span
                    style={LANDING_NUMERAL_STYLE}
                    className="text-[13px] font-semibold text-white/55 tabular-nums"
                  >
                    {queuedFiles.length} {queuedFiles.length === 1 ? 'file' : 'files'}
                  </span>
                )}
              </div>

              <button
                type="button"
                onClick={handleClose}
                aria-label="Close upload popup"
                title="Close (Esc)"
                className={`w-8 h-8 -mr-1 rounded-full text-white/65 hover:text-white hover:bg-white/[0.08] flex items-center justify-center transition-colors cursor-pointer shrink-0 ${FOCUS_RING}`}
              >
                <X className="w-[18px] h-[18px]" aria-hidden="true" />
              </button>
            </div>

            {/* 2. File Queue & Bulk Dropzone */}
            <div className="px-6 py-5 flex flex-col gap-3.5">
              {queuedFiles.length === 0 ? (
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  aria-label="Select one or more files to upload"
                  className={`w-full rounded-xl border border-dashed bg-[#000000] px-5 py-9 flex flex-col items-center justify-center text-center cursor-pointer transition-colors group ${FOCUS_RING} ${
                    isDragging
                      ? 'border-white/50 bg-white/[0.04]'
                      : 'border-white/[0.18] hover:border-white/35'
                  }`}
                >
                  <Upload
                    className="w-6 h-6 text-white/60 group-hover:text-white transition-colors mb-2.5"
                    aria-hidden="true"
                  />
                  <span className="text-[15px] font-bold text-white">
                    Drop files here or click to browse
                  </span>
                  <span
                    style={LANDING_NUMERAL_STYLE}
                    className="text-[13px] text-white/55 mt-1"
                  >
                    Upload one or multiple files · PDF, DOCX, LaTeX, images
                  </span>
                </button>
              ) : (
                <>
                  {/* Scrollable Multi-File Queue */}
                  <div className="max-h-[270px] overflow-y-auto overscroll-contain scrollbar-hide rounded-xl border border-white/[0.12] bg-[#000000] divide-y divide-white/[0.08]">
                    {queuedFiles.map((item) => {
                      const isEditingCat = editingCategoryId === item.id;
                      return (
                        <div key={item.id} className="px-4 py-3.5 flex flex-col gap-2.5">
                          <div className="flex flex-col sm:flex-row sm:items-start gap-2.5 sm:gap-3">
                            <div className="flex items-start gap-3 flex-1 min-w-0">
                              <FileText
                                className="w-[18px] h-[18px] text-white/55 shrink-0 mt-1"
                                aria-hidden="true"
                              />

                              <div className="flex-1 min-w-0">
                                <input
                                  type="text"
                                  value={item.title} maxLength={240} disabled={Boolean(item.reservation)}
                                  aria-label={`Title for ${item.fileName}`}
                                  onChange={(e) => handleTitleChange(item.id, e.target.value)}
                                  placeholder={formatDefaultTitleFromFileName(item.fileName)}
                                  className="w-full bg-transparent text-[15.5px] font-bold text-white placeholder:text-white/45 outline-none tracking-[-0.015em] caret-white"
                                />
                                <span
                                  style={LANDING_NUMERAL_STYLE}
                                  className="text-[12.5px] font-medium text-white/55 tabular-nums block truncate mt-0.5"
                                >
                                  {item.fileName} · {item.fileSize}
                                </span>
                                {item.checkingDuplicate ? (
                                  <span className="mt-1 block text-[12px] font-medium text-white/45">
                                    Checking library…
                                  </span>
                                ) : item.duplicateMatch ? (() => {
                                  const dupInfo = describeDuplicateIndexStatus(
                                    item.duplicateMatch.indexStatus,
                                    item.duplicateMatch.hashVerified,
                                  );
                                  const toneClass =
                                    dupInfo.tone === 'ready'
                                      ? 'text-emerald-400'
                                      : dupInfo.tone === 'failed'
                                        ? 'text-red-400'
                                        : dupInfo.tone === 'pending'
                                          ? 'text-sky-400'
                                          : 'text-amber-300';
                                  return (
                                    <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1.5 min-w-0">
                                      <span
                                        role="status"
                                        className={`min-w-0 max-w-full truncate text-[12.5px] font-semibold ${toneClass}`}
                                      >
                                        {dupInfo.label}: {item.duplicateMatch.title}
                                      </span>
                                      {onAttachExisting && (
                                        <button
                                          type="button"
                                          disabled={isUploading || isRevalidating || reserved}
                                          onClick={() => void handleAttachExisting(item)}
                                          className={`h-7 px-2.5 rounded-lg bg-white text-black hover:bg-white/90 text-[12px] font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer shrink-0 disabled:opacity-45 disabled:cursor-not-allowed ${FOCUS_RING}`}
                                        >
                                          {item.revalidatingAttach ? (
                                            <>
                                              <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                                              <span>Checking…</span>
                                            </>
                                          ) : (
                                            <span>
                                              {item.duplicateMatch.indexStatus === 'failed' && item.duplicateMatch.canRetry
                                                ? 'Retry & attach'
                                                : 'Attach existing'}
                                            </span>
                                          )}
                                        </button>
                                      )}
                                    </div>
                                  );
                                })() : null}
                              </div>

                              <button
                                type="button"
                                onClick={() => handleRemoveFile(item.id)}
                                aria-label={`Remove ${item.fileName}`}
                                className={`sm:hidden w-8 h-8 -mr-1 rounded-lg text-white/50 hover:text-red-400 hover:bg-red-500/[0.1] flex items-center justify-center transition-colors cursor-pointer shrink-0 ${FOCUS_RING}`}
                              >
                                <X className="w-4 h-4" aria-hidden="true" />
                              </button>
                            </div>

                            <div className="flex items-center justify-between sm:justify-end gap-2 pl-[30px] sm:pl-0 shrink-0">
                              <button
                                type="button"
                                onClick={() =>
                                  setEditingCategoryId((prev) =>
                                    prev === item.id ? null : item.id
                                  )
                                }
                                aria-expanded={isEditingCat}
                              disabled={Boolean(item.reservation)}
                              title="Click to change category"
                                className={`h-8 px-2.5 rounded-lg border text-[12.5px] font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer shrink-0 whitespace-nowrap ${FOCUS_RING} ${
                                  isEditingCat
                                    ? 'bg-white/[0.14] border-white/30 text-white'
                                    : 'bg-[#050507] border-white/[0.14] text-white/85 hover:text-white hover:border-white/30'
                                }`}
                              >
                                <span>{documentCategories[item.category]}</span>
                                <ChevronDown
                                  className={`w-3 h-3 text-white/55 transition-transform ${
                                    isEditingCat ? 'rotate-180 text-white' : ''
                                  }`}
                                  aria-hidden="true"
                                />
                              </button>

                              <button
                                type="button"
                                onClick={() => handleRemoveFile(item.id)}
                                aria-label={`Remove ${item.fileName}`}
                                className={`hidden sm:flex w-8 h-8 -mr-1 rounded-lg text-white/50 hover:text-red-400 hover:bg-red-500/[0.1] items-center justify-center transition-colors cursor-pointer shrink-0 ${FOCUS_RING}`}
                              >
                                <X className="w-4 h-4" aria-hidden="true" />
                              </button>
                            </div>
                          </div>

                          {/* Inline Category Editor (never clips inside scroll container) */}
                          {isEditingCat && (
                            <div className="pl-[30px] flex flex-col gap-2">
                              <div
                                role="radiogroup"
                                aria-label={`Category for ${item.title || item.fileName}`}
                                className="grid grid-cols-2 sm:inline-flex sm:items-center w-full sm:w-auto gap-0.5 rounded-lg bg-[#050507] border border-white/[0.12] p-0.5"
                              >
                                {CATEGORIES.map((cat) => {
                                  const selected = item.category === cat;
                                  return (
                                    <button
                                      key={documentCategories[cat]}
                                      type="button"
                                      role="radio"
                                      aria-checked={selected}
                                      onClick={() => handleCategoryChange(item.id, cat)}
                                      className={`h-7 px-2.5 rounded-[6px] text-[12.5px] font-semibold transition-colors cursor-pointer whitespace-nowrap ${FOCUS_RING} ${
                                        selected
                                          ? 'bg-white/[0.14] text-white font-bold'
                                          : 'text-white/60 hover:text-white'
                                      }`}
                                    >
                                      {documentCategories[cat]}
                                    </button>
                                  );
                                })}
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  {/* Compact Bulk Add Strip */}
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className={`w-full h-11 rounded-xl border border-dashed bg-[#000000] px-4 flex items-center justify-center gap-2 text-[13.5px] font-semibold transition-colors cursor-pointer ${FOCUS_RING} ${
                      isDragging
                        ? 'border-white/50 text-white bg-white/[0.04]'
                        : 'border-white/[0.16] hover:border-white/35 text-white/70 hover:text-white'
                    }`}
                  >
                    <Plus className="w-4 h-4" aria-hidden="true" />
                    <span>Add more files or drop here</span>
                  </button>
                </>
              )}

              {queueError && (
                <p role="alert" className="text-[13px] font-medium text-red-400">
                  {queueError}
                </p>
              )}
            </div>

            <AiAssistantInlineHint
              prefix="Once uploaded, you can ask questions and study your files with the"
              onNavigate={handleClose}
            />

            {/* 3. Framed #000000 Footer: Optional Quiet Triggers + Primary CTA */}
            <div className="px-5 sm:px-6 py-3.5 border-t border-white/[0.1] bg-[#000000] rounded-b-2xl flex items-center justify-between gap-2 flex-wrap sm:flex-nowrap">
              <div className="flex items-center flex-wrap gap-1 -ml-2">
                {/* Optional Monochrome Subject Picker */}
                <div ref={subjectRef} className="relative">
                  <button
                    type="button"
                    aria-label={
                      currentSubject ? `Subject: ${currentSubject.name}` : 'Add subject (optional)'
                    }
                    aria-haspopup="listbox"
                    aria-expanded={subjectMenuOpen}
                    disabled={reserved} onClick={() => setSubjectMenuOpen((prev) => !prev)}
                    className={`inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg text-[13px] font-semibold transition-colors cursor-pointer ${FOCUS_RING} ${
                      subjectMenuOpen || currentSubject
                        ? 'bg-white/[0.1] text-white'
                        : 'text-white/65 hover:text-white hover:bg-white/[0.08]'
                    }`}
                  >
                    <Tag className="w-3.5 h-3.5 shrink-0 opacity-75" aria-hidden="true" />
                    <span className={currentSubject ? 'font-bold text-white' : ''}>
                      {currentSubject ? currentSubject.name : 'Subject'}
                    </span>
                    <ChevronDown
                      className={`w-3 h-3 text-white/55 transition-transform ${
                        subjectMenuOpen ? 'rotate-180 text-white' : ''
                      }`}
                      aria-hidden="true"
                    />
                  </button>

                  {subjectMenuOpen && (
                    <div
                      role="listbox"
                      aria-label="Choose subject (optional)"
                      className="absolute left-0 bottom-full mb-2 z-50 max-h-56 overflow-y-auto overscroll-contain w-[184px] rounded-xl border border-white/[0.16] bg-[#000000] p-1.5"
                    >
                      <div className="space-y-0.5">
                        <button
                          type="button"
                          role="option"
                          aria-selected={selectedSubjectId === ''}
                          onClick={() => {
                            setSelectedSubjectId('');
                            setSubjectMenuOpen(false);
                          }}
                          className={`w-full flex items-center justify-between px-3 py-2 rounded-lg text-[13.5px] font-semibold transition-colors cursor-pointer ${FOCUS_RING} ${
                            selectedSubjectId === ''
                              ? 'bg-white/[0.08] text-white'
                              : 'text-white/65 hover:text-white hover:bg-white/[0.06]'
                          }`}
                        >
                          <span>No subject</span>
                          {selectedSubjectId === '' && (
                            <Check className="w-4 h-4 text-white shrink-0" aria-hidden="true" />
                          )}
                        </button>

                        <div className="h-px bg-white/[0.08] my-1" />

                        {subjects.map((sub) => {
                          const isSelected = sub.id === selectedSubjectId;
                          return (
                            <button
                              key={sub.id}
                              type="button"
                              role="option"
                              aria-selected={isSelected}
                              onClick={() => {
                                setSelectedSubjectId(sub.id);
                                setSubjectMenuOpen(false);
                              }}
                              className={`w-full flex items-center justify-between px-3 py-2 rounded-lg text-[13.5px] font-semibold transition-colors cursor-pointer ${FOCUS_RING} ${
                                isSelected
                                  ? 'bg-white/[0.08] text-white'
                                  : 'text-white/85 hover:text-white hover:bg-white/[0.06]'
                              }`}
                            >
                              <span>{sub.name}</span>
                              {isSelected && (
                                <Check className="w-4 h-4 text-white shrink-0" aria-hidden="true" />
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>

              </div>

              <button
                type="submit"
                disabled={isUploading || isRevalidating || queuedFiles.length === 0}
                className={`inline-flex items-center gap-1.5 px-5 py-2 rounded-full bg-white hover:bg-white/90 text-black text-[14px] font-bold transition-colors cursor-pointer shrink-0 ml-auto disabled:opacity-45 disabled:cursor-not-allowed ${FOCUS_RING}`}
              >
                {isUploading ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                    <span>Uploading...</span>
                  </>
                ) : (
                  <>
                    <Plus className="w-4 h-4 stroke-[2.5]" aria-hidden="true" />
                    <span>
                      {queuedFiles.length > 1
                        ? `Upload ${queuedFiles.length} files`
                        : 'Upload'}
                    </span>
                  </>
                )}
              </button>
            </div>
          </form>
        </section>
      </div>
    </Dialog>
  );
};

export const UploadDocumentModal = memo(UploadDocumentModalComponent);
