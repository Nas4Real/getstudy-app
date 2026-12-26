import { Suspense } from 'react';
import { TasksPanel } from '@/components/workspace/TasksPanel';
import { loadTasksPage, type TaskPageData } from '@/lib/workspace/data';
import { getWorkspaceBootstrap } from '@/lib/workspace/requireWorkspaceUser';
import { readWorkspaceQuery, type WorkspaceRouteProps } from '@/lib/workspace/routeQuery';

async function TasksDataSection({
  client,
  filter,
  initialTask,
}: {
  client: Awaited<ReturnType<typeof getWorkspaceBootstrap>>['client'];
  filter: 'pending' | 'completed' | 'all';
  initialTask?: string;
}) {
  let initialPage: TaskPageData | undefined;
  try {
    initialPage = await loadTasksPage(client, filter);
  } catch {
    initialPage = undefined;
  }
  return <TasksPanel initialTask={initialTask} initialPage={initialPage} />;
}

export default async function TasksPage({ searchParams }: WorkspaceRouteProps) {
  // Auth gate runs strictly before any <Suspense> streaming boundary (H27).
  const [{ client }, param] = await Promise.all([
    getWorkspaceBootstrap(),
    readWorkspaceQuery(searchParams),
  ]);
  const requestedFilter = param('filter');
  const filter = requestedFilter === 'completed' || requestedFilter === 'all' ? requestedFilter : 'pending';
  return (
    <Suspense fallback={<p role="status" className="p-6 text-sm text-zinc-400">Loading tasks…</p>}>
      <TasksDataSection client={client} filter={filter} initialTask={param('task')} />
    </Suspense>
  );
}
