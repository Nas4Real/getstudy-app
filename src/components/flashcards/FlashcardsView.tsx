'use client';

import { useWorkspace } from '../workspace/WorkspaceContext';
import { useResource } from '../workspace/useResource';
import { browserSupabase } from '@/lib/supabase/client';
import { workspaceToday } from '@/lib/workspace/dates';
import {
  createFlashcard,
  deleteFlashcard,
  readWorkspaceFlashcards,
  recordFlashcardReviews,
  saveFlashcardNote,
  toFlashcardItem,
  updateFlashcard,
  type FlashcardDraftInput,
  type FlashcardRow,
} from '@/lib/workspace/flashcards';
import React, { useState, useEffect, useMemo, useCallback, useRef, lazy, Suspense } from 'react';
import { Plus, Play } from 'lucide-react';
import type { FlashcardDeck, FlashcardItem, StudyFilterOptions } from '../../types';
import { TableFlashcardsView } from './variants/TableFlashcardsView';

const FlashcardStudySession = lazy(() =>
  import('./FlashcardStudySession').then((m) => ({ default: m.FlashcardStudySession }))
);
const NewFlashcardModal = lazy(() =>
  import('../modals/NewFlashcardModal').then((m) => ({ default: m.NewFlashcardModal }))
);

const LANDING_SANS_STYLE: React.CSSProperties = {
  fontFamily: '"Plus Jakarta Sans", sans-serif',
};

const LANDING_NUMERAL_STYLE: React.CSSProperties = {
  fontFamily: '"Space Grotesk", "Plus Jakarta Sans", sans-serif',
};

const FOCUS_RING =
  'focus:outline-none focus-visible:ring-2 focus-visible:ring-white/45 focus-visible:ring-offset-1 focus-visible:ring-offset-black';

export function FlashcardsView() {
  const { subjects, notify: onShowToast, zone, setDueCards } = useWorkspace();
  const today = workspaceToday(zone);
  const loadCards = useCallback(() => readWorkspaceFlashcards(browserSupabase()), []);
  const resource = useResource(loadCards);
  const [rows, setRows] = useState<FlashcardRow[]>([]);
  const [session, setSession] = useState<{ cards: FlashcardItem[]; title: string }>();
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingCard, setEditingCard] = useState<FlashcardItem | null>(null);
  const [defaultDeckId, setDefaultDeckId] = useState<string | undefined>(undefined);
  const [deletingCardId, setDeletingCardId] = useState<string | null>(null);
  const deletingIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (resource.value) {
      setRows(resource.value);
    }
  }, [resource.value]);

  const cards = useMemo(
    () => rows.map((row) => toFlashcardItem(row, subjects, today)),
    [rows, subjects, today],
  );

  const decks = useMemo(() => {
    const byId = new Map<string, FlashcardDeck>();
    for (const card of cards) {
      if (!byId.has(card.deckId)) {
        byId.set(card.deckId, {
          id: card.deckId,
          title: card.subject,
          subject: card.subject,
          subjectColor: card.subjectColor,
          icon: 'lucide:layers',
          totalCards: 0,
          dueCards: 0,
          masteredPercentage: 0,
          description: '',
        });
      }
    }
    return [...byId.values()];
  }, [cards]);

  const totalDueCount = useMemo(() => cards.filter((card) => card.due).length, [cards]);

  useEffect(() => {
    if (resource.value) {
      setDueCards(totalDueCount);
    }
  }, [resource.value, setDueCards, totalDueCount]);

  function openCreateModal(defaultSubjectName?: string) {
    setEditingCard(null);
    const matched = defaultSubjectName
      ? subjects.find((s) => s.name === defaultSubjectName)?.id
      : undefined;
    setDefaultDeckId(matched);
    setIsModalOpen(true);
  }

  function openEditModal(card: FlashcardItem) {
    setEditingCard(card);
    setDefaultDeckId(card.deckId);
    setIsModalOpen(true);
  }

  function closeModal() {
    setIsModalOpen(false);
    setEditingCard(null);
    setDefaultDeckId(undefined);
  }

  async function handleSaveCard(input: FlashcardDraftInput): Promise<boolean> {
    try {
      const client = browserSupabase();
      if (editingCard) {
        const updated = await updateFlashcard(client, editingCard.id, input);
        setRows((prev) => prev.map((row) => (row.id === updated.id ? updated : row)));
        onShowToast('Flashcard updated.');
      } else {
        const created = await createFlashcard(client, input, today);
        setRows((prev) => [created, ...prev]);
        onShowToast('Flashcard saved.');
      }
      return true;
    } catch {
      onShowToast(
        editingCard
          ? 'Could not update flashcard. Please try again.'
          : 'Could not save flashcard. Please try again.',
      );
      return false;
    }
  }

  async function handleDeleteCard(card: FlashcardItem): Promise<boolean> {
    if (deletingIdsRef.current.has(card.id)) return false;
    deletingIdsRef.current.add(card.id);
    setDeletingCardId(card.id);
    try {
      await deleteFlashcard(browserSupabase(), card.id);
      setRows((prev) => prev.filter((row) => row.id !== card.id));
      onShowToast('Flashcard deleted.');
      return true;
    } catch {
      onShowToast('Could not delete flashcard. Please try again.');
      return false;
    } finally {
      deletingIdsRef.current.delete(card.id);
      setDeletingCardId((prev) => (prev === card.id ? null : prev));
    }
  }

  const handleSaveNote = useCallback(async (cardId: string, note: string): Promise<boolean> => {
    try {
      const updated = await saveFlashcardNote(browserSupabase(), cardId, note);
      setRows((prev) => prev.map((row) => (row.id === updated.id ? updated : row)));
      return true;
    } catch {
      return false;
    }
  }, []);

  function handleStartStudy(deckId?: string, options?: StudyFilterOptions) {
    const dueOnly = options?.dueOnly ?? (!deckId && !options?.specificCardId);
    const pool = cards.filter(
      (card) =>
        (!deckId || card.deckId === deckId) &&
        (!options?.specificCardId || card.id === options.specificCardId) &&
        (!options?.formulasOnly || card.formula) &&
        (!options?.chapterNumber || card.chapterNumber === options.chapterNumber) &&
        (!dueOnly || card.due),
    );
    if (pool.length) {
      setSession({
        cards: pool,
        title: options?.customTitle ?? (deckId ? pool[0].subject : 'Daily Review Session'),
      });
    }
  }

  const handleFinishSession = useCallback(
    async (results: Record<string, 'correct' | 'incorrect'>): Promise<boolean> => {
      if (Object.keys(results).length === 0) return true;
      try {
        const updatedRows = await recordFlashcardReviews(browserSupabase(), results, today);
        const byId = new Map(updatedRows.map((row) => [row.id, row]));
        setRows((prev) => prev.map((row) => byId.get(row.id) ?? row));
        return true;
      } catch {
        onShowToast('Could not save review progress. Please try again.');
        return false;
      }
    },
    [today, onShowToast],
  );

  if (session) {
    return (
      <Suspense fallback={<div role="status" className="p-6">Loading cards…</div>}>
        <FlashcardStudySession
          cards={session.cards}
          deckName={session.title}
          onSaveNote={handleSaveNote}
          onFinish={handleFinishSession}
          onExit={() => setSession(undefined)}
          onShowToast={onShowToast}
        />
      </Suspense>
    );
  }

  return (
    <div
      id="page-flashcards"
      style={LANDING_SANS_STYLE}
      className="flex flex-col h-full w-full bg-black text-white relative overflow-hidden antialiased"
    >
      {/* 1. Master Header — Obsidian Design System matched to Subjects, Documents & Tasks */}
      <header className="px-4 sm:px-8 pt-6 sm:pt-8 pb-5 shrink-0 flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/[0.08] bg-black/95 sticky top-0 z-20">
        <div className="min-w-0">
          <h1 className="text-[28px] sm:text-[34px] font-bold text-white tracking-tight leading-none mb-2">
            Flashcards
          </h1>
          <p className="text-[15px] font-medium text-white/55">
            Spaced-repetition decks synced to your account.
          </p>
        </div>

        {/* Right: Primary Actions (Matched exactly to Dashboard, Tasks & SubjectsView) */}
        <div className="flex items-center gap-2.5 sm:gap-3 w-full sm:w-auto justify-end shrink-0">
          <button
            type="button"
            onClick={() => openCreateModal()}
            className={`flex-1 sm:flex-initial justify-center bg-[#000000] hover:bg-white/[0.06] text-white border border-white/[0.16] hover:border-white/30 px-5 sm:px-6 py-2.5 rounded-full text-sm font-bold flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap shrink-0 ${FOCUS_RING}`}
          >
            <Plus className="w-4 h-4 text-white/80" aria-hidden="true" />
            <span>New Card</span>
          </button>

          <button
            type="button"
            onClick={() => handleStartStudy()}
            disabled={totalDueCount === 0}
            className={`flex-1 sm:flex-initial justify-center bg-white hover:bg-zinc-200 text-black px-5 sm:px-6 py-2.5 rounded-full text-sm font-bold flex items-center gap-2 transition-all shadow-sm active:scale-95 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap shrink-0 ${FOCUS_RING}`}
          >
            <Play className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
            <span>
              Study Due{' '}
              <span style={LANDING_NUMERAL_STYLE} className="tabular-nums">
                ({totalDueCount})
              </span>
            </span>
          </button>
        </div>
      </header>

      {/* 2. Active Body — Loading / Error / Table Variant */}
      {resource.pending && !resource.value ? (
        <div role="status" className="flex-1 flex items-center justify-center p-8 text-white/55 text-sm">
          Loading flashcards…
        </div>
      ) : resource.error && !resource.value ? (
        <div role="alert" className="flex-1 flex flex-col items-center justify-center gap-4 p-8 text-center">
          <p className="text-sm text-rose-300">Could not load flashcards: {resource.error}</p>
          <button
            type="button"
            onClick={() => resource.refresh()}
            className={`px-5 py-2.5 rounded-full bg-white text-black text-sm font-bold cursor-pointer ${FOCUS_RING}`}
          >
            Retry
          </button>
        </div>
      ) : (
        <TableFlashcardsView
          decks={decks}
          cards={cards}
          today={today}
          isAllDone={false}
          onStartStudy={handleStartStudy}
          onOpenNewModal={openCreateModal}
          onEditCard={openEditModal}
          onDeleteCard={handleDeleteCard}
          deletingCardId={deletingCardId}
        />
      )}

      {isModalOpen && (
        <Suspense fallback={null}>
          <NewFlashcardModal
            isOpen={isModalOpen}
            subjects={subjects}
            initialCard={editingCard}
            defaultDeckId={defaultDeckId}
            onClose={closeModal}
            onSubmit={handleSaveCard}
          />
        </Suspense>
      )}
    </div>
  );
}
