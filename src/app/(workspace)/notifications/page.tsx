import { NotificationsView } from '@/components/notifications/NotificationsView';
import { requireWorkspaceUser } from '@/lib/workspace/requireWorkspaceUser';

export default async function NotificationsPage() {
  await requireWorkspaceUser();
  return <NotificationsView />;
}
