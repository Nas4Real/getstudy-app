import { CalendarPanel } from '@/components/workspace/CalendarPanel';
import { requireWorkspaceUser } from '@/lib/workspace/requireWorkspaceUser';
import { readWorkspaceQuery, type WorkspaceRouteProps } from '@/lib/workspace/routeQuery';

export default async function CalendarPage({ searchParams }: WorkspaceRouteProps) {
  await requireWorkspaceUser();
  const param = await readWorkspaceQuery(searchParams);
  const date = param('date');
  const event = param('event');
  const requestedAction = param('action');
  const action = requestedAction === 'edit' || requestedAction === 'delete' ? requestedAction : undefined;
  const title = param('title');
  const subjectId = param('subject');
  const draft = param('new') === '1' && title && subjectId ? { title: title.slice(0, 240), subjectId } : undefined;
  return <CalendarPanel key={JSON.stringify([date, event, action, draft])} initialDate={date}
    initialEvent={event} initialAction={action} draft={draft} />;
}
