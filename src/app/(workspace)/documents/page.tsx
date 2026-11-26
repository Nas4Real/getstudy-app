import { DocumentsView } from '@/components/documents/DocumentsView';
import { requireWorkspaceUser } from '@/lib/workspace/requireWorkspaceUser';

export default async function DocumentsPage() {
  await requireWorkspaceUser();
  return <DocumentsView />;
}
