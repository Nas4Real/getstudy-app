import { SettingsView } from '@/components/settings/SettingsView';
import { requireWorkspaceUser } from '@/lib/workspace/requireWorkspaceUser';
import { readWorkspaceQuery, type WorkspaceRouteProps } from '@/lib/workspace/routeQuery';

export default async function SettingsPage({ searchParams }: WorkspaceRouteProps) {
  await requireWorkspaceUser();
  const param = await readWorkspaceQuery(searchParams);
  const openNotificationPreferences = param('notifications') === '1';
  return <SettingsView key={String(openNotificationPreferences)} openNotificationPreferences={openNotificationPreferences} />;
}
