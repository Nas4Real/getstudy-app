import { WorkspaceAssistantView } from '@/components/workspace-assistant/WorkspaceAssistantView';
import { requireWorkspaceUser } from '@/lib/workspace/requireWorkspaceUser';

export default async function AssistantPage() {
  await requireWorkspaceUser();
  return <WorkspaceAssistantView />;
}
