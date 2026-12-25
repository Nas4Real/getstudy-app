import { AiAssistantView } from '@/components/ai/AiAssistantView';
import { requireWorkspaceUser } from '@/lib/workspace/requireWorkspaceUser';

export default async function AssistantPage() {
  await requireWorkspaceUser();
  return <AiAssistantView />;
}
