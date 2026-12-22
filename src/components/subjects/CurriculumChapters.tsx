import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { browserSupabase } from '@/lib/supabase/client';
import { readSubjectChapters, type CurriculumFilters } from '@/lib/workspace/curriculum';
import type { ChapterData } from '@/types';
import { useResource } from '../workspace/useResource';
import { useWorkspace } from '../workspace/WorkspaceContext';

export function CurriculumPagination({ label, page, hasNext, onChange }: {
  label: string; page: number; hasNext: boolean; onChange: (page: number) => void;
}) {
  if (!hasNext && page === 0) return null;
  const buttonClass = 'rounded-lg border border-borderPanel bg-cardBg px-3 py-1.5 text-sm text-zinc-200 disabled:opacity-50';
  return (
    <nav aria-label={label} className="flex items-center justify-end gap-3">
      <button type="button" className={buttonClass} disabled={page === 0} onClick={() => onChange(page - 1)}>Previous</button>
      <span className="text-xs text-zinc-400">Page {page + 1}</span>
      <button type="button" className={buttonClass} disabled={!hasNext} onClick={() => onChange(page + 1)}>Next</button>
    </nav>
  );
}

export function CurriculumChapters({ subjectId, name, filters, version, children }: {
  subjectId: string; name: string; filters: CurriculumFilters; version: number;
  children: (chapters: ChapterData[]) => ReactNode;
}) {
  const { user } = useWorkspace();
  const [page, setPage] = useState(0);
  const filtersKey = JSON.stringify(filters);
  const load = useCallback(async () => ({
    ...await readSubjectChapters(browserSupabase(), subjectId, filters, page),
    subjectId,
    filtersKey,
    page,
  }), [subjectId, filters, filtersKey, page]);
  const { value, pending, error, refresh } = useResource(load, version, {
    ownerId: user.id,
    key: `curriculum:chapters:${subjectId}:${filtersKey}:${page}`,
    staleTimeMs: 30_000,
  });
  const result =
    value?.subjectId === subjectId && value.filtersKey === filtersKey && value.page === page
      ? value
      : undefined;
  const emptyPage = !pending && result?.chapters.length === 0 && page > 0;
  useEffect(() => {
    if (!emptyPage) return;
    let active = true;
    queueMicrotask(() => {
      if (active) setPage((current) => Math.max(0, current - 1));
    });
    return () => {
      active = false;
    };
  }, [emptyPage]);

  if (error) return <p role="alert" className="p-3 text-sm text-rose-300">
    Could not load chapters. <button type="button" className="underline" onClick={refresh}>Retry</button>
  </p>;
  if (!result || emptyPage) return <p role="status" className="p-3 text-sm text-zinc-400">Loading chapters…</p>;
  return <>
    {children(result.chapters)}
    <CurriculumPagination label={'Chapter pages for ' + name} page={page} hasNext={result.hasNext} onChange={setPage} />
  </>;
}
