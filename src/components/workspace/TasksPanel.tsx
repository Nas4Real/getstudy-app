'use client';

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  const currentExtras = useMemo(
    () => extra.filter((page) => page.filter === filter),
    [extra, filter],
  );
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

  const perform = useCallback(async (operation: () => Promise<void>) => {
    setError('');
    try { await operation(); } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not update the task.'); }
  }, []);

  const refreshInitial = initial.refresh;
  const reload = useCallback(() => {
    pageRevision.current += 1;
    setExtra([]);
    invalidateCache(['tasks:', 'dashboard:']);
    refreshInitial();
    refreshReminders();
  }, [invalidateCache, refreshInitial, refreshReminders]);

  const toggle = useCallback(async (task: TaskData) => {
    if (!task.id) return;
    const taskId = task.id;
    const previousCompleted = Boolean(task.completed);
    const nextCompleted = !previousCompleted;
    await setTaskCompleted(browserSupabase(), taskId, nextCompleted);
    setSelected((current) =>
      current && current.id === taskId
        ? { ...current, id: taskId, completed: nextCompleted }
        : current,
    );
    reload();
    notify(nextCompleted ? 'Task completed' : 'Task reopened', {
      kind: nextCompleted ? 'complete' : 'modify',
      subtitle: task.title,
      undo: {
        restoredMessage: previousCompleted ? 'Task marked completed' : 'Task reopened',
        onUndo: async () => {
          await setTaskCompleted(browserSupabase(), taskId, previousCompleted);
          setSelected((current) =>
            current && current.id === taskId
              ? { ...current, id: taskId, completed: previousCompleted }
              : current,
          );
          reload();
        },
      },
    });
  }, [notify, reload]);

  const open = useCallback((task: TaskData, editing: boolean) => {
    const id = task.id;
    if (!id) return;
    void perform(async () => {
      const full = await getTask(browserSupabase(), id, subjects);
      if (editing) setTaskEditor({ task: full });
      else setSelected(full);
    });
  }, [perform, subjects]);

  const loadMore = useCallback(() => {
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
  }, [lastPage, filter, loadingMore, perform]);

  const mappedTasks = useMemo(() => {
    if (!initial.value) return [];
    const rows = [...initial.value.items, ...currentExtras.flatMap((page) => page.items)];
    return Array.from(new Map(rows.map((row) => [row.id, row])).values())
      .filter((row) => filter === 'all' || row.completed === (filter === 'completed'))
      .map((row) => toTask(row, subjects));
  }, [initial.value, currentExtras, filter, subjects]);

  const handleFilter = useCallback((value: TaskFilter) => {
    pageRevision.current += 1;
    setExtra([]);
    const url = new URL(window.location.href);
    url.searchParams.set('filter', value);
    window.history.replaceState(null, '', url.pathname + url.search);
  }, []);

  const handleOpenNewTask = useCallback(() => setTaskEditor({}), []);
  const handleSelectTask = useCallback((task: TaskData) => open(task, false), [open]);
  const handleToggleTask = useCallback(async (task: TaskData) => {
    setError('');
    try { await toggle(task); } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not update the task.');
      throw cause;
    }
  }, [toggle]);
  const handleEditTask = useCallback((task: TaskData) => open(task, true), [open]);
  const handleDeleteTask = useCallback((task: TaskData) => { setError(''); setDeleting(task); }, []);

  return (
    <div className="flex h-full min-h-0 flex-col">
      {(error || initial.error) && <p role="alert" className="px-4 py-2 text-sm text-rose-300">{error || initial.error} <button className="underline" type="button" onClick={() => { setError(''); reload(); }}>Retry</button></p>}
      {!initial.value && initial.pending && <p role="status" className="p-6 text-sm text-zinc-400">Loading tasks…</p>}
      {initial.value && <TasksView tasks={mappedTasks}
        workspaceDate={initial.value.workspaceDate} pendingCount={initial.value.pendingCount} completedCount={initial.value.completedCount}
        filter={filter} onFilter={handleFilter}
        onOpenNewTask={handleOpenNewTask}
        onSelectTask={handleSelectTask} onToggleTask={handleToggleTask}
        onEditTask={handleEditTask} onDeleteTask={handleDeleteTask}
        onLoadMore={lastPage?.nextCursor && lastPage.filter === filter && !loadingMore && !initial.pending ? loadMore : undefined} />}
      <Suspense fallback={null}>
        {taskEditor && initial.value && <NewTaskModal isOpen task={taskEditor.task} subjects={subjects} initialDate={initial.value.workspaceDate}
          onClose={() => setTaskEditor(undefined)} onSubmit={async (task) => {
            const previousTask = taskEditor.task;
            const savedId = await saveTask(browserSupabase(), task);
            reload();
            if (previousTask) {
              notify('Task updated', {
                kind: 'modify',
                subtitle: task.title,
                undo: {
                  restoredMessage: 'Task restored',
                  onUndo: async () => {
                    await saveTask(browserSupabase(), previousTask);
                    reload();
                  },
                },
              });
            } else {
              notify('Task created', {
                kind: 'create',
                subtitle: task.title,
                undo: {
                  restoredMessage: 'Task removed',
                  onUndo: async () => {
                    const removed = check(await browserSupabase().from('tasks').delete().eq('id', savedId).select('id').maybeSingle());
                    if (!removed) throw new Error('That task is no longer available.');
                    reload();
                  },
                },
              });
            }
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
            const client = browserSupabase();
            const snapshot = await getTask(client, task.id, subjects);
            const changed = check(await client.from('tasks').delete().eq('id', task.id).select('id').maybeSingle());
            if (!changed) throw new Error('That task is no longer available.');
            reload();
            notify('Task deleted', {
              kind: 'delete',
              subtitle: snapshot.title,
              undo: {
                restoredMessage: 'Task restored',
                onUndo: async () => {
                  const recreatedId = await saveTask(browserSupabase(), {
                    ...snapshot,
                    id: undefined,
                    subtasks: snapshot.subtasks?.map(({ text, completed }) => ({ id: '', text, completed })),
                  });
                  if (snapshot.completed) {
                    await setTaskCompleted(browserSupabase(), recreatedId, true);
                  }
                  reload();
                },
              },
            });
          }} />}
      </Suspense>
    </div>
  );
}
