'use client';

import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { TasksView, type TaskFilter } from '@/components/tasks/TasksView';
import { browserSupabase } from '@/lib/supabase/client';
import { check, getTask, loadTasksPage, saveTask, setTaskCompleted, toTask, type TaskPageData } from '@/lib/workspace/data';
import type { TaskData } from '@/types';
import { useResource } from './useResource';
import { useWorkspace } from './WorkspaceContext';

const NewTaskModal = lazy(() =>
  import('@/components/modals/NewTaskModal').then((m) => ({ default: m.NewTaskModal })),
);
const TaskDetailsModal = lazy(() =>
  import('@/components/modals/TaskDetailsModal').then((m) => ({ default: m.TaskDetailsModal })),
);
const DeleteTaskModal = lazy(() =>
  import('@/components/modals/DeleteTaskModal').then((m) => ({ default: m.DeleteTaskModal })),
);

function readPage(filter: TaskFilter, cursor?: TaskPageData['nextCursor']) {
  return loadTasksPage(browserSupabase(), filter, cursor);
}

export function TasksPanel({
  initialTask,
  initialPage,
}: {
  initialTask?: string;
  initialPage?: TaskPageData;
}) {
  const { user, subjects, notify, refreshReminders, invalidateCache, setPendingTasks } = useWorkspace();
  const searchParams = useSearchParams();
  const requestedFilter = searchParams?.get('filter');
  const filter: TaskFilter = requestedFilter === 'completed' || requestedFilter === 'all' ? requestedFilter : 'pending';
  const [extra, setExtra] = useState<TaskPageData[]>([]);
  const [loadingMore, setLoadingMore] = useState(false);
  const [selected, setSelected] = useState<TaskData>();
  const [taskEditor, setTaskEditor] = useState<{ task?: TaskData }>();
  const [deleting, setDeleting] = useState<TaskData>();
  const [error, setError] = useState('');
  const openedInitialTask = useRef<string | undefined>(undefined);
  const pageRevision = useRef(0);
  const load = useCallback(() => readPage(filter), [filter]);
  const initial = useResource(load, 0, {
    ownerId: user.id,
    key: `tasks:page:${filter}`,
    staleTimeMs: 30_000,
    initialData: initialPage?.filter === filter ? initialPage : undefined,
  });
  useEffect(() => {
    if (initial.value) setPendingTasks(initial.value.pendingCount);
  }, [initial.value, setPendingTasks]);
  const currentExtras = extra.filter((page) => page.filter === filter);
  const lastPage = currentExtras.at(-1) ?? initial.value;

  useEffect(() => {
    if (!initialTask || openedInitialTask.current === initialTask || !/^[a-f0-9-]{36}$/i.test(initialTask)) return;
    let active = true;
    void getTask(browserSupabase(), initialTask, subjects).then(
      (task) => {
        if (active) {
          openedInitialTask.current = initialTask;
          setSelected(task);
        }
      },
      (cause: unknown) => { if (active) setError(cause instanceof Error ? cause.message : 'Could not open the task.'); },
    );
    return () => { active = false; };
  }, [initialTask, subjects]);

  async function perform(operation: () => Promise<void>) {
    setError('');
    try { await operation(); } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not update the task.'); }
  }

  function reload() {
    pageRevision.current += 1;
    setExtra([]);
    invalidateCache(['tasks:', 'dashboard:']);
    initial.refresh();
    refreshReminders();
  }

  async function toggle(task: TaskData) {
    if (!task.id) return;
    await setTaskCompleted(browserSupabase(), task.id, !task.completed);
    if (selected?.id === task.id) setSelected({ ...selected, id: task.id, completed: !task.completed });
    reload();
  }

  function open(task: TaskData, editing: boolean) {
    const id = task.id;
    if (!id) return;
    void perform(async () => {
      const full = await getTask(browserSupabase(), id, subjects);
      if (editing) setTaskEditor({ task: full });
      else setSelected(full);
    });
  }

  function loadMore() {
    if (!lastPage?.nextCursor || lastPage.filter !== filter || loadingMore) return;
    const cursor = lastPage.nextCursor;
    const revision = pageRevision.current;
    setLoadingMore(true);
    void perform(async () => {
      try {
        const page = await readPage(filter, cursor);
        if (revision === pageRevision.current) setExtra((pages) => [...pages, page]);
      }
      finally { setLoadingMore(false); }
    });
  }

  const rows = initial.value
    ? [...initial.value.items, ...currentExtras.flatMap((page) => page.items)]
    : [];
  const unique = Array.from(new Map(rows.map((row) => [row.id, row])).values())
    .filter((row) => filter === 'all' || row.completed === (filter === 'completed'));

  return (
    <div className="flex h-full min-h-0 flex-col">
      {(error || initial.error) && <p role="alert" className="px-4 py-2 text-sm text-rose-300">{error || initial.error} <button className="underline" type="button" onClick={() => { setError(''); reload(); }}>Retry</button></p>}
      {!initial.value && initial.pending && <p role="status" className="p-6 text-sm text-zinc-400">Loading tasks…</p>}
      {initial.value && <TasksView tasks={unique.map((row) => toTask(row, subjects))}
        workspaceDate={initial.value.workspaceDate} pendingCount={initial.value.pendingCount} completedCount={initial.value.completedCount}
        filter={filter} onFilter={(value) => {
          pageRevision.current += 1;
          setExtra([]);
          const url = new URL(window.location.href);
          url.searchParams.set('filter', value);
          window.history.replaceState(null, '', url.pathname + url.search);
        }}
        onOpenNewTask={() => setTaskEditor({})}
        onSelectTask={(task) => open(task, false)} onToggleTask={async (task) => {
          setError('');
          try { await toggle(task); } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'Could not update the task.');
            throw cause;
          }
        }}
        onEditTask={(task) => open(task, true)} onDeleteTask={(task) => { setError(''); setDeleting(task); }}
        onLoadMore={lastPage?.nextCursor && lastPage.filter === filter && !loadingMore && !initial.pending ? loadMore : undefined} />}
      <Suspense fallback={null}>
        {taskEditor && initial.value && <NewTaskModal isOpen task={taskEditor.task} subjects={subjects} initialDate={initial.value.workspaceDate}
          onClose={() => setTaskEditor(undefined)} onSubmit={async (task) => {
            await saveTask(browserSupabase(), task);
            reload();
            notify(taskEditor.task ? 'Task updated.' : 'Task created.');
          }} />}
        {selected && <TaskDetailsModal isOpen task={selected} onClose={() => setSelected(undefined)}
          onComplete={() => void perform(() => toggle(selected))}
          onSubtaskChange={(id, completed) => void perform(async () => {
            const updated = check(await browserSupabase().from('subtasks').update({ completed }).eq('id', id).select('id').maybeSingle());
            if (!updated) throw new Error('That subtask is no longer available.');
            setSelected((current) => current && current.id === selected.id ? {
              ...current,
              subtasks: current.subtasks?.map((step) => step.id === id ? { ...step, completed } : step),
            } : current);
          })}
          onDelete={() => { setDeleting(selected); setSelected(undefined); }} />}
        {deleting && <DeleteTaskModal isOpen task={deleting} onClose={() => setDeleting(undefined)}
          onConfirm={async (task) => {
            if (!task.id) throw new Error('That task is no longer available.');
            const changed = check(await browserSupabase().from('tasks').delete().eq('id', task.id).select('id').maybeSingle());
            if (!changed) throw new Error('That task is no longer available.');
            reload();
            notify('Task deleted.');
          }} />}
      </Suspense>
    </div>
  );
}
