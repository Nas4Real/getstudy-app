'use client';

import { useCallback, useState } from 'react';
import { X } from 'lucide-react';
import { browserSupabase } from '@/lib/supabase/client';
import { discardPendingDocument, uploadDocument } from '@/lib/workspace/documents';
import { Dialog } from '../common/Dialog';
import { FOCUS_RING } from '../common/uiTokens';
import { UploadDocumentModal } from '../modals/UploadDocumentModal';
import { useWorkspace } from '../workspace/WorkspaceContext';
import { useResource } from '../workspace/useResource';
import type { Source } from './ChatProvider';

const size = 20;
const secondaryPill = `h-10 rounded-full px-5 border border-white/[0.14] bg-[#000000] hover:bg-white/[0.08] hover:border-white/25 text-[14px] font-bold text-zinc-100 hover:text-white transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${FOCUS_RING}`;

export function SourcePicker({ onPick, close, initial }: {
  onPick: (source: Source) => void;
  close: () => void;
  initial: Source['kind'] | 'upload';
}) {
  const { subjects, invalidateCache, notify } = useWorkspace();
  const [kind, setKind] = useState(initial);
  const [page, setPage] = useState(0);
  const [term, setTerm] = useState('');
  const load = useCallback(async () => {
    const client = browserSupabase();
    const start = page * size;
    const pattern = '%' + term.trim().replace(/[\\%_]/g, '\\$&') + '%';
    if (kind === 'upload') return [];
    if (kind === 'chapter') {
      const query = client.from('chapters').select('id,title,subject_id');
      if (term.trim()) query.ilike('title', pattern);
      const { data } = await query.order('title').order('id').range(start, start + size).throwOnError();
      const names = new Map(subjects.map(s => [s.id, s.name]));
      return data.map(row => ({ id: row.id, name: row.title, detail: names.get(row.subject_id), kind }));
    }
    const query = client.from('library_documents').select('id,title,file_name');
    if (term.trim()) query.ilike('title', pattern);
    const { data } = await query.order('created_at', { ascending: false }).order('id')
      .range(start, start + size).throwOnError();
    return data.flatMap(row => row.id ? [{ id: row.id, name: row.title || row.file_name || 'Document', detail: row.file_name, kind }] : []);
  }, [page, term, kind, subjects]);
  const { value, error, pending, refresh } = useResource(load);

  if (kind === 'upload') return <UploadDocumentModal subjects={subjects} onClose={close}
    onAttachExisting={({ id, title }) => {
      onPick({ id, name: title, kind: 'document' });
      close();
      notify('Attached existing document from your library.');
    }}
    onUpload={async (input, reservation, onReserved) => {
      let saved = reservation;
      await uploadDocument(browserSupabase(), null, input, reservation, item => {
        saved = item;
        onReserved(item);
      });
      invalidateCache(['documents:']);
      if (saved) onPick({ id: saved.id, name: input.title, kind: 'document' });
      notify('Saved to Documents. The latest upload is selected for search.');
    }}
    onDiscard={async item => {
      await discardPendingDocument(browserSupabase(), item.id);
      invalidateCache(['documents:']);
    }} />;

  return (
    <Dialog label="Choose a source" onClose={close}>
      <div
        className="fixed inset-0 bg-black/85 z-[120] flex items-center justify-center p-4 text-white font-jakarta"
        onClick={close}
      >
        <section
          onClick={(e) => e.stopPropagation()}
          className="w-full max-w-xl rounded-2xl bg-[#050507] border border-white/[0.14] overflow-hidden flex flex-col text-[15px]"
        >
          <div className="px-6 py-4 bg-[#000000] border-b border-white/[0.10] flex items-center justify-between gap-4">
            <h2 className="text-[20px] font-extrabold text-white tracking-[-0.02em]">Choose a source</h2>
            <button
              type="button"
              onClick={close}
              aria-label="Close sources"
              className={`w-10 h-10 rounded-full bg-[#050507] border border-white/[0.16] text-white/85 hover:text-white hover:bg-white/[0.1] hover:border-white/30 flex items-center justify-center transition-colors cursor-pointer ${FOCUS_RING}`}
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>

          <div className="px-6 py-5 space-y-4">
            <div className="flex gap-2">
              {(['document', 'chapter', 'upload'] as const).map(tab => (
                <button
                  key={tab}
                  type="button"
                  aria-pressed={tab === kind}
                  onClick={() => { setKind(tab); setPage(0); setTerm(''); }}
                  className={`h-10 rounded-full px-5 border text-[14px] font-bold transition-colors cursor-pointer ${FOCUS_RING} ${
                    tab === kind
                      ? 'bg-white text-black border-white'
                      : 'bg-[#000000] border-white/[0.14] text-zinc-200 hover:bg-white/[0.06] hover:text-white'
                  }`}
                >
                  {tab === 'chapter' ? 'Chapters' : tab === 'document' ? 'Documents' : 'Upload'}
                </button>
              ))}
            </div>

            <form
              className="flex gap-2.5"
              key={kind}
              onSubmit={event => {
                event.preventDefault();
                setTerm(String(new FormData(event.currentTarget).get('title') ?? ''));
                setPage(0);
              }}
            >
              <input
                data-autofocus
                name="title"
                maxLength={120}
                aria-label="Search by title"
                placeholder="Search by title..."
                className="bg-black flex-1 h-12 border border-white/[0.14] focus:border-white/35 rounded-xl px-4 text-[15px] text-white placeholder:text-zinc-400 transition-colors"
              />
              <button
                type="submit"
                className={`h-12 rounded-full px-6 bg-white hover:bg-zinc-200 text-black text-[14.5px] font-bold transition-colors cursor-pointer ${FOCUS_RING}`}
              >
                Search
              </button>
            </form>

            <div className="overflow-y-auto max-h-[42vh] rounded-xl border border-white/[0.12] bg-black divide-y divide-white/[0.08] scrollbar-hide">
              {pending ? (
                <p role="status" className="px-4 py-7 text-center text-[15px] text-zinc-300">Loading…</p>
              ) : error ? (
                <p role="alert" className="px-4 py-7 text-center text-[15px] text-red-300">
                  Couldn’t load sources.{' '}
                  <button type="button" onClick={refresh} className="underline text-white cursor-pointer">Retry</button>
                </p>
              ) : value?.length ? (
                value.slice(0, size).map(row => (
                  <button
                    key={row.id}
                    type="button"
                    className={`text-left w-full block hover:bg-white/[0.05] px-4 py-3.5 transition-colors cursor-pointer ${FOCUS_RING}`}
                    onClick={() => { onPick(row); close(); }}
                  >
                    <span className="block text-[15.5px] font-bold text-white truncate">{row.name}</span>
                    {row.detail && <span className="block text-[13.5px] text-zinc-300 truncate mt-0.5">{row.detail}</span>}
                  </button>
                ))
              ) : (
                <p className="px-4 py-9 text-center text-[15px] text-zinc-400">No matching sources.</p>
              )}
            </div>
          </div>

          <div className="px-6 py-4 bg-[#000000] border-t border-white/[0.10] flex items-center justify-between">
            <button type="button" className={secondaryPill} disabled={pending || !page} onClick={() => setPage(page - 1)}>Previous</button>
            <span className="text-[14px] font-space font-bold text-zinc-300 tabular-nums">Page {page + 1}</span>
            <button type="button" className={secondaryPill} disabled={pending || !!error || (value?.length ?? 0) <= size} onClick={() => setPage(page + 1)}>Next</button>
          </div>
        </section>
      </div>
    </Dialog>
  );
}
