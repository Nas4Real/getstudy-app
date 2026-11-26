import { TasksPanel } from '@/components/workspace/TasksPanel';
import { requireWorkspaceUser } from '@/lib/workspace/requireWorkspaceUser';
import { readWorkspaceQuery, type WorkspaceRouteProps } from '@/lib/workspace/routeQuery';

export default async function TasksPage({ searchParams }: WorkspaceRouteProps) {
  await requireWorkspaceUser();
  const param = await readWorkspaceQuery(searchParams);
  return <TasksPanel initialTask={param('task')} />;
}
