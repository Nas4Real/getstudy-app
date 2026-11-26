import { Dialog } from '../common/Dialog';
import { useRef, useState } from 'react';
import { documentCategories, type DocumentCategory } from '@/lib/workspace/documents';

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
}

interface DocumentDetailsModalProps {
  document: DocumentItem;
  onClose: () => void;
  onDownload: () => Promise<void>;
  onDelete: () => Promise<void>;
}

export function DocumentDetailsModal({ document, onClose, onDownload, onDelete }: DocumentDetailsModalProps) {
  const [operation, setOperation] = useState<'download' | 'delete'>();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState('');
  const busy = useRef(false);

  function close() {
    if (!busy.current) onClose();
  }

  async function perform(action: 'download' | 'delete', run: () => Promise<void>) {
    if (busy.current) return;
    busy.current = true;
    setOperation(action);
    setError('');
    try {
      await run();
      if (action === 'delete') onClose();
    } catch {
      setError(action === 'delete'
        ? 'Could not finish deleting this document. Try again.'
        : 'Could not download this file. Try again.');
    } finally {
      busy.current = false;
      setOperation(undefined);
    }
  }

  return (
    <Dialog label="Document details" onClose={close}>
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-fade-in" aria-labelledby="doc-details-title">
      <div className="relative w-full max-w-2xl rounded-2xl border border-borderPanel bg-[#101013] p-4 sm:p-6 shadow-2xl overflow-hidden max-h-[92vh] flex flex-col">
        {/* Modal Header */}
        <div className="flex items-start justify-between pb-3.5 sm:pb-4 border-b border-borderPanel">
          <div className="flex items-start gap-3.5">
            <div
              className="w-11 h-11 rounded-xl flex items-center justify-center shrink-0 border mt-0.5"
              style={{
                backgroundColor: `${document.subjectColor || '#38bdf8'}15`,
                borderColor: `${document.subjectColor || '#38bdf8'}35`,
                color: document.subjectColor || '#38bdf8',
              }}
            >
              <iconify-icon icon="lucide:file-text" width="22" />
            </div>

            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <span
                  className="text-[11px] font-bold px-2 py-0.5 rounded-md border"
                  style={{
                    backgroundColor: `${document.subjectColor || '#38bdf8'}15`,
                    borderColor: `${document.subjectColor || '#38bdf8'}35`,
                    color: document.subjectColor || '#38bdf8',
                  }}
                >
                  {document.subject}
                </span>
                <span className="text-[11px] font-semibold text-zinc-400 bg-zinc-800/80 border border-zinc-700/60 px-2 py-0.5 rounded-md">
                  {document.type}
                </span>
              </div>

              <h2 id="doc-details-title" className="text-lg font-bold text-white tracking-tight mt-1.5">
                {document.title}
              </h2>
              <p className="text-[12px] font-medium text-zinc-400 mt-0.5">
                Uploaded {document.date} • {document.size}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={close}
            aria-label="Close document details"
            className="w-8 h-8 rounded-lg flex items-center justify-center text-zinc-400 hover:text-white hover:bg-cardHover transition-colors cursor-pointer shrink-0 min-w-[44px] min-h-[44px]"
          >
            <iconify-icon icon="lucide:x" width="18" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto space-y-4 py-4">
          <div className="rounded-2xl border border-[#232328] bg-[#0c0c0f] p-5 shadow-sm">
            <h3 className="text-sm font-bold text-white">File details</h3>
            <p className="mt-2 break-all text-sm text-zinc-200">{document.fileName}</p>
            <p className="mt-1 text-xs text-zinc-400">{documentCategories[document.category as DocumentCategory] ?? document.category}</p>
          </div>
          <dl className="grid grid-cols-3 gap-2.5 text-xs">
            {[
              ['Format', document.type],
              ['File size', document.size],
              ['Added date', document.date],
            ].map(([label, value]) => (
              <div key={label} className="rounded-xl border border-[#202026] bg-[#121216] p-3">
                <dt className="text-[11px] font-bold uppercase text-textSubtle">{label}</dt>
                <dd className="mt-0.5 font-bold text-zinc-200">{value}</dd>
              </div>
            ))}
          </dl>
        </div>
        {error && <p role="alert" className="pb-3 text-sm text-red-300">{error}</p>}
        {confirmDelete && <p className="pb-3 text-sm text-zinc-300">Delete this document and its file?</p>}

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-borderPanel pt-4">
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={close} disabled={Boolean(operation)}
              className="flex items-center gap-1.5 rounded-xl border border-borderPanel bg-cardBg px-4 py-2.5 text-[13px] font-semibold text-zinc-200 hover:bg-cardHover">
              <iconify-icon icon="lucide:x" width="14" /> Close
            </button>
            <button type="button" disabled={Boolean(operation)}
              onClick={() => confirmDelete ? void perform('delete', onDelete) : setConfirmDelete(true)}
              className="flex items-center gap-1.5 rounded-xl border border-red-500/25 px-3.5 py-2.5 text-[13px] font-semibold text-red-300 hover:bg-red-500/10 disabled:opacity-50">
              <iconify-icon icon="lucide:trash-2" width="14" />
              {operation === 'delete' ? 'Deleting…' : confirmDelete ? 'Confirm Delete' : 'Delete'}
            </button>
          </div>
          <button type="button" onClick={() => void perform('download', onDownload)} disabled={Boolean(operation)}
            className="flex items-center gap-2 rounded-xl bg-white px-5 py-2.5 text-[13px] font-bold text-black shadow-sm hover:bg-zinc-200 disabled:opacity-50">
            <iconify-icon icon="lucide:download" width="15" />
            {operation === 'download' ? 'Downloading…' : 'Download File'}
          </button>
        </div>
      </div>
    </div>
    </Dialog>
  );
}
