import { Dialog } from '../common/Dialog';
import { useRef, useState, type FormEvent } from 'react';
import { documentCategories, fileSizeLabel, type DocumentCategory, type DocumentReservation,
  type DocumentUploadData } from '@/lib/workspace/documents';
import type { SubjectRow } from '@/lib/workspace/data';

interface UploadDocumentModalProps {
  subjects: SubjectRow[];
  onClose: () => void;
  onUpload: (input: DocumentUploadData, reservation: DocumentReservation | undefined,
    onReserved: (value: DocumentReservation) => void) => Promise<void>;
  onDiscard: (reservation: DocumentReservation) => Promise<void>;
}

export function UploadDocumentModal({ subjects, onClose, onUpload, onDiscard }: UploadDocumentModalProps) {
  const [title, setTitle] = useState('');
  const [selectedSubjectId, setSelectedSubjectId] = useState('');
  const [category, setCategory] = useState<DocumentCategory>('problem_set');
  const [selectedFile, setSelectedFile] = useState<File>();
  const [reservation, setReservation] = useState<DocumentReservation>();
  const [isUploading, setIsUploading] = useState(false);
  const [error, setError] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const busy = useRef(false);

  function chooseFile(file: File | undefined) {
    if (!file) return;
    setError('');
    setSelectedFile(file);
    if (!title.trim()) setTitle(file.name.replace(/\.[^/.]+$/, '').slice(0, 240));
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy.current || !selectedFile || !title.trim()) return;
    busy.current = true;
    setIsUploading(true);
    setError('');
    try {
      await onUpload({ title: title.trim(), file: selectedFile, subjectId: selectedSubjectId || null, category },
        reservation, setReservation);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not upload this file.');
    } finally {
      busy.current = false;
      setIsUploading(false);
    }
  }

  async function cancel() {
    if (busy.current) return;
    if (!reservation) {
      onClose();
      return;
    }
    busy.current = true;
    setIsUploading(true);
    setError('');
    try {
      await onDiscard(reservation);
      onClose();
    } catch {
      setError('Could not discard this upload. Try Cancel again.');
    } finally {
      busy.current = false;
      setIsUploading(false);
    }
  }

  return (
    <Dialog label="Upload Document" onClose={() => void cancel()}>
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-fade-in" aria-labelledby="upload-modal-title">
      <div className="relative w-full max-w-lg rounded-2xl border border-borderPanel bg-[#101013] p-4 sm:p-6 shadow-2xl overflow-hidden max-h-[92vh] flex flex-col">
        {/* Modal Header */}
        <div className="flex items-center justify-between pb-4 sm:pb-5 border-b border-[#232328]">
          <div className="flex items-center gap-3 sm:gap-3.5">
            <div className="w-10 h-10 rounded-xl bg-cyan-500/10 border border-cyan-500/20 text-cyan-400 flex items-center justify-center shrink-0">
              <iconify-icon icon="lucide:file-up" width="20" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 id="upload-modal-title" className="text-base sm:text-[18px] font-bold text-white tracking-tight">Upload Study Document</h2>
                </div>
              <p className="text-[13px] font-medium text-zinc-400 mt-0.5">
                Upload lecture notes, problem sets, or past exams to your private library.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void cancel()}
            disabled={isUploading}
            aria-label="Close upload dialog"
            className="w-8 h-8 rounded-xl flex items-center justify-center text-zinc-400 hover:text-white hover:bg-[#1a1a20] transition-colors focus-visible:ring-2 focus-visible:ring-cyan-400 focus-visible:outline-none shrink-0 min-w-[44px] min-h-[44px]"
          >
            <iconify-icon icon="lucide:x" width="18" />
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="flex-1 overflow-y-auto py-5 flex flex-col gap-5">
          <fieldset disabled={isUploading || Boolean(reservation)} className="flex min-w-0 flex-col gap-5">
          {/* File Dropzone */}
          <div>
            <label htmlFor="doc-file-input" className="block text-[13px] font-semibold text-zinc-300 mb-2">Attached File</label>
            <input
              id="doc-file-input"
              type="file"
              ref={fileInputRef}
              onChange={(event) => chooseFile(event.target.files?.[0])}
              className="hidden"
              accept=".pdf,.docx,.doc,.txt,.tex,.png,.jpg,.jpeg"
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              aria-label="Upload document file"
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => {
                event.preventDefault();
                if (!isUploading && !reservation) chooseFile(event.dataTransfer.files[0]);
              }}
              className="w-full border-2 border-dashed border-[#2c2c34] hover:border-zinc-500 rounded-xl p-5 bg-[#141417] flex flex-col items-center justify-center text-center cursor-pointer transition-colors group focus-visible:ring-2 focus-visible:ring-cyan-400 focus-visible:outline-none"
            >
              <div className="w-10 h-10 rounded-full bg-[#1e1e24] flex items-center justify-center text-zinc-400 group-hover:text-white transition-colors mb-2">
                <iconify-icon icon="lucide:upload-cloud" width="20" />
              </div>
              <span className="text-[13px] font-bold text-white">
                {selectedFile ? selectedFile.name : 'Click to select or drag & drop'}
              </span>
              <span className="text-[11px] text-zinc-400 mt-0.5">
                {selectedFile ? `Size: ${fileSizeLabel(selectedFile.size)} (Click to change)` : 'PDF, DOC, DOCX, TXT, TEX, PNG or JPEG up to 50 MB'}
              </span>
            </button>
          </div>

          {/* Document Title */}
          <div>
            <label htmlFor="doc-title" className="block text-[13px] font-semibold text-zinc-300 mb-2">Document Title</label>
            <input
              id="doc-title"
              type="text"
              required
              maxLength={240}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. Devoir de Contrôle N°2 - Corrigé Détaillé"
              className="w-full h-11 bg-[#141417] border border-borderPanel rounded-xl px-4 text-[14px] text-white placeholder:text-zinc-400 focus:outline-none focus:border-white/50 focus:ring-1 focus:ring-white/10 transition-colors"
            />
          </div>

          {/* Subject & Category Grid */}
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label htmlFor="doc-subject" className="block text-[13px] font-semibold text-zinc-300 mb-2">Subject</label>
              <select
                id="doc-subject"
                value={selectedSubjectId}
                onChange={(e) => setSelectedSubjectId(e.target.value)}
                className="w-full h-11 bg-[#141417] border border-borderPanel rounded-xl px-3 text-[13px] font-semibold text-white focus:outline-none focus:border-white/50 focus:ring-1 focus:ring-white/10 transition-colors"
              >
                <option value="">No subject</option>
                {subjects.map((sub) => (
                  <option key={sub.id} value={sub.id} className="bg-cardBg text-white">
                    {sub.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="doc-category" className="block text-[13px] font-semibold text-zinc-300 mb-2">Category</label>
              <select
                id="doc-category"
                value={category}
                onChange={(e) => setCategory(e.target.value as DocumentCategory)}
                className="w-full h-11 bg-[#141417] border border-borderPanel rounded-xl px-3 text-[13px] font-semibold text-white focus:outline-none focus:border-white/50 focus:ring-1 focus:ring-white/10 transition-colors"
              >
                {Object.entries(documentCategories).map(([value, label]) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </select>
            </div>
          </div>

          </fieldset>
          {error && <p role="alert" className="text-sm text-red-300">{error}</p>}

          {/* Modal Actions */}
          <div className="pt-3 border-t border-borderPanel flex items-center justify-between gap-3">
            <button
              type="button"
              onClick={() => void cancel()}
              disabled={isUploading}
              className="px-4 py-2.5 rounded-xl border border-red-500/25 bg-red-500/10 hover:bg-red-500/20 text-red-400 font-semibold text-[13px] transition-all flex items-center gap-1.5 focus-visible:ring-2 focus-visible:ring-cyan-400 focus-visible:outline-none"
            >
              <iconify-icon icon="lucide:x" width="14" />
              <span>Cancel</span>
            </button>

            <button
              type="submit"
              disabled={isUploading || !selectedFile || !title.trim()}
              className="px-5 py-2.5 rounded-xl bg-white hover:bg-zinc-200 text-black font-bold text-[13px] transition-all shadow-sm flex items-center gap-2 active:scale-95 disabled:opacity-60 focus-visible:ring-2 focus-visible:ring-cyan-400 focus-visible:outline-none"
            >
              {isUploading ? (
                <>
                  <iconify-icon icon="lucide:loader-2" width="15" className="animate-spin" />
                  <span>Uploading...</span>
                </>
              ) : (
                <>
                  <iconify-icon icon="lucide:check" width="15" />
                  <span>Upload Document</span>
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
    </Dialog>
  );
}
