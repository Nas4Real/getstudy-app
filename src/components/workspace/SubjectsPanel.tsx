'use client';

import { useMemo } from 'react';
import { useRouter } from 'next/navigation';
import { SubjectsView, type InitialCurriculumOverview } from '@/components/subjects/SubjectsView';
import { browserSupabase } from '@/lib/supabase/client';
import { check, toSubject } from '@/lib/workspace/data';
import { useWorkspace } from './WorkspaceContext';

export function SubjectsPanel({
  startNewSubject,
  initialOverview,
}: {
  startNewSubject?: boolean;
  initialOverview?: InitialCurriculumOverview;
}) {
  const { subjects, refreshSubjects, invalidateCache, notify } = useWorkspace();
  const router = useRouter();
  const curriculumSubjects = useMemo(() => subjects.map(toSubject), [subjects]);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <SubjectsView subjects={curriculumSubjects}
        startNewSubject={startNewSubject}
        initialOverview={initialOverview}
        onAddSubject={async (subject) => {
          check(await browserSupabase().from('subjects').insert({
            name: subject.name, color: subject.color, professor: subject.professor, coefficient: subject.coefficient,
          }));
          if (startNewSubject) router.replace('/subjects');
          refreshSubjects(); notify('Subject added.');
        }}
        onAddChapter={async (subjectId, chapter) => {
          check(await browserSupabase().from('chapters').insert({
            subject_id: subjectId, number: chapter.number, title: chapter.title,
            description: chapter.description, level: chapter.level, difficulty: chapter.difficulty?.toLowerCase(),
          }));
          invalidateCache(['curriculum:']);
          notify('Chapter added.');
        }}
        onUpdateLevel={async (chapterId, level) => {
          const row = check(await browserSupabase().from('chapters').update({ level, last_studied_at: new Date().toISOString() })
            .eq('id', chapterId).select('id').maybeSingle());
          if (!row) throw new Error('That chapter is no longer available.');
          invalidateCache(['curriculum:']);
          notify('Chapter mastery saved.');
        }}
        onDeleteChapter={async (chapterId) => {
          const row = check(await browserSupabase().from('chapters').delete().eq('id', chapterId).select('id').maybeSingle());
          invalidateCache(['curriculum:', 'dashboard:', 'calendar:']);
          if (!row) throw new Error('That chapter is no longer available.');
          notify('Chapter deleted.');
        }}
        onOpenNewSession={({ title, subjectId }) => {
          router.push('/calendar?' + new URLSearchParams({ new: '1', title, subject: subjectId }));
        }}
      />
    </div>
  );
}
