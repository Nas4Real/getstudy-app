'use client';

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { DashboardView } from '@/components/dashboard/DashboardView';
import { NewTaskModal } from '@/components/modals/NewTaskModal';
import { TaskDetailsModal } from '@/components/modals/TaskDetailsModal';
import { SessionDetailsModal } from '@/components/modals/SessionDetailsModal';
import { ExamDetailsModal } from '@/components/modals/ExamDetailsModal';
import { browserSupabase } from '@/lib/supabase/client';
import { check, getExam, getTask, loadDashboard, saveTask, setTaskCompleted } from '@/lib/workspace/data';
import type { ExamData, SessionData, TaskData } from '@/types';
import { useResource } from './useResource';
import { useWorkspace } from './WorkspaceContext';

export function DashboardPanel() {
  const { user, subjects, zone, notify, notifications, refreshReminders, invalidateCache, setPendingTasks } = useWorkspace();
  const router = useRouter();
  const load = useCallback(() => loadDashboard(browserSupabase(), subjects, zone), [subjects, zone]);
  const data = useResource(load, 0, {
    ownerId: user.id,
    key: `dashboard:${zone}`,
    staleTimeMs: 30_000,
  });
  useEffect(() => {
    if (data.value) setPendingTasks(data.value.pending);
  }, [data.value, setPendingTasks]);
  const [newTask, setNewTask] = useState(false);
  const [selectedTask, setSelectedTask] = useState<TaskData>();
  const [session, setSession] = useState<SessionData>();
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
    await setTaskCompleted(browserSupabase(), task.id, !task.completed);
    setSelectedTask(undefined);
    refresh();
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      {(data.error || error) && <p role="alert" className="px-4 py-2 text-sm text-rose-300">{data.error || error} <button className="underline" onClick={() => { setError(''); refresh(); }}>Retry</button></p>}
      {!data.value && data.pending && <p role="status" className="p-6 text-sm text-zinc-400">Loading dashboard…</p>}
      {data.value && <DashboardView {...data.value}
        notifications={notifications} onNavigateToNotifications={() => router.push('/notifications')}
        onOpenNewTask={() => setNewTask(true)}
        onSelectTask={(task) => { if (task.id) void perform(async () => setSelectedTask(await getTask(browserSupabase(), task.id!, subjects))); }}
        onSelectSession={setSession}
        onSelectExam={(item) => void perform(async () => {
          const client = browserSupabase();
          const row = check(await client.from('calendar_events').select('*').eq('id', item.id).single());
          if (row) setExam(await getExam(client, row, subjects, zone));
        })}
        onToggleTask={(task) => void perform(() => toggle(task))}
        onNavigateToTasks={() => router.push('/tasks')}
        onNavigateToCalendar={() => router.push('/calendar')} />}
      {newTask && data.value && <NewTaskModal isOpen subjects={subjects} initialDate={data.value.date}
        onClose={() => setNewTask(false)} onSubmit={async (task) => {
          await saveTask(browserSupabase(), task);
          refresh();
          notify('Task created.');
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
      {session && <SessionDetailsModal isOpen session={session} onClose={() => setSession(undefined)}
        onEdit={() => openCalendarAction(session, 'edit')}
        onDelete={() => openCalendarAction(session, 'delete')} />}
      {exam && <ExamDetailsModal isOpen exam={exam} onClose={() => setExam(undefined)}
        onEdit={() => openCalendarAction(exam, 'edit')} onDelete={() => openCalendarAction(exam, 'delete')} />}
    </div>
  );
}
