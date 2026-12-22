import { DocumentsView, type InitialDocumentsData } from '@/components/documents/DocumentsView';
import {
  readDirectoryFiles,
  readDirectoryFolders,
  readPendingUploads,
} from '@/lib/workspace/documents';
import { getWorkspaceBootstrap } from '@/lib/workspace/requireWorkspaceUser';

export default async function DocumentsPage() {
  const { client } = await getWorkspaceBootstrap();
  const rootQuery = { folderId: null, search: '', page: 0 };
  const [foldersRes, filesRes, pendingRes] = await Promise.allSettled([
    readDirectoryFolders(client, rootQuery),
    readDirectoryFiles(client, rootQuery),
    readPendingUploads(client, rootQuery),
  ]);

  const initialData: InitialDocumentsData = {
    folders: foldersRes.status === 'fulfilled' ? foldersRes.value : undefined,
    files: filesRes.status === 'fulfilled' ? filesRes.value : undefined,
    pending: pendingRes.status === 'fulfilled' ? pendingRes.value : undefined,
  };

  return <DocumentsView initialData={initialData} />;
}
