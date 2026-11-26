import { SubjectsPanel } from '@/components/workspace/SubjectsPanel';
import { requireWorkspaceUser } from '@/lib/workspace/requireWorkspaceUser';
import { readWorkspaceQuery, type WorkspaceRouteProps } from '@/lib/workspace/routeQuery';

export default async function SubjectsPage({ searchParams }: WorkspaceRouteProps) {
  await requireWorkspaceUser();
  const param = await readWorkspaceQuery(searchParams);
  const startNewSubject = param('new') === '1';
  return <SubjectsPanel key={startNewSubject ? 'new-subject' : 'subjects'} startNewSubject={startNewSubject} />;
}
