'use client';

import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { DashboardView } from '@/components/dashboard/DashboardView';
import { browserSupabase } from '@/lib/supabase/client';
import { check, getExam, getTask, loadDashboard, saveTask, setTaskCompleted, type DashboardData } from '@/lib/workspace/data';
import type { ExamData, SessionData, SessionDetailSection, TaskData } from '@/types';
import { useResource } from './useResource';
import { useWorkspace } from './WorkspaceContext';

const NewTaskModal = lazy(() =>
  import('@/components/modals/NewTaskModal').then((m) => ({ default: m.NewTaskModal })),
);
const TaskDetailsModal = lazy(() =>
  import('@/components/modals/TaskDetailsModal').then((m) => ({ default: m.TaskDetailsModal })),
);
const SessionDetailsModal = lazy(() =>
  import('@/components/modals/SessionDetailsModal').then((m) => ({ default: m.SessionDetailsModal })),
);
const ExamDetailsModal = lazy(() =>
  import('@/components/modals/ExamDetailsModal').then((m) => ({ default: m.ExamDetailsModal })),
);

export function DashboardPanel({
  initialData,
  initialZone,
}: {
  initialData?: DashboardData;
  initialZone?: string;
}) {
  const { user, subjects, zone, notify, notifications, refreshReminders, invalidateCache, setPendingTasks } = useWorkspace();
  const router = useRouter();
  const load = useCallback(() => loadDashboard(browserSupabase(), subjects, zone), [subjects, zone]);
  const data = useResource(load, 0, {
    ownerId: user.id,
    key: `dashboard:${zone}`,
    staleTimeMs: 30_000,
    initialData: initialZone === zone ? initialData : undefined,
  });
  useEffect(() => {
    if (data.value) setPendingTasks(data.value.pending);
  }, [data.value, setPendingTasks]);
  const [newTask, setNewTask] = useState(false);
  const [selectedTask, setSelectedTask] = useState<TaskData>();
  const [sessionModal, setSessionModal] = useState<{ session: SessionData; section: SessionDetailSection }>();
  const [exam, setExam] = useState<ExamData>();
  const [error, setError] = useState('');

  function refresh() {
    invalidateCache(['dashboard:', 'tasks:']);
    data.refresh();
    refreshReminders();
  }

  async function perform(operation: () => Promise<void>) {
    setError('');
    try { await operation(); } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not complete this action.'); }
  }

  function openCalendarAction(item: SessionData, action: 'edit' | 'delete') {
    if (!item.id) return;
    router.push('/calendar?' + new URLSearchParams({ date: item.date, event: item.id, action }));
  }

  async function toggle(task: TaskData) {
    if (!task.id) return;
    const taskId = task.id;
    const previousCompleted = Boolean(task.completed);
    const nextCompleted = !previousCompleted;
    await setTaskCompleted(browserSupabase(), taskId, nextCompleted);
    setSelectedTask(undefined);
    refresh();
    notify(nextCompleted ? 'Task completed' : 'Task reopened', {
      kind: nextCompleted ? 'complete' : 'modify',
      subtitle: task.title,
      undo: {
        restoredMessage: previousCompleted ? 'Task marked completed' : 'Task reopened',
        onUndo: async () => {
          await setTaskCompleted(browserSupabase(), taskId, previousCompleted);
          refresh();
        },
      },
    });
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      {(data.error || error) && <p role="alert" className="px-4 py-2 text-sm text-rose-300">{data.error || error} <button className="underline" onClick={() => { setError(''); refresh(); }}>Retry</button></p>}
      {!data.value && data.pending && <p role="status" className="p-6 text-sm text-zinc-400">Loading dashboard…</p>}
      {data.value && <DashboardView {...data.value}
        notifications={notifications} onNavigateToNotifications={() => router.push('/notifications')}
        onOpenNewTask={() => setNewTask(true)}
        onSelectTask={(task) => { if (task.id) void perform(async () => setSelectedTask(await getTask(browserSupabase(), task.id!, subjects))); }}
        onSelectSession={(item, section = 'details') => setSessionModal({ session: item, section })}
        onSelectExam={(item) => void perform(async () => {
          const client = browserSupabase();
          const row = check(await client.from('calendar_events').select('*').eq('id', item.id).single());
          if (row) setExam(await getExam(client, row, subjects, zone));
        })}
        onToggleTask={(task) => void perform(() => toggle(task))}
        onNavigateToTasks={() => router.push('/tasks')}
        onNavigateToCalendar={() => router.push('/calendar')} />}
      <Suspense fallback={null}>
        {newTask && data.value && <NewTaskModal isOpen subjects={subjects} initialDate={data.value.date}
          onClose={() => setNewTask(false)} onSubmit={async (task) => {
            const savedId = await saveTask(browserSupabase(), task);
            refresh();
            notify('Task created', {
              kind: 'create',
              subtitle: task.title,
              undo: {
                restoredMessage: 'Task removed',
                onUndo: async () => {
                  const removed = check(await browserSupabase().from('tasks').delete().eq('id', savedId).select('id').maybeSingle());
                  if (!removed) throw new Error('That task is no longer available.');
                  refresh();
                },
              },
            });
          }} />}
        {selectedTask && <TaskDetailsModal isOpen task={selectedTask} onClose={() => setSelectedTask(undefined)}
          onComplete={() => void perform(() => toggle(selectedTask))}
          onSubtaskChange={(id, completed) => void perform(async () => {
            const changed = check(await browserSupabase().from('subtasks').update({ completed }).eq('id', id).select('id').maybeSingle());
            if (!changed) throw new Error('That subtask is no longer available.');
            setSelectedTask((current) => current && current.id === selectedTask.id ? {
              ...current, subtasks: current.subtasks?.map((step) => step.id === id ? { ...step, completed } : step),
            } : current);
          })}
          onDelete={() => router.push('/tasks?task=' + selectedTask.id)} />}
        {sessionModal && <SessionDetailsModal isOpen session={sessionModal.session}
          initialSection={sessionModal.section}
          onClose={() => setSessionModal(undefined)}
          onNotesChange={(eventId, notes, notesVersion) => {
            setSessionModal((current) => current && current.session.id === eventId
              ? { ...current, session: { ...current.session, notes, notesVersion } }
              : current);
            invalidateCache(['dashboard:', 'calendar:']);
            data.refresh();
          }}
          onFilesCountChange={(eventId, filesCount) => {
            setSessionModal((current) => current && current.session.id === eventId
              ? { ...current, session: { ...current.session, filesCount } }
              : current);
            invalidateCache(['dashboard:', 'calendar:']);
            data.refresh();
          }}
          onViewCalendar={() => {
            const targetDate = sessionModal.session.date;
            setSessionModal(undefined);
            router.push('/calendar?' + new URLSearchParams({ date: targetDate }));
          }}
          onEdit={() => openCalendarAction(sessionModal.session, 'edit')}
          onDelete={() => openCalendarAction(sessionModal.session, 'delete')} />}
        {exam && <ExamDetailsModal isOpen exam={exam} onClose={() => setExam(undefined)}
          onFilesChange={(attachedFiles) => {
            const targetExamId = exam.id;
            setExam((current) => current && current.id === targetExamId
              ? { ...current, attachedFiles, filesCount: attachedFiles.length }
              : current);
            invalidateCache(['dashboard:', 'calendar:']);
            data.refresh();
          }}
          onEdit={() => openCalendarAction(exam, 'edit')} onDelete={() => openCalendarAction(exam, 'delete')} />}
      </Suspense>
    </div>
  );
}
