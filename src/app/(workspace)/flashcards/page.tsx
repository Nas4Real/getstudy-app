import { FlashcardsView, type InitialFlashcardsData } from '@/components/flashcards/FlashcardsView';
import { workspaceToday } from '@/lib/workspace/dates';
import {
  FLASHCARD_PAGE_SIZE,
  readFlashcardDeckSummary,
  readFlashcardsPage,
} from '@/lib/workspace/flashcards';
import { getWorkspaceBootstrap } from '@/lib/workspace/requireWorkspaceUser';

const DEFAULT_FLASHCARD_FILTERS = {
  deckId: null,
  reviewFilter: 'all' as const,
  masteryFilter: 'all' as const,
  hideMastered: false,
  search: '',
};

export default async function FlashcardsPage() {
  const { client, subjects, zone } = await getWorkspaceBootstrap();
  let initialData: InitialFlashcardsData | undefined;

  if (zone && subjects) {
    const today = workspaceToday(zone);
    const subjectsById = new Map(subjects.map((s) => [s.id, s]));
    const [summaryRes, pageRes] = await Promise.allSettled([
      readFlashcardDeckSummary(client, today, subjectsById),
      readFlashcardsPage(client, today, DEFAULT_FLASHCARD_FILTERS, null, FLASHCARD_PAGE_SIZE),
    ]);
    if (summaryRes.status === 'fulfilled' && pageRes.status === 'fulfilled') {
      initialData = {
        today,
        summary: summaryRes.value,
        firstPage: pageRes.value,
      };
    }
  }

  return <FlashcardsView initialData={initialData} />;
}
