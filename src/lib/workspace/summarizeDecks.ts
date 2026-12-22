import type { FlashcardDeck, FlashcardItem } from '@/types';

export interface SubjectDeckMeta {
  readonly id: string;
  readonly name: string;
  readonly color: string;
}

export interface FlashcardDeckSummaryResult {
  readonly totalCards: number;
  readonly totalDueCount: number;
  readonly decks: FlashcardDeck[];
}

export function mapDeckSummary(
  raw: unknown,
  subjectsById: ReadonlyMap<string, SubjectDeckMeta>,
  general: { readonly id: string; readonly name: string; readonly color: string } = {
    id: 'general',
    name: 'General',
    color: '#38bdf8',
  },
): FlashcardDeckSummaryResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { totalCards: 0, totalDueCount: 0, decks: [] };
  }
  const obj = raw as Record<string, unknown>;
  const rawDecks = Array.isArray(obj.decks) ? obj.decks : [];
  const merged = new Map<string, { deck: FlashcardDeck; mastered: number }>();

  for (const item of rawDecks) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    const subjectId = typeof entry.subjectId === 'string' ? entry.subjectId : null;
    const subject = subjectId ? subjectsById.get(subjectId) : undefined;
    const deckId = subject?.id ?? general.id;
    const total = Math.max(0, Number(entry.totalCards) || 0);
    const due = Math.max(0, Number(entry.dueCards) || 0);
    const mastered = Math.max(0, Number(entry.masteredCards) || 0);
    if (total === 0) continue;

    const existing = merged.get(deckId);
    if (existing) {
      existing.deck.totalCards += total;
      existing.deck.dueCards += due;
      existing.mastered += mastered;
    } else {
      merged.set(deckId, {
        deck: {
          id: deckId,
          title: subject?.name ?? general.name,
          subject: subject?.name ?? general.name,
          subjectColor: subject?.color ?? general.color,
          icon: 'layers',
          description: '',
          totalCards: total,
          dueCards: due,
          masteredPercentage: 0,
        },
        mastered,
      });
    }
  }

  const decks = Array.from(merged.values(), ({ deck, mastered }) => ({
    ...deck,
    masteredPercentage: deck.totalCards > 0 ? Math.round((mastered / deck.totalCards) * 100) : 0,
  }));

  return {
    totalCards: Math.max(0, Number(obj.totalCards) || 0),
    totalDueCount: Math.max(0, Number(obj.totalDueCount) || 0),
    decks,
  };
}

export function summarizeDecks(cards: readonly FlashcardItem[]) {
  const byId = new Map<string, { deck: FlashcardDeck; mastered: number }>();
  let totalDueCount = 0;
  for (const card of cards) {
    let group = byId.get(card.deckId);
    if (!group) {
      group = {
        deck: {
          id: card.deckId,
          title: card.subject,
          subject: card.subject,
          subjectColor: card.subjectColor,
          icon: 'layers',
          description: '',
          totalCards: 0,
          dueCards: 0,
          masteredPercentage: 0,
        },
        mastered: 0,
      };
      byId.set(card.deckId, group);
    }
    group.deck.totalCards++;
    if (card.due) {
      group.deck.dueCards++;
      totalDueCount++;
    }
    if (card.mastery === 'mastered') group.mastered++;
  }
  const decks = Array.from(byId.values(), ({ deck, mastered }) => ({
    ...deck,
    masteredPercentage: Math.round((mastered / deck.totalCards) * 100),
  }));
  return { decks, totalDueCount };
}
