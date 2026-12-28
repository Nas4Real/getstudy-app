'use client';

import { useWorkspace } from '../workspace/WorkspaceContext';
import { browserSupabase } from '@/lib/supabase/client';
import { workspaceCache } from '@/lib/workspace/cache';
import { workspaceToday } from '@/lib/workspace/dates';
import {
  createFlashcard,
  deleteFlashcard,
  FLASHCARD_PAGE_SIZE,
  readFlashcardDeckSummary,
  readFlashcardsPage,
  readStudyFlashcards,
  recordFlashcardReviews,
  saveFlashcardNote,
  toFlashcardItem,
  updateFlashcard,
  type FlashcardCursor,
  type FlashcardDeckSummaryResult,
  type FlashcardDraftInput,
  type FlashcardRow,
} from '@/lib/workspace/flashcards';
import React, { useState, useEffect, useMemo, useCallback, useRef, lazy, Suspense } from 'react';
import { Plus, Play } from 'lucide-react';
import type { FlashcardItem, FlashcardMastery, StudyFilterOptions } from '../../types';
import { TableFlashcardsView, type ReviewFilter, type MasteryFilter } from './variants/TableFlashcardsView';

const FlashcardStudySession = lazy(() =>
  import('./FlashcardStudySession').then((m) => ({ default: m.FlashcardStudySession }))
);
const NewFlashcardModal = lazy(() =>
  import('../modals/NewFlashcardModal').then((m) => ({ default: m.NewFlashcardModal }))
);
import { FOCUS_RING, NUMERAL_STYLE as LANDING_NUMERAL_STYLE, SANS_STYLE as LANDING_SANS_STYLE } from '../common/uiTokens';
import { NotificationBell } from '../notifications/NotificationBell';

const EMPTY_SUMMARY: FlashcardDeckSummaryResult = {
  totalCards: 0,
  totalDueCount: 0,
  decks: [],
};

export interface InitialFlashcardsData {
  readonly today: string;
  readonly summary: FlashcardDeckSummaryResult;
  readonly firstPage: Awaited<ReturnType<typeof readFlashcardsPage>>;
}

const DEFAULT_FLASHCARD_FILTERS_KEY = JSON.stringify({
  deckId: null,
  reviewFilter: 'all',
  masteryFilter: 'all',
  hideMastered: false,
  search: '',
});

export function FlashcardsView({ initialData }: { readonly initialData?: InitialFlashcardsData } = {}) {
  const { user, subjects, notify: onShowToast, zone, setDueCards, invalidateCache } = useWorkspace();
  const today = workspaceToday(zone);
  const subjectsById = useMemo(() => new Map(subjects.map((s) => [s.id, s])), [subjects]);
  const hasMatchingInitial = Boolean(
    initialData &&
      initialData.today === today &&
      workspaceCache.canAcceptInitialData(user.id, `flashcards:summary:${today}`) &&
      workspaceCache.canAcceptInitialData(user.id, `flashcards:page1:${today}:${DEFAULT_FLASHCARD_FILTERS_KEY}`),
  );

  // Controlled server-backed filters
  const [selectedDeckId, setSelectedDeckId] = useState<string | null>(null);
  const [reviewFilter, setReviewFilter] = useState<ReviewFilter>('all');
  const [masteryFilter, setMasteryFilter] = useState<MasteryFilter>('all');
  const [hideMastered, setHideMastered] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');

  // Server-backed summary + paginated rows
  const [summary, setSummary] = useState<FlashcardDeckSummaryResult>(() =>
    hasMatchingInitial ? initialData!.summary : EMPTY_SUMMARY,
  );
  const [rows, setRows] = useState<FlashcardRow[]>(() =>
    hasMatchingInitial ? initialData!.firstPage.rows : [],
  );
  const [hasMore, setHasMore] = useState(() =>
    hasMatchingInitial ? initialData!.firstPage.hasMore : false,
  );
  const [nextCursor, setNextCursor] = useState<FlashcardCursor | null>(() =>
    hasMatchingInitial ? initialData!.firstPage.nextCursor : null,
  );
  const [initialLoaded, setInitialLoaded] = useState(() => hasMatchingInitial);
  const [loadingPage, setLoadingPage] = useState(() => !hasMatchingInitial);
  const [loadingMore, setLoadingMore] = useState(false);
  const [startingStudy, setStartingStudy] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [session, setSession] = useState<{ cards: FlashcardItem[]; title: string }>();
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingCard, setEditingCard] = useState<FlashcardItem | null>(null);
  const [defaultDeckId, setDefaultDeckId] = useState<string | undefined>(undefined);
  const [deletingCardId, setDeletingCardId] = useState<string | null>(null);
  const deletingIdsRef = useRef<Set<string>>(new Set());
  const requestSeqRef = useRef(0);
  const initialLoadedRef = useRef(hasMatchingInitial);
  const startingStudyRef = useRef(false);
  const mountedRef = useRef(true);
  const seededInitialRef = useRef<InitialFlashcardsData | undefined>(undefined);

  useEffect(() => {
    if (hasMatchingInitial && initialData && seededInitialRef.current !== initialData) {
      seededInitialRef.current = initialData;
      workspaceCache.seed(user.id, `flashcards:summary:${today}`, initialData.summary, { staleTimeMs: 30_000 });
      workspaceCache.seed(
        user.id,
        `flashcards:page1:${today}:${DEFAULT_FLASHCARD_FILTERS_KEY}`,
        initialData.firstPage,
        { staleTimeMs: 30_000 },
      );
    }
  }, [hasMatchingInitial, initialData, user.id, today]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const searchPending = searchQuery.trim() !== debouncedSearch;

  // Debounce free-text search to avoid firing an RPC on every keystroke
  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (trimmed === debouncedSearch) return;
    const handle = window.setTimeout(() => setDebouncedSearch(trimmed), trimmed === '' ? 0 : 220);
    return () => window.clearTimeout(handle);
  }, [searchQuery, debouncedSearch]);

  const currentFilters = useMemo(
    () => ({
      deckId: selectedDeckId,
      reviewFilter,
      masteryFilter: masteryFilter as 'all' | FlashcardMastery,
      hideMastered,
      search: debouncedSearch,
    }),
    [selectedDeckId, reviewFilter, masteryFilter, hideMastered, debouncedSearch],
  );

  const fetchSummaryAndFirstPage = useCallback(async (force = false) => {
    const seq = ++requestSeqRef.current;
    setLoadingMore(false);
    setLoadError(null);

    const summaryKey = `flashcards:summary:${today}`;
    const page1Key = `flashcards:page1:${today}:${JSON.stringify(currentFilters)}`;

    if (!force) {
      const cachedSummary = workspaceCache.peek<FlashcardDeckSummaryResult>(user.id, summaryKey);
      const cachedPage1 = workspaceCache.peek<Awaited<ReturnType<typeof readFlashcardsPage>>>(user.id, page1Key);
      if (cachedSummary?.fresh && cachedPage1?.fresh) {
        setSummary(cachedSummary.value);
        setRows(cachedPage1.value.rows);
        setHasMore(cachedPage1.value.hasMore);
        setNextCursor(cachedPage1.value.nextCursor);
        initialLoadedRef.current = true;
        setInitialLoaded(true);
        setDueCards(cachedSummary.value.totalDueCount);
        setLoadingPage(false);
        return;
      }
    }

    setLoadingPage(true);
    const dueCountKey = 'flashcards:dueCount:' + today;
    const dueGuard = workspaceCache.captureGuard(user.id, [dueCountKey]);
    try {
      const client = browserSupabase();
      const [nextSummary, firstPage] = await Promise.all([
        workspaceCache.fetch(
          user.id,
          summaryKey,
          () => readFlashcardDeckSummary(client, today, subjectsById),
          { staleTimeMs: 30_000, force },
        ),
        workspaceCache.fetch(
          user.id,
          page1Key,
          () => readFlashcardsPage(client, today, currentFilters, null, FLASHCARD_PAGE_SIZE),
          { staleTimeMs: 30_000, force },
        ),
      ]);
      if (!mountedRef.current || seq !== requestSeqRef.current) return;
      workspaceCache.setIfFresh(user.id, dueCountKey, nextSummary.totalDueCount, dueGuard, {
        staleTimeMs: 30_000,
      });
      setSummary(nextSummary);
      setRows(firstPage.rows);
      setHasMore(firstPage.hasMore);
      setNextCursor(firstPage.nextCursor);
      initialLoadedRef.current = true;
      setInitialLoaded(true);
      setDueCards(nextSummary.totalDueCount);
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      const message = err instanceof Error ? err.message : 'Unable to load flashcards.';
      setLoadError(message);
      if (initialLoadedRef.current) {
        onShowToast('Could not refresh flashcards. Please try again.');
      }
    } finally {
      if (seq === requestSeqRef.current) {
        setLoadingPage(false);
      }
    }
  }, [user.id, today, subjectsById, currentFilters, setDueCards, onShowToast]);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (active) void fetchSummaryAndFirstPage();
    });
    return () => {
      active = false;
    };
  }, [fetchSummaryAndFirstPage]);

  useEffect(() => {
    if (!initialLoaded || !selectedDeckId || summary.decks.some((d) => d.id === selectedDeckId)) {
      return;
    }
    let active = true;
    queueMicrotask(() => {
      if (active) setSelectedDeckId(null);
    });
    return () => {
      active = false;
    };
  }, [initialLoaded, selectedDeckId, summary.decks]);

  const handleLoadMore = useCallback(async () => {
    if (!hasMore || !nextCursor || loadingMore || loadingPage || searchPending) return;
    const seq = requestSeqRef.current;
    setLoadingMore(true);
    try {
      const page = await readFlashcardsPage(
        browserSupabase(),
        today,
        currentFilters,
        nextCursor,
        FLASHCARD_PAGE_SIZE,
      );
      if (seq !== requestSeqRef.current) return;
      setRows((prev) => {
        const seen = new Set(prev.map((row) => row.id));
        const appended = page.rows.filter((row) => !seen.has(row.id));
        return [...prev, ...appended];
      });
      setHasMore(page.hasMore);
      setNextCursor(page.nextCursor);
    } catch {
      if (seq !== requestSeqRef.current) return;
      onShowToast('Could not load more flashcards. Please try again.');
    } finally {
      if (seq === requestSeqRef.current) {
        setLoadingMore(false);
      }
    }
  }, [hasMore, nextCursor, loadingMore, loadingPage, searchPending, today, currentFilters, onShowToast]);

  const cards = useMemo(
    () => rows.map((row) => toFlashcardItem(row, subjectsById, today)),
    [rows, subjectsById, today],
  );

  function openCreateModal(defaultSubjectName?: string) {
    setEditingCard(null);
    const matched = defaultSubjectName
      ? subjects.find((s) => s.name === defaultSubjectName)?.id
      : undefined;
    setDefaultDeckId(matched);
    setIsModalOpen(true);
  }

  const openEditModal = useCallback((card: FlashcardItem) => {
    setEditingCard(card);
    setDefaultDeckId(card.deckId);
    setIsModalOpen(true);
  }, []);

  function closeModal() {
    setIsModalOpen(false);
    setEditingCard(null);
    setDefaultDeckId(undefined);
  }

  async function handleSaveCard(input: FlashcardDraftInput): Promise<boolean> {
    try {
      const client = browserSupabase();
      if (editingCard) {
        const previousCard = editingCard;
        const previousInput: FlashcardDraftInput = {
          deckId: previousCard.deckId,
          front: previousCard.front,
          back: previousCard.back,
          formula: previousCard.formula,
          tags: previousCard.tags,
          chapterNumber: previousCard.chapterNumber,
        };
        const updated = await updateFlashcard(client, previousCard.id, input);
        invalidateCache(['flashcards:']);
        await fetchSummaryAndFirstPage(true);
        onShowToast('Flashcard updated', {
          kind: 'modify',
          subtitle: updated.front,
          undo: {
            restoredMessage: 'Flashcard restored',
            onUndo: async () => {
              await updateFlashcard(browserSupabase(), previousCard.id, previousInput);
              invalidateCache(['flashcards:']);
              await fetchSummaryAndFirstPage(true);
            },
          },
        });
      } else {
        const created = await createFlashcard(client, input, today);
        invalidateCache(['flashcards:']);
        await fetchSummaryAndFirstPage(true);
        onShowToast('Flashcard created', {
          kind: 'create',
          subtitle: created.front,
          undo: {
            restoredMessage: 'Flashcard removed',
            onUndo: async () => {
              await deleteFlashcard(browserSupabase(), created.id);
              invalidateCache(['flashcards:']);
              await fetchSummaryAndFirstPage(true);
            },
          },
        });
      }
      return true;
    } catch {
      onShowToast(
        editingCard
          ? 'Could not update flashcard. Please try again.'
          : 'Could not save flashcard. Please try again.',
        'error',
      );
      return false;
    }
  }

  const handleDeleteCard = useCallback(async (card: FlashcardItem): Promise<boolean> => {
    if (deletingIdsRef.current.has(card.id)) return false;
    deletingIdsRef.current.add(card.id);
    setDeletingCardId(card.id);
    try {
      const client = browserSupabase();
      const snapshot = rows.find((row) => row.id === card.id);
      await deleteFlashcard(client, card.id);
      invalidateCache(['flashcards:']);
      await fetchSummaryAndFirstPage(true);
      onShowToast('Flashcard deleted', {
        kind: 'delete',
        subtitle: card.front,
        undo: {
          restoredMessage: 'Flashcard restored',
          onUndo: async () => {
            const undoClient = browserSupabase();
            if (snapshot) {
              const { error } = await undoClient.from('flashcards').insert({
                subject_id: snapshot.subject_id,
                front: snapshot.front,
                back: snapshot.back,
                formula: snapshot.formula,
                tags: snapshot.tags,
                chapter_number: snapshot.chapter_number,
                mastery: snapshot.mastery,
                next_review_date: snapshot.next_review_date,
                review_count: snapshot.review_count,
                correct_count: snapshot.correct_count,
                streak: snapshot.streak,
                note: snapshot.note,
              });
              if (error) throw new Error(error.message);
            } else {
              await createFlashcard(
                undoClient,
                {
                  deckId: card.deckId,
                  front: card.front,
                  back: card.back,
                  formula: card.formula,
                  tags: card.tags,
                  chapterNumber: card.chapterNumber,
                },
                today,
              );
            }
            invalidateCache(['flashcards:']);
            await fetchSummaryAndFirstPage(true);
          },
        },
      });
      return true;
    } catch {
      onShowToast('Could not delete flashcard. Please try again.', 'error');
      return false;
    } finally {
      deletingIdsRef.current.delete(card.id);
      setDeletingCardId((prev) => (prev === card.id ? null : prev));
    }
  }, [rows, today, onShowToast, invalidateCache, fetchSummaryAndFirstPage]);

  const handleSaveNote = useCallback(async (cardId: string, note: string): Promise<boolean> => {
    try {
      const updated = await saveFlashcardNote(browserSupabase(), cardId, note);
      invalidateCache(['flashcards:']);
      setRows((prev) => prev.map((row) => (row.id === updated.id ? updated : row)));
      return true;
    } catch {
      return false;
    }
  }, [invalidateCache]);

  const handleStartStudy = useCallback(
    async (deckId?: string, options?: StudyFilterOptions) => {
      if (startingStudyRef.current) return;
      startingStudyRef.current = true;
      setStartingStudy(true);
      try {
        const studyRows = await readStudyFlashcards(browserSupabase(), today, deckId, options);
        const pool = studyRows.map((row) => toFlashcardItem(row, subjectsById, today));
        if (pool.length > 0) {
          setSession({
            cards: pool,
            title: options?.customTitle ?? (deckId ? pool[0].subject : 'Daily Review Session'),
          });
        } else {
          onShowToast('No matching flashcards are available to study.');
        }
      } catch {
        onShowToast('Could not start study session. Please try again.');
      } finally {
        startingStudyRef.current = false;
        setStartingStudy(false);
      }
    },
    [today, subjectsById, onShowToast],
  );

  const handleStartStudyClick = useCallback(
    (deckId?: string, options?: StudyFilterOptions) => {
      void handleStartStudy(deckId, options);
    },
    [handleStartStudy],
  );

  const handleFinishSession = useCallback(
    async (
      results: Record<string, 'correct' | 'incorrect'>,
      submission: { id: string; date: string },
    ): Promise<boolean> => {
      if (Object.keys(results).length === 0) return true;
      try {
        const client = browserSupabase();
        const updatedRows = await recordFlashcardReviews(client, results, submission);
        invalidateCache(['flashcards:']);
        const byId = new Map(updatedRows.map((row) => [row.id, row]));
        setRows((prev) => prev.map((row) => byId.get(row.id) ?? row));
        try {
          const summaryKey = `flashcards:summary:${today}`;
          const dueKey = 'flashcards:dueCount:' + today;
          const summaryGuard = workspaceCache.captureGuard(user.id, [summaryKey, dueKey]);
          const refreshedSummary = await readFlashcardDeckSummary(client, today, subjectsById);
          if (!mountedRef.current) return true;
          workspaceCache.setIfFresh(user.id, summaryKey, refreshedSummary, summaryGuard, {
            staleTimeMs: 30_000,
          });
          workspaceCache.setIfFresh(user.id, dueKey, refreshedSummary.totalDueCount, summaryGuard, {
            staleTimeMs: 30_000,
          });
          setSummary(refreshedSummary);
          setDueCards(refreshedSummary.totalDueCount);
        } catch {
          // Reviews already committed; summary will refresh again on session exit.
        }
        return true;
      } catch {
        onShowToast('Could not save review progress. Please try again.');
        return false;
      }
    },
    [onShowToast, today, subjectsById, setDueCards, invalidateCache, user.id],
  );

  if (session) {
    return (
      <Suspense fallback={<div role="status" className="p-6">Loading cards…</div>}>
        <FlashcardStudySession
          cards={session.cards}
          deckName={session.title}
          onSaveNote={handleSaveNote}
          today={today}
          onFinish={handleFinishSession}
          onExit={() => {
            setSession(undefined);
            void fetchSummaryAndFirstPage(true);
          }}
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
      {/* 1. Master Header */}
      <header className="px-4 sm:px-8 pt-6 sm:pt-8 pb-5 shrink-0 flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/[0.08] bg-black/95 sticky top-0 z-30">
        <div className="min-w-0">
          <h1 className="text-[30px] sm:text-[34px] font-extrabold tracking-[-0.025em] text-white leading-none mb-2">
            Flashcards
          </h1>
          <p className="text-[15.5px] font-medium text-zinc-200 leading-snug">
            Spaced-repetition decks synced to your account.
          </p>
        </div>

        <div className="flex items-center gap-2.5 sm:gap-3 w-full sm:w-auto justify-end shrink-0">
          <NotificationBell />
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
            onClick={() => void handleStartStudy()}
            disabled={summary.totalDueCount === 0 || startingStudy}
            className={`flex-1 sm:flex-initial justify-center bg-white hover:bg-zinc-200 text-black px-5 sm:px-6 py-2.5 rounded-full text-sm font-bold flex items-center gap-2 transition-all shadow-sm active:scale-95 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap shrink-0 ${FOCUS_RING}`}
          >
            <Play className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
            <span>
              {startingStudy ? 'Preparing…' : 'Study Due'}{' '}
              <span style={LANDING_NUMERAL_STYLE} className="tabular-nums">
                ({summary.totalDueCount})
              </span>
            </span>
          </button>
        </div>
      </header>

      {/* 2. Active Body */}
      {!initialLoaded && loadingPage ? (
        <div role="status" className="flex-1 flex items-center justify-center p-8 text-white/55 text-sm">
          Loading flashcards…
        </div>
      ) : !initialLoaded && loadError ? (
        <div role="alert" className="flex-1 flex flex-col items-center justify-center gap-4 p-8 text-center">
          <p className="text-sm text-rose-300">Could not load flashcards: {loadError}</p>
          <button
            type="button"
            onClick={() => void fetchSummaryAndFirstPage(true)}
            className={`px-5 py-2.5 rounded-full bg-white text-black text-sm font-bold cursor-pointer ${FOCUS_RING}`}
          >
            Retry
          </button>
        </div>
      ) : (
        <TableFlashcardsView
          decks={summary.decks}
          cards={cards}
          totalCardCount={summary.totalCards}
          today={today}
          isAllDone={false}
          selectedDeckId={selectedDeckId}
          onSelectDeck={setSelectedDeckId}
          reviewFilter={reviewFilter}
          onReviewFilterChange={setReviewFilter}
          masteryFilter={masteryFilter}
          onMasteryFilterChange={setMasteryFilter}
          hideMastered={hideMastered}
          onHideMasteredChange={setHideMastered}
          searchQuery={searchQuery}
          onSearchQueryChange={setSearchQuery}
          hasMore={hasMore}
          loadingMore={loadingMore}
          loadingCards={loadingPage || searchPending}
          onLoadMore={handleLoadMore}
          onStartStudy={handleStartStudyClick}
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
