import { requireWorkspaceUser } from '@/lib/workspace/requireWorkspaceUser';
import { Welcome } from './Welcome';

export default async function SplashPage({searchParams}:{searchParams:Promise<{view?:string}>}) {
  await requireWorkspaceUser();
  const {view} = await searchParams;
  return <Welcome destination={view === 'calendar' || view === 'flashcards' ? view : 'dashboard'} />;
}
