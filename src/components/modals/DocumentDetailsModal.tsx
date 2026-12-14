import { Dialog } from '../common/Dialog';
import { useRef, useState } from 'react';
import { documentCategories, type DocumentCategory, type DocumentIndexState } from '@/lib/workspace/documents';

import type React from 'react';
import {
  X,
  Calendar,
  FileText,
  Trash2,
  Download,
  RotateCw,
} from 'lucide-react';
const LANDING_SANS_STYLE: React.CSSProperties = {
  fontFamily: '"Plus Jakarta Sans", sans-serif',
};

const LANDING_NUMERAL_STYLE: React.CSSProperties = {
  fontFamily: '"Space Grotesk", "Plus Jakarta Sans", sans-serif',
};

const FOCUS_RING =
  'focus:outline-none focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:ring-offset-1 focus-visible:ring-offset-[#050507]';

export interface DocumentItem {
  id: string;
  storagePath: string;
  fileName: string;
  title: string;
  subject: string;
  subjectColor: string;
  date: string;
  size: string;
  type: string;
  category: string;
  indexState?: DocumentIndexState;
}

interface DocumentDetailsModalProps {
  document: DocumentItem;
  onClose: () => void;
  onDownload: () => Promise<void>;
  onDelete: () => Promise<void>;
  onRetryIndex?: () => Promise<void>;
}

const INDEX_STATUS_COPY: Record<
  DocumentIndexState['status'],
  { label: string; detail: string; dotClass: string; textClass: string }
> = {
  ready: {
    label: 'Indexed',
    detail: 'Ready for course search and citations.',
    dotClass: 'bg-emerald-400',
    textClass: 'text-emerald-300',
  },
  queued: {
    label: 'Queued',
    detail: 'Waiting for the background indexing worker.',
    dotClass: 'bg-amber-400',
    textClass: 'text-amber-300',
  },
  indexing: {
    label: 'Indexing…',
    detail: 'Extracting pages and building search index.',
    dotClass: 'bg-sky-400 animate-pulse',
    textClass: 'text-sky-300',
  },
  failed: {
    label: 'Index failed',
    detail: 'Automatic indexing did not complete for this file.',
    dotClass: 'bg-red-400',
    textClass: 'text-red-300',
  },
  not_indexed: {
    label: 'Not indexed',
    detail: 'This file has not been indexed yet.',
    dotClass: 'bg-zinc-400',
    textClass: 'text-zinc-300',
  },
  unsupported: {
    label: 'Stored only',
    detail: 'Automatic indexing applies to PDF, PNG, and JPEG files.',
    dotClass: 'bg-zinc-500',
    textClass: 'text-zinc-400',
  },
};

export function DocumentDetailsModal({
  document,
  onClose,
  onDownload,
  onDelete,
  onRetryIndex,
}: DocumentDetailsModalProps) {
  const [operation, setOperation] = useState<'download' | 'delete' | 'retry'>();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState('');
  const busy = useRef(false);

  function close() {
    if (!busy.current) onClose();
  }

  async function perform(action: 'download' | 'delete' | 'retry', run: () => Promise<void>) {
    if (busy.current) return;
    busy.current = true;
    setOperation(action);
    setError('');
    try {
      await run();
      if (action === 'delete') onClose();
    } catch (cause) {
      if (action === 'retry') {
        setError(cause instanceof Error && cause.message
          ? cause.message
          : 'Could not queue indexing retry. Try again.');
      } else {
        setError(action === 'delete'
          ? 'Could not finish deleting this document. Try again.'
          : 'Could not download this file. Try again.');
      }
    } finally {
      busy.current = false;
      setOperation(undefined);
    }
  }

  return (
    <Dialog label="Document details" onClose={close}>
      <div
        style={LANDING_SANS_STYLE}
        className="fixed inset-0 z-[120] flex items-center justify-center p-4 bg-black/85"
        onClick={close}
      >
        <section
          tabIndex={-1}
          data-autofocus
          onClick={(e) => e.stopPropagation()}
          style={{ contain: 'layout paint style' }}
          className="relative w-full max-w-[540px] max-h-[88vh] rounded-2xl bg-[#050507] border border-white/[0.14] overflow-hidden flex flex-col outline-none focus:outline-none focus-visible:outline-none"
        >
          {/* Solid #000000 Framed Header (1:1 match with TaskDetailsModal) */}
          <div className="px-6 sm:px-7 pt-6 pb-5 bg-[#000000] border-b border-white/[0.1]">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <h2 className="text-[22px] sm:text-[24px] font-extrabold text-white tracking-[-0.025em] leading-[1.2]">
                  {document.title}
                </h2>

                <div className="flex items-center flex-wrap gap-x-3 gap-y-2 mt-3 text-[14.5px]">
                  <span
                    style={LANDING_NUMERAL_STYLE}
                    className="inline-flex items-center gap-1.5 font-bold text-white/90 tabular-nums"
                  >
                    <Calendar className="w-4 h-4 text-white/55 shrink-0" aria-hidden="true" />
                    <span>{document.date}</span>
                  </span>

                  {document.subject && (
                    <>
                      <span className="w-px h-3.5 bg-white/[0.16] shrink-0" aria-hidden="true" />
                      <span className="font-bold text-white/90">{document.subject}</span>
                    </>
                  )}

                  <span className="w-px h-3.5 bg-white/[0.16] shrink-0" aria-hidden="true" />

                  <span
                    style={LANDING_NUMERAL_STYLE}
                    className="inline-flex items-center gap-1.5 font-semibold text-white/80 tabular-nums"
                  >
                    <FileText className="w-4 h-4 text-white/55 shrink-0" aria-hidden="true" />
                    <span>
                      {document.type || 'PDF'} · {document.size}
                    </span>
                  </span>

                </div>
              </div>

              <button
                type="button"
                onClick={close}
                aria-label="Close document details"
                title="Close (Esc)"
                className={`w-9 h-9 rounded-full bg-[#050507] border border-white/[0.16] text-white/85 hover:text-white hover:bg-white/[0.1] hover:border-white/30 flex items-center justify-center transition-colors cursor-pointer shrink-0 ${FOCUS_RING}`}
              >
                <X className="w-[18px] h-[18px]" aria-hidden="true" />
              </button>
            </div>
          </div>

          {/* Clean Body */}
          <div className="flex-1 overflow-y-auto overscroll-contain scrollbar-hide px-6 sm:px-7 py-5 flex flex-col gap-5">
            <div className="space-y-1">
              <p className="text-white/90 break-all">{document.fileName}</p>
              <p className="text-sm text-zinc-400">{documentCategories[document.category as DocumentCategory]}</p>
            </div>
            {document.indexState && document.indexState.status !== 'unsupported' && (() => {
              const meta = INDEX_STATUS_COPY[document.indexState.status];
              const showRetry = Boolean(
                onRetryIndex &&
                (document.indexState.status === 'failed' || document.indexState.status === 'not_indexed') &&
                document.indexState.canRetry,
              );
              const exhausted =
                document.indexState.status === 'failed' && !document.indexState.canRetry;
              return (
                <div
                  data-testid="document-index-status"
                  className="rounded-xl bg-[#000000] border border-white/[0.1] px-4 py-3.5 flex items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className={`w-2 h-2 rounded-full shrink-0 ${meta.dotClass}`} aria-hidden="true" />
                      <span className={`text-[14px] font-bold ${meta.textClass}`}>{meta.label}</span>
                    </div>
                    <p className="text-[13px] text-white/55 mt-1">
                      {exhausted ? 'Manual retry limit reached for this file version.' : meta.detail}
                    </p>
                  </div>
                  {showRetry && onRetryIndex && (
                    <button
                      type="button"
                      disabled={!!operation}
                      onClick={() => void perform('retry', onRetryIndex)}
                      className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full bg-white/[0.08] hover:bg-white/[0.14] border border-white/[0.16] text-[13px] font-bold text-white transition-colors cursor-pointer shrink-0 disabled:opacity-50 ${FOCUS_RING}`}
                    >
                      <RotateCw className={`w-3.5 h-3.5 ${operation === 'retry' ? 'animate-spin' : ''}`} aria-hidden="true" />
                      <span>{operation === 'retry' ? 'Retrying…' : 'Retry indexing'}</span>
                    </button>
                  )}
                </div>
              );
            })()}
            {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
          </div>

          {/* Solid #000000 Framed Footer (1:1 match with TaskDetailsModal) */}
          <div className="px-5 sm:px-7 py-4 border-t border-white/[0.1] bg-[#000000] flex items-center justify-between gap-2 sm:gap-3 shrink-0">
            <div>
                <button
                  type="button"
                  disabled={!!operation}
                  onClick={() => {
                    if (confirmDelete) void perform('delete', onDelete);
                    else setConfirmDelete(true);
                  }}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 -ml-2 rounded-lg text-[14px] font-semibold text-white/55 hover:text-red-400 hover:bg-red-500/[0.08] transition-colors cursor-pointer whitespace-nowrap shrink-0 ${FOCUS_RING}`}
                >
                  <Trash2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>{confirmDelete ? 'Confirm delete' : 'Delete'}</span>
                </button>
            </div>

            <div className="flex items-center gap-2 sm:gap-2.5 shrink-0">
              <button
                type="button"
                onClick={() => void perform('download', onDownload)} disabled={!!operation}
                className={`inline-flex items-center gap-1.5 sm:gap-2 px-4 sm:px-6 py-2.5 rounded-full bg-white hover:bg-white/90 text-black text-[13.5px] sm:text-[14px] font-bold transition-colors cursor-pointer whitespace-nowrap shrink-0 ${FOCUS_RING}`}
              >
                <Download className="w-4 h-4 stroke-[2.5] shrink-0" aria-hidden="true" />
                <span>Download</span>
              </button>
            </div>
          </div>
        </section>
      </div>
    </Dialog>
  );
};
