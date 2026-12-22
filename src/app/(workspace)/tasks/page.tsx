import { TasksPanel } from '@/components/workspace/TasksPanel';
import { loadTasksPage, type TaskPageData } from '@/lib/workspace/data';
import { getWorkspaceBootstrap } from '@/lib/workspace/requireWorkspaceUser';
import { readWorkspaceQuery, type WorkspaceRouteProps } from '@/lib/workspace/routeQuery';

export default async function TasksPage({ searchParams }: WorkspaceRouteProps) {
  const [{ client }, param] = await Promise.all([
    getWorkspaceBootstrap(),
    readWorkspaceQuery(searchParams),
  ]);
  const requestedFilter = param('filter');
  const filter = requestedFilter === 'completed' || requestedFilter === 'all' ? requestedFilter : 'pending';
  let initialPage: TaskPageData | undefined;
  try {
    initialPage = await loadTasksPage(client, filter);
  } catch {
    initialPage = undefined;
  }
  return <TasksPanel initialTask={param('task')} initialPage={initialPage} />;
}
