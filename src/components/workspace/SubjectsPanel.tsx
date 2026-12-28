'use client';

import { useCallback, useMemo, useState } from 'react';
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
  const [curriculumRefreshVersion, setCurriculumRefreshVersion] = useState(0);
  const curriculumSubjects = useMemo(() => subjects.map(toSubject), [subjects]);

  const bumpCurriculumRefresh = useCallback(() => {
    setCurriculumRefreshVersion((v) => v + 1);
  }, []);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <SubjectsView
        subjects={curriculumSubjects}
        startNewSubject={startNewSubject}
        initialOverview={initialOverview}
        externalRefreshVersion={curriculumRefreshVersion}
        onAddSubject={async (subject) => {
          const created = check(
            await browserSupabase()
              .from('subjects')
              .insert({
                name: subject.name,
                color: subject.color,
                professor: subject.professor,
                coefficient: subject.coefficient,
              })
              .select('id')
              .single(),
          );
          if (startNewSubject) router.replace('/subjects');
          refreshSubjects();
          notify('Subject created', {
            kind: 'create',
            subtitle: subject.name,
            undo: created
              ? {
                  restoredMessage: 'Subject removed',
                  onUndo: async () => {
                    const removed = check(
                      await browserSupabase().from('subjects').delete().eq('id', created.id).select('id').maybeSingle(),
                    );
                    if (!removed) throw new Error('That subject is no longer available.');
                    refreshSubjects();
                  },
                }
              : undefined,
          });
        }}
        onAddChapter={async (subjectId, chapter) => {
          const created = check(
            await browserSupabase()
              .from('chapters')
              .insert({
                subject_id: subjectId,
                number: chapter.number,
                title: chapter.title,
                description: chapter.description,
                level: chapter.level,
                difficulty: chapter.difficulty?.toLowerCase(),
              })
              .select('id')
              .single(),
          );
          invalidateCache(['curriculum:']);
          notify('Chapter created', {
            kind: 'create',
            subtitle: chapter.title,
            undo: created
              ? {
                  restoredMessage: 'Chapter removed',
                  onUndo: async () => {
                    const removed = check(
                      await browserSupabase().from('chapters').delete().eq('id', created.id).select('id').maybeSingle(),
                    );
                    if (!removed) throw new Error('That chapter is no longer available.');
                    invalidateCache(['curriculum:']);
                    bumpCurriculumRefresh();
                  },
                }
              : undefined,
          });
        }}
        onUpdateLevel={async (chapterId, level) => {
          const client = browserSupabase();
          const previous = check(
            await client.from('chapters').select('id,title,level,last_studied_at').eq('id', chapterId).maybeSingle(),
          );
          if (!previous) throw new Error('That chapter is no longer available.');
          const row = check(
            await client
              .from('chapters')
              .update({ level, last_studied_at: new Date().toISOString() })
              .eq('id', chapterId)
              .select('id')
              .maybeSingle(),
          );
          if (!row) throw new Error('That chapter is no longer available.');
          invalidateCache(['curriculum:']);
          notify('Mastery updated', {
            kind: level === 'mastered' ? 'complete' : 'modify',
            subtitle: previous.title,
            undo: {
              restoredMessage: 'Mastery restored',
              onUndo: async () => {
                const reverted = check(
                  await browserSupabase()
                    .from('chapters')
                    .update({ level: previous.level, last_studied_at: previous.last_studied_at })
                    .eq('id', chapterId)
                    .select('id')
                    .maybeSingle(),
                );
                if (!reverted) throw new Error('That chapter is no longer available.');
                invalidateCache(['curriculum:']);
                bumpCurriculumRefresh();
              },
            },
          });
        }}
        onDeleteChapter={async (chapterId) => {
          const client = browserSupabase();
          const [chapterRes, examLinksRes, docLinksRes] = await Promise.all([
            client.from('chapters').select('*').eq('id', chapterId).maybeSingle(),
            client.from('exam_chapters').select('exam_id').eq('chapter_id', chapterId),
            client.from('chapter_documents').select('document_id').eq('chapter_id', chapterId),
          ]);
          const snapshot = check(chapterRes);
          if (!snapshot) throw new Error('That chapter is no longer available.');
          const examIds = (check(examLinksRes) ?? []).map((link) => link.exam_id);
          const documentIds = (docLinksRes.error ? [] : (docLinksRes.data ?? [])).map((link) => link.document_id);

          const row = check(await client.from('chapters').delete().eq('id', chapterId).select('id').maybeSingle());
          invalidateCache(['curriculum:', 'dashboard:', 'calendar:']);
          if (!row) throw new Error('That chapter is no longer available.');
          notify('Chapter deleted', {
            kind: 'delete',
            subtitle: snapshot.title,
            undo: {
              restoredMessage: 'Chapter restored',
              onUndo: async () => {
                const undoClient = browserSupabase();
                const restored = check(
                  await undoClient
                    .from('chapters')
                    .insert({
                      subject_id: snapshot.subject_id,
                      number: snapshot.number,
                      title: snapshot.title,
                      description: snapshot.description,
                      level: snapshot.level,
                      difficulty: snapshot.difficulty,
                      estimated_hours: snapshot.estimated_hours,
                      last_studied_at: snapshot.last_studied_at,
                    })
                    .select('id')
                    .single(),
                );
                if (!restored) throw new Error('Could not restore chapter.');
                if (examIds.length > 0) {
                  await undoClient.from('exam_chapters').insert(
                    examIds.map((exam_id) => ({ exam_id, chapter_id: restored.id, subject_id: snapshot.subject_id })),
                  );
                }
                if (documentIds.length > 0) {
                  await undoClient.from('chapter_documents').insert(
                    documentIds.map((document_id) => ({ chapter_id: restored.id, document_id })),
                  );
                }
                invalidateCache(['curriculum:', 'dashboard:', 'calendar:']);
                bumpCurriculumRefresh();
              },
            },
          });
        }}
        onOpenNewSession={({ title, subjectId }) => {
          router.push('/calendar?' + new URLSearchParams({ new: '1', title, subject: subjectId }));
        }}
      />
    </div>
  );
}
