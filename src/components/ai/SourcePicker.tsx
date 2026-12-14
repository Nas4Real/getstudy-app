'use client';

import { useCallback, useState } from 'react';
import { browserSupabase } from '@/lib/supabase/client';
import { discardPendingDocument, uploadDocument } from '@/lib/workspace/documents';
import { Dialog } from '../common/Dialog';
import { UploadDocumentModal } from '../modals/UploadDocumentModal';
import { useWorkspace } from '../workspace/WorkspaceContext';
import { useResource } from '../workspace/useResource';
import type { Source } from './ChatProvider';

const size = 20;
const pill = 'rounded-full px-4 py-2 border border-white/10 hover:bg-white/10 disabled:opacity-40';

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

  return <Dialog label="Choose a source" onClose={close}>
    <div className="fixed inset-0 bg-black/75 flex items-center justify-center p-5 text-white">
      <div className="w-full max-w-lg rounded-2xl bg-[#08080b] border border-white/10 p-5 text-sm">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-xl font-space font-bold">Choose a source</h2>
          <button onClick={close} aria-label="Close sources"><iconify-icon icon="lucide:x" width="20" /></button>
        </div>
        <div className="flex gap-2 mb-4">
          {(['document', 'chapter', 'upload'] as const).map(tab =>
            <button key={tab} className={pill + (tab === kind ? ' bg-white/10' : '')} aria-pressed={tab === kind}
              onClick={() => { setKind(tab); setPage(0); setTerm(''); }}>
              {tab === 'chapter' ? 'Chapters' : tab === 'document' ? 'Documents' : 'Upload'}
            </button>)}
        </div>
        <form className="flex gap-2" key={kind} onSubmit={event => {
          event.preventDefault();
          setTerm(String(new FormData(event.currentTarget).get('title') ?? ''));
          setPage(0);
        }}>
          <input data-autofocus name="title" maxLength={120} aria-label="Search by title" placeholder="Search by title"
            className="bg-black flex-1 border border-white/10 rounded-xl px-3" />
          <button className={pill}>Search</button>
        </form>
        <div className="my-3 overflow-y-auto max-h-[45vh]">
          {pending ? <p role="status">Loading…</p> : error ?
            <p role="alert">Couldn’t load sources. <button onClick={refresh}>Retry</button></p> :
            value?.length ? value.slice(0, size).map(row =>
              <button key={row.id} className="text-left w-full block hover:bg-white/5 p-3 rounded-xl"
                onClick={() => { onPick(row); close(); }}>
                <span className="block truncate">{row.name}</span>
                <span className="block truncate text-zinc-400">{row.detail}</span>
              </button>) : <p className="py-5 text-zinc-400">No matching sources.</p>}
        </div>
        <div className="flex items-center justify-between">
          <button className={pill} disabled={pending || !page} onClick={() => setPage(page - 1)}>Previous</button>
          <span>Page {page + 1}</span>
          <button className={pill} disabled={pending || !!error || (value?.length ?? 0) <= size} onClick={() => setPage(page + 1)}>Next</button>
        </div>
      </div>
    </div>
  </Dialog>;
}
