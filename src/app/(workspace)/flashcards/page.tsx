import { FlashcardsView } from '@/components/flashcards/FlashcardsView';
import { requireWorkspaceUser } from '@/lib/workspace/requireWorkspaceUser';

export default async function FlashcardsPage() {
  await requireWorkspaceUser();
  return <FlashcardsView />;
}
