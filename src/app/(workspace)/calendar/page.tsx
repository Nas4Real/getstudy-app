import { CalendarPanel } from '@/components/workspace/CalendarPanel';
import { getCalendarEvents, type EventRow } from '@/lib/workspace/data';
import { calendarRange, isValidIsoDate, workspaceToday } from '@/lib/workspace/dates';
import { getWorkspaceBootstrap } from '@/lib/workspace/requireWorkspaceUser';
import { readWorkspaceQuery, type WorkspaceRouteProps } from '@/lib/workspace/routeQuery';

export default async function CalendarPage({ searchParams }: WorkspaceRouteProps) {
  const [{ client, zone }, param] = await Promise.all([
    getWorkspaceBootstrap(),
    readWorkspaceQuery(searchParams),
  ]);
  const date = param('date');
  const event = param('event');
  const requestedAction = param('action');
  const action = requestedAction === 'edit' || requestedAction === 'delete' ? requestedAction : undefined;
  const title = param('title');
  const subjectId = param('subject');
  const draft = param('new') === '1' && title && subjectId ? { title: title.slice(0, 240), subjectId } : undefined;

  let initialEvents: EventRow[] | undefined;
  let initialRangeKey: string | undefined;
  if (zone) {
    try {
      const effectiveDate = date && isValidIsoDate(date) ? date : workspaceToday(zone);
      const range = calendarRange(effectiveDate, 'week');
      initialEvents = await getCalendarEvents(client, range.from, range.through);
      initialRangeKey = `calendar:range:${range.from}:${range.through}`;
    } catch {
      initialEvents = undefined;
      initialRangeKey = undefined;
    }
  }

  return (
    <CalendarPanel
      key={JSON.stringify([date, event, action, draft])}
      initialDate={date}
      initialEvent={event}
      initialAction={action}
      draft={draft}
      initialEvents={initialEvents}
      initialRangeKey={initialRangeKey}
    />
  );
}
