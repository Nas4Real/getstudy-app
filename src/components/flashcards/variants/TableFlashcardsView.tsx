import React, { useState, useMemo, useEffect, useRef } from 'react';
import {
  Search,
  X,
  Play,
  Plus,
  Check,
  ChevronRight,
  ChevronDown,
  SlidersHorizontal,
  ArrowUpDown,
  Layers,
  SearchX,
  Pencil,
  Trash2,
} from 'lucide-react';
import type { FlashcardDeck, FlashcardItem, FlashcardMastery, StudyFilterOptions } from '../../../types';
import { reviewInterval } from '../review';
import { RichMathText } from '../../common/LatexMath';
import { FOCUS_RING, NUMERAL_STYLE as LANDING_NUMERAL_STYLE, SANS_STYLE as LANDING_SANS_STYLE } from '../../common/uiTokens';

const MASTERY_META: Record<
  FlashcardMastery,
  { label: string; bars: number; barColor: string; textColor: string; rank: number }
> = {
  new: { label: 'New', bars: 0, barColor: 'bg-white/40', textColor: 'text-white/55', rank: 0 },
  learning: { label: 'Learning', bars: 1, barColor: 'bg-amber-400', textColor: 'text-amber-300', rank: 1 },
  review: { label: 'Review', bars: 2, barColor: 'bg-sky-400', textColor: 'text-sky-300', rank: 2 },
  mastered: { label: 'Mastered', bars: 3, barColor: 'bg-emerald-400', textColor: 'text-emerald-400', rank: 3 },
};

export type ReviewFilter = 'all' | 'due' | 'scheduled';
export type MasteryFilter = 'all' | FlashcardMastery;
type CardSortOption = 'due' | 'mastery' | 'subject' | 'prompt';

function getDeckTopic(deckTitle?: string): string {
  if (!deckTitle) return 'Core syllabus';
  const parts = deckTitle.split('—');
  return parts.length > 1 ? parts.slice(1).join('—').trim() : deckTitle.trim();
}

function getRetentionPercent(card: FlashcardItem, isAllDone: boolean): number | null {
  if (isAllDone) return 100;
  const reviews = Math.max(0, card.reviewCount);
  if (reviews === 0) return null;
  const correct = Math.max(0, Math.min(reviews, card.correctCount ?? card.streak));
  return Math.round((correct / reviews) * 100);
}

function getReviewScheduleTone(
  nextReviewDate: string,
  isDueNow: boolean,
  isAllDone: boolean,
  today?: string
): string {
  if (isAllDone) return 'text-emerald-400';

  const normalized = nextReviewDate.trim().toLowerCase();

  // Highest urgency: overdue or due right now
  if (
    isDueNow ||
    normalized.includes('overdue') ||
    normalized.includes('yesterday') ||
    normalized.includes('ago')
  ) {
    return 'text-rose-400';
  }

  // ISO date (YYYY-MM-DD): compute actual day delta against workspace today
  if (/^\d{4}-\d{2}-\d{2}$/.test(normalized)) {
    const baseDate = today && /^\d{4}-\d{2}-\d{2}$/.test(today)
      ? today
      : new Date().toISOString().slice(0, 10);
    const deltaDays = Math.round(
      (Date.parse(`${normalized}T00:00:00Z`) - Date.parse(`${baseDate}T00:00:00Z`)) / 86_400_000
    );
    if (deltaDays <= 0) return 'text-rose-400';
    if (deltaDays <= 3) return 'text-amber-300';
    if (deltaDays <= 6) return 'text-sky-300';
    return 'text-emerald-400';
  }

  // Parse day/week/month offsets (e.g. "Tomorrow", "In 3 days", "In 5 days", "In 2 weeks")
  if (normalized === 'today' || normalized === 'tomorrow') {
    return 'text-amber-300';
  }

  const numMatch = normalized.match(/(\d+)/);
  const count = numMatch ? parseInt(numMatch[1], 10) : null;

  if (normalized.includes('week') || normalized.includes('month')) {
    return 'text-emerald-400';
  }

  if (count !== null) {
    if (count <= 3) return 'text-amber-300'; // Soon (1–3 days)
    if (count <= 6) return 'text-sky-300'; // Scheduled (4–6 days)
    return 'text-emerald-400'; // Long-term safe (7+ days)
  }

  return 'text-white/60';
}

interface TableFlashcardsViewProps {
  decks: FlashcardDeck[];
  cards: FlashcardItem[];
  totalCardCount?: number;
  today?: string;
  isAllDone?: boolean;
  selectedDeckId?: string | null;
  onSelectDeck?: (deckId: string | null) => void;
  reviewFilter?: ReviewFilter;
  onReviewFilterChange?: (filter: ReviewFilter) => void;
  masteryFilter?: MasteryFilter;
  onMasteryFilterChange?: (filter: MasteryFilter) => void;
  hideMastered?: boolean;
  onHideMasteredChange?: (hide: boolean) => void;
  searchQuery?: string;
  onSearchQueryChange?: (query: string) => void;
  hasMore?: boolean;
  loadingMore?: boolean;
  loadingCards?: boolean;
  onLoadMore?: () => void;
  onStartStudy: (deckId?: string, options?: StudyFilterOptions) => void;
  onOpenNewModal: (defaultSubject?: string) => void;
  onEditCard?: (card: FlashcardItem) => void;
  onDeleteCard?: (card: FlashcardItem) => Promise<boolean>;
  deletingCardId?: string | null;
}

export const TableFlashcardsView: React.FC<TableFlashcardsViewProps> = ({
  decks,
  cards,
  totalCardCount,
  today,
  isAllDone = false,
  selectedDeckId: controlledDeckId,
  onSelectDeck,
  reviewFilter: controlledReviewFilter,
  onReviewFilterChange,
  masteryFilter: controlledMasteryFilter,
  onMasteryFilterChange,
  hideMastered: controlledHideMastered,
  onHideMasteredChange,
  searchQuery: controlledSearchQuery,
  onSearchQueryChange,
  hasMore = false,
  loadingMore = false,
  loadingCards = false,
  onLoadMore,
  onStartStudy,
  onOpenNewModal,
  onEditCard,
  onDeleteCard,
  deletingCardId = null,
}) => {
  const [internalDeckId, setInternalDeckId] = useState<string | null>(null);
  const [internalReviewFilter, setInternalReviewFilter] = useState<ReviewFilter>('all');
  const [internalMasteryFilter, setInternalMasteryFilter] = useState<MasteryFilter>('all');
  const [internalHideMastered, setInternalHideMastered] = useState<boolean>(false);
  const [sortBy, setSortBy] = useState<CardSortOption>('due');
  const [openFilterMenu, setOpenFilterMenu] = useState<'filter' | 'sort' | null>(null);
  const [internalSearchQuery, setInternalSearchQuery] = useState('');
  const [expandedCardId, setExpandedCardId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const selectedDeckId = controlledDeckId !== undefined ? controlledDeckId : internalDeckId;
  const setSelectedDeckId = (next: string | null) => {
    if (onSelectDeck) onSelectDeck(next);
    else setInternalDeckId(next);
  };
  const reviewFilter = controlledReviewFilter !== undefined ? controlledReviewFilter : internalReviewFilter;
  const setReviewFilter = (next: ReviewFilter) => {
    if (onReviewFilterChange) onReviewFilterChange(next);
    else setInternalReviewFilter(next);
  };
  const masteryFilter = controlledMasteryFilter !== undefined ? controlledMasteryFilter : internalMasteryFilter;
  const setMasteryFilter = (next: MasteryFilter) => {
    if (onMasteryFilterChange) onMasteryFilterChange(next);
    else setInternalMasteryFilter(next);
  };
  const hideMastered = controlledHideMastered !== undefined ? controlledHideMastered : internalHideMastered;
  const setHideMastered = (next: boolean) => {
    if (onHideMasteredChange) onHideMasteredChange(next);
    else setInternalHideMastered(next);
  };
  const searchQuery = controlledSearchQuery !== undefined ? controlledSearchQuery : internalSearchQuery;
  const setSearchQuery = (next: string) => {
    if (onSearchQueryChange) onSearchQueryChange(next);
    else setInternalSearchQuery(next);
  };

  const filterMenuRef = useRef<HTMLDivElement>(null);

  // Close Filter / Sort dropdowns on outside click or Escape (matched to SubjectsView)
  useEffect(() => {
    if (!openFilterMenu) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (filterMenuRef.current && !filterMenuRef.current.contains(e.target as Node)) {
        setOpenFilterMenu(null);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenFilterMenu(null);
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [openFilterMenu]);

  const activeFilterCount =
    (reviewFilter !== 'all' ? 1 : 0) +
    (masteryFilter !== 'all' ? 1 : 0) +
    (hideMastered ? 1 : 0);

  const resetAllFilters = () => {
    setSelectedDeckId(null);
    setReviewFilter('all');
    setMasteryFilter('all');
    setHideMastered(false);
    setSearchQuery('');
  };

  const deckById = useMemo(() => {
    const map = new Map<string, FlashcardDeck>();
    for (const d of decks) map.set(d.id, d);
    return map;
  }, [decks]);

  const effectiveSelectedDeckId =
    selectedDeckId && deckById.has(selectedDeckId) ? selectedDeckId : null;
  const activeDeck = effectiveSelectedDeckId ? deckById.get(effectiveSelectedDeckId) ?? null : null;

  const filteredCards = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const matched = cards.filter((card) => {
      const effectiveMastery: FlashcardMastery = isAllDone ? 'mastered' : card.mastery;
      const isDue = !isAllDone && Boolean(card.due);

      if (effectiveSelectedDeckId && card.deckId !== effectiveSelectedDeckId) return false;
      if (reviewFilter === 'due' && !isDue) return false;
      if (reviewFilter === 'scheduled' && isDue) return false;
      if (masteryFilter !== 'all' && effectiveMastery !== masteryFilter) return false;
      if (hideMastered && effectiveMastery === 'mastered') return false;

      if (!q) return true;
      return (
        card.front.toLowerCase().includes(q) ||
        card.back.toLowerCase().includes(q) ||
        card.subject.toLowerCase().includes(q) ||
        (card.formula && card.formula.toLowerCase().includes(q)) ||
        (card.tags && card.tags.join(' ').toLowerCase().includes(q)) ||
        Boolean(card.tags?.some((t) => t.toLowerCase().includes(q)))
      );
    });

    return [...matched].sort((a, b) => {
      const aDue = !isAllDone && Boolean(a.due) ? 1 : 0;
      const bDue = !isAllDone && Boolean(b.due) ? 1 : 0;
      const aRank = MASTERY_META[isAllDone ? 'mastered' : a.mastery].rank;
      const bRank = MASTERY_META[isAllDone ? 'mastered' : b.mastery].rank;

      if (sortBy === 'due') {
        return bDue - aDue || aRank - bRank;
      }
      if (sortBy === 'mastery') {
        return aRank - bRank || bDue - aDue;
      }
      if (sortBy === 'subject') {
        return a.subject.localeCompare(b.subject) || bDue - aDue;
      }
      return a.front.localeCompare(b.front);
    });
  }, [cards, effectiveSelectedDeckId, reviewFilter, masteryFilter, hideMastered, isAllDone, searchQuery, sortBy]);

  if (decks.length === 0 && cards.length === 0 && !loadingCards && !searchQuery && activeFilterCount === 0) {
    return (
      <div
        style={LANDING_SANS_STYLE}
        className="flex-1 overflow-y-auto px-4 sm:px-8 py-6 sm:py-8 pb-24 md:pb-12 flex flex-col justify-center"
      >
        <div className="py-16 sm:py-20 px-6 text-center flex flex-col items-center justify-center max-w-md mx-auto">
          <div className="w-14 h-14 rounded-2xl bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-zinc-300 mb-4 shadow-inner">
            <Layers className="w-6 h-6" aria-hidden="true" />
          </div>
          <h2 className="text-xl sm:text-2xl font-bold text-white tracking-tight mb-2.5">
            No flashcards yet
          </h2>
          <p className="text-base sm:text-[17px] font-medium text-zinc-200 max-w-md leading-relaxed mb-7">
            Create your first flashcard to start spaced repetition review across your subjects.
          </p>
          <button
            type="button"
            onClick={() => onOpenNewModal()}
            className={`px-7 py-3 rounded-full bg-white hover:bg-zinc-200 text-black font-bold text-[15px] sm:text-base transition-all shadow-md inline-flex items-center gap-2 cursor-pointer active:scale-95 ${FOCUS_RING}`}
          >
            <Plus className="w-4 h-4 stroke-[2.5]" aria-hidden="true" />
            <span>Create First Card</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      style={LANDING_SANS_STYLE}
      className="flex-1 overflow-y-auto px-4 sm:px-8 py-6 sm:py-8 pb-24 md:pb-12 flex flex-col gap-6 scrollbar-hide"
    >
      {/* 1. Full-Width Minimal Obsidian Search Bar */}
      <div className="shrink-0 w-full">
        <div className="flex items-center bg-[#050507] border border-white/[0.12] focus-within:border-white/35 rounded-2xl px-5 h-[58px] sm:h-[62px] transition-colors">
          <Search className="w-5 h-5 text-white/55 mr-3.5 shrink-0" aria-hidden="true" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            aria-label="Search flashcards"
            placeholder="Search across all prompts, subjects, and formulas..."
            className="bg-transparent border-none outline-none text-[16.5px] text-white w-full placeholder:text-white/50 font-medium caret-white"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              aria-label="Clear search"
              className={`text-white/55 hover:text-white p-1.5 rounded-lg hover:bg-white/[0.08] transition-colors cursor-pointer shrink-0 ${FOCUS_RING}`}
            >
              <X className="w-[18px] h-[18px]" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {/* 2. Framed Header Box 1 — Deck Directory Strip (Counter Variant) */}
      <section className="shrink-0 rounded-2xl bg-[#050507] border border-white/[0.12] overflow-hidden">
        <div className="px-5 sm:px-7 py-3.5 bg-[#000000] border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-[15px] sm:text-[16px] font-extrabold text-white/80 uppercase tracking-[0.09em]">
            Decks
          </h2>
          {effectiveSelectedDeckId && (
            <button
              type="button"
              onClick={() => setSelectedDeckId(null)}
              className={`text-[14px] font-semibold text-white/65 hover:text-white transition-colors cursor-pointer rounded-lg px-2 py-0.5 ${FOCUS_RING}`}
            >
              Show all decks
            </button>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-white/[0.08]">
          {decks.map((deck) => {
            const dueCount = isAllDone ? 0 : deck.dueCards;
            const totalCount = deck.totalCards;
            const isSelected = effectiveSelectedDeckId === deck.id;
            const hasDue = dueCount > 0;

            return (
              <button
                key={deck.id}
                type="button"
                onClick={() => setSelectedDeckId(isSelected ? null : deck.id)}
                className={`px-5 sm:px-6 py-5 sm:py-6 text-left flex flex-col justify-between gap-4 transition-colors cursor-pointer group ${FOCUS_RING} ${
                  isSelected ? 'bg-white/[0.06]' : 'hover:bg-white/[0.03]'
                }`}
              >
                <div className="flex items-center justify-between gap-2.5">
                  <span className="text-[20px] sm:text-[22px] font-bold text-white tracking-[-0.02em] leading-tight truncate">
                    {deck.subject}
                  </span>
                  <ChevronRight
                    className={`w-5 h-5 shrink-0 transition-all ${
                      isSelected
                        ? 'text-white translate-x-0.5'
                        : 'text-white/40 group-hover:text-white group-hover:translate-x-0.5'
                    }`}
                    aria-hidden="true"
                  />
                </div>

                <div className="flex items-baseline gap-2 flex-wrap">
                  {hasDue ? (
                    <>
                      <span
                        style={LANDING_NUMERAL_STYLE}
                        className="text-[28px] sm:text-[32px] font-bold text-amber-300 leading-none tracking-[-0.03em] tabular-nums"
                      >
                        {dueCount}
                      </span>
                      <span className="text-[15px] font-medium text-white/70">
                        due of{' '}
                        <span style={LANDING_NUMERAL_STYLE} className="text-white/90 font-semibold tabular-nums">
                          {totalCount}
                        </span>
                      </span>
                    </>
                  ) : (
                    <>
                      <span
                        style={LANDING_NUMERAL_STYLE}
                        className="text-[28px] sm:text-[32px] font-bold text-emerald-400 leading-none tracking-[-0.03em] tabular-nums"
                      >
                        0
                      </span>
                      <span className="text-[15px] font-medium text-white/70">
                        due ·{' '}
                        <span style={LANDING_NUMERAL_STYLE} className="text-white/90 font-semibold tabular-nums">
                          {totalCount}
                        </span>{' '}
                        cards
                      </span>
                    </>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      </section>

      {/* 3. Framed Header Box 2 — Structured Flashcards Table with Subjects-Style Filter & Sort */}
      <section className="shrink-0 rounded-2xl bg-[#050507] border border-white/[0.12] w-full">
        {/* Header Bar with Compact Filter & Sort Controls (Matched 1:1 to SubjectsView) */}
        <div className="px-5 sm:px-7 py-3.5 bg-[#000000] border-b border-white/[0.08] rounded-t-2xl flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <h2 className="text-[15px] sm:text-[16px] font-extrabold text-white/80 uppercase tracking-[0.09em]">
              {activeDeck ? `Cards · ${activeDeck.subject}` : 'Cards'}
            </h2>
            <span
              style={LANDING_NUMERAL_STYLE}
              className="text-[14px] font-semibold text-white/45 tabular-nums"
            >
              {filteredCards.length}
            </span>
          </div>

          <div ref={filterMenuRef} className="inline-flex items-center gap-2.5 flex-wrap">
            {/* Active Filter Chips (1-click dismissible) */}
            {reviewFilter !== 'all' && (
              <button
                type="button"
                onClick={() => setReviewFilter('all')}
                aria-label={`Remove ${reviewFilter} filter`}
                className={`inline-flex items-center gap-1.5 h-10 px-3.5 rounded-xl bg-white/[0.08] border border-white/[0.16] text-[14px] font-semibold text-white hover:bg-white/[0.12] transition-colors cursor-pointer ${FOCUS_RING}`}
              >
                <span>{reviewFilter === 'due' ? 'Due today' : 'Scheduled'}</span>
                <X className="w-3.5 h-3.5 text-white/60" aria-hidden="true" />
              </button>
            )}

            {masteryFilter !== 'all' && (
              <button
                type="button"
                onClick={() => setMasteryFilter('all')}
                aria-label={`Remove ${MASTERY_META[masteryFilter].label} mastery filter`}
                className={`inline-flex items-center gap-1.5 h-10 px-3.5 rounded-xl bg-white/[0.08] border border-white/[0.16] text-[14px] font-semibold text-white hover:bg-white/[0.12] transition-colors cursor-pointer ${FOCUS_RING}`}
              >
                <span>{MASTERY_META[masteryFilter].label}</span>
                <X className="w-3.5 h-3.5 text-white/60" aria-hidden="true" />
              </button>
            )}

            {hideMastered && (
              <button
                type="button"
                onClick={() => setHideMastered(false)}
                aria-label="Show mastered cards"
                className={`inline-flex items-center gap-1.5 h-10 px-3.5 rounded-xl bg-white/[0.08] border border-white/[0.16] text-[14px] font-semibold text-white hover:bg-white/[0.12] transition-colors cursor-pointer ${FOCUS_RING}`}
              >
                <span>To review</span>
                <X className="w-3.5 h-3.5 text-white/60" aria-hidden="true" />
              </button>
            )}

            {/* Filter Dropdown (Larger, clearer controls) */}
            <div className="relative">
              <button
                type="button"
                onClick={() =>
                  setOpenFilterMenu((prev) => (prev === 'filter' ? null : 'filter'))
                }
                aria-haspopup="dialog"
                aria-expanded={openFilterMenu === 'filter'}
                className={`inline-flex items-center gap-2.5 h-11 px-4 sm:px-5 rounded-xl bg-[#050507] border text-[15px] font-semibold transition-colors cursor-pointer ${FOCUS_RING} ${
                  activeFilterCount > 0 || openFilterMenu === 'filter'
                    ? 'border-white/30 text-white'
                    : 'border-white/[0.14] text-white/80 hover:text-white hover:border-white/25'
                }`}
              >
                <SlidersHorizontal
                  className="w-4 h-4 text-white/65 shrink-0"
                  aria-hidden="true"
                />
                <span>Filter</span>
                {activeFilterCount > 0 && (
                  <span
                    style={LANDING_NUMERAL_STYLE}
                    className="min-w-[20px] h-[20px] px-1 rounded-md bg-white text-black text-[12px] font-extrabold tabular-nums inline-flex items-center justify-center"
                  >
                    {activeFilterCount}
                  </span>
                )}
                <ChevronDown
                  className={`w-4 h-4 text-white/50 transition-transform ${
                    openFilterMenu === 'filter' ? 'rotate-180 text-white' : ''
                  }`}
                  aria-hidden="true"
                />
              </button>

              {openFilterMenu === 'filter' && (
                <div
                  role="dialog"
                  aria-label="Filter flashcards"
                  className="absolute left-0 sm:left-auto sm:right-0 top-full mt-2 w-[292px] rounded-2xl bg-[#000000] border border-white/[0.16] p-3.5 z-40 shadow-[0_18px_42px_rgba(0,0,0,0.88)] flex flex-col gap-3.5"
                >
                  {/* 1. Review Schedule */}
                  <div className="flex flex-col gap-1.5">
                    <span className="text-[11px] font-bold uppercase tracking-[0.08em] text-white/45">
                      Review status
                    </span>
                    <div
                      role="radiogroup"
                      aria-label="Filter by review status"
                      className="grid grid-cols-3 gap-0.5 rounded-xl bg-[#050507] border border-white/[0.12] p-0.5"
                    >
                      {(
                        [
                          { id: 'all', label: 'All' },
                          { id: 'due', label: 'Due' },
                          { id: 'scheduled', label: 'Scheduled' },
                        ] as const
                      ).map((opt) => {
                        const active = reviewFilter === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            onClick={() => setReviewFilter(opt.id)}
                            className={`h-8 rounded-[8px] text-[12.5px] font-bold transition-colors cursor-pointer ${FOCUS_RING} ${
                              active
                                ? 'bg-white/[0.14] text-white'
                                : 'text-white/55 hover:text-white'
                            }`}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* 2. Mastery Level */}
                  <div className="flex flex-col gap-1.5">
                    <span className="text-[11px] font-bold uppercase tracking-[0.08em] text-white/45">
                      Mastery level
                    </span>
                    <div
                      role="radiogroup"
                      aria-label="Filter by mastery level"
                      className="grid grid-cols-5 gap-0.5 rounded-xl bg-[#050507] border border-white/[0.12] p-0.5"
                    >
                      {(
                        [
                          { id: 'all', label: 'All' },
                          { id: 'new', label: 'New' },
                          { id: 'learning', label: 'Learn' },
                          { id: 'review', label: 'Rev.' },
                          { id: 'mastered', label: 'Done' },
                        ] as const
                      ).map((opt) => {
                        const active = masteryFilter === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            onClick={() => setMasteryFilter(opt.id)}
                            className={`h-8 rounded-[8px] text-[12px] font-bold transition-colors cursor-pointer ${FOCUS_RING} ${
                              active
                                ? 'bg-white/[0.14] text-white'
                                : 'text-white/55 hover:text-white'
                            }`}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* 3. Hide Mastered Toggle */}
                  <div className="pt-2.5 border-t border-white/[0.08] flex items-center justify-between gap-3">
                    <div className="flex flex-col">
                      <span className="text-[13.5px] font-semibold text-white/90 leading-tight">
                        Hide mastered
                      </span>
                      <span className="text-[12px] text-white/45 leading-snug">
                        Show only cards left to review
                      </span>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={hideMastered}
                      aria-label="Hide mastered cards"
                      onClick={() => setHideMastered(!hideMastered)}
                      className={`w-10 h-6 rounded-full p-0.5 transition-colors cursor-pointer shrink-0 flex items-center border ${FOCUS_RING} ${
                        hideMastered
                          ? 'bg-white border-white justify-end'
                          : 'bg-[#050507] border-white/[0.18] justify-start'
                      }`}
                    >
                      <span
                        className={`w-4 h-4 rounded-full transition-colors ${
                          hideMastered ? 'bg-black' : 'bg-white/55'
                        }`}
                      />
                    </button>
                  </div>

                  {/* Reset Footer */}
                  {activeFilterCount > 0 && (
                    <div className="pt-2 border-t border-white/[0.08] flex items-center justify-end">
                      <button
                        type="button"
                        onClick={() => {
                          setReviewFilter('all');
                          setMasteryFilter('all');
                          setHideMastered(false);
                        }}
                        className={`text-[12.5px] font-semibold text-white/60 hover:text-white px-2 py-1 rounded-lg hover:bg-white/[0.06] transition-colors cursor-pointer ${FOCUS_RING}`}
                      >
                        Reset filters
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Sort Dropdown (Larger, clearer controls) */}
            <div className="relative">
              <button
                type="button"
                onClick={() =>
                  setOpenFilterMenu((prev) => (prev === 'sort' ? null : 'sort'))
                }
                aria-haspopup="menu"
                aria-expanded={openFilterMenu === 'sort'}
                className={`inline-flex items-center gap-2.5 h-11 px-4 sm:px-5 rounded-xl bg-[#050507] border text-[15px] font-semibold transition-colors cursor-pointer ${FOCUS_RING} ${
                  openFilterMenu === 'sort'
                    ? 'border-white/30 text-white'
                    : 'border-white/[0.14] text-white/80 hover:text-white hover:border-white/25'
                }`}
              >
                <ArrowUpDown
                  className="w-4 h-4 text-white/65 shrink-0"
                  aria-hidden="true"
                />
                <span>
                  {sortBy === 'due'
                    ? 'Due first'
                    : sortBy === 'mastery'
                      ? 'Mastery ↑'
                      : sortBy === 'subject'
                        ? 'Subject A–Z'
                        : 'Prompt A–Z'}
                </span>
                <ChevronDown
                  className={`w-4 h-4 text-white/50 transition-transform ${
                    openFilterMenu === 'sort' ? 'rotate-180 text-white' : ''
                  }`}
                  aria-hidden="true"
                />
              </button>

              {openFilterMenu === 'sort' && (
                <div
                  role="menu"
                  className="absolute right-0 top-full mt-2 w-48 rounded-xl bg-[#000000] border border-white/[0.16] p-1.5 z-40 shadow-[0_14px_34px_rgba(0,0,0,0.85)]"
                >
                  {(
                    [
                      { id: 'due', label: 'Due First' },
                      { id: 'mastery', label: 'Least Mastered' },
                      { id: 'subject', label: 'Subject (A–Z)' },
                      { id: 'prompt', label: 'Prompt (A–Z)' },
                    ] as const
                  ).map((opt) => {
                    const active = sortBy === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={active}
                        onClick={() => {
                          setSortBy(opt.id);
                          setOpenFilterMenu(null);
                        }}
                        className={`w-full flex items-center justify-between px-3 py-2 rounded-lg text-[13.5px] font-semibold transition-colors cursor-pointer ${FOCUS_RING} ${
                          active
                            ? 'bg-white/[0.1] text-white'
                            : 'text-white/70 hover:bg-white/[0.06] hover:text-white'
                        }`}
                      >
                        <span>{opt.label}</span>
                        {active && <Check className="w-4 h-4 text-white shrink-0" aria-hidden="true" />}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Column Header Row (Desktop — Split Closed Row Layout) */}
        {filteredCards.length > 0 && (
          <div className="hidden lg:grid lg:grid-cols-[minmax(0,1fr)_130px_125px_145px_150px] items-center gap-4 px-5 sm:px-7 py-3.5 bg-[#000000]/70 border-b border-white/[0.06]">
            <div className="text-[13px] font-bold text-white/45 uppercase tracking-[0.09em]">
              Prompt
            </div>
            <div className="text-[13px] font-bold text-white/45 uppercase tracking-[0.09em]">
              Subject
            </div>
            <div className="text-[13px] font-bold text-white/45 uppercase tracking-[0.09em]">
              Review
            </div>
            <div className="text-[13px] font-bold text-white/45 uppercase tracking-[0.09em]">
              Mastery
            </div>
            <div className="text-[13px] font-bold text-white/45 uppercase tracking-[0.09em] text-right">
              Action
            </div>
          </div>
        )}

        {filteredCards.length === 0 ? (
          <div className="px-6 py-16 text-center flex flex-col items-center justify-center rounded-b-2xl">
            <div className="w-14 h-14 rounded-2xl bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-zinc-300 mb-4 shadow-inner">
              <SearchX className="w-6 h-6" aria-hidden="true" />
            </div>
            <p className="text-xl sm:text-2xl font-bold text-white tracking-tight mb-2.5">
              No matching cards
            </p>
            <p className="text-base sm:text-[17px] font-medium text-zinc-200 max-w-md leading-relaxed mb-7">
              Clear your deck, status, or search filter to see all cards.
            </p>
            <button
              type="button"
              onClick={resetAllFilters}
              className={`px-7 py-3 rounded-full bg-white hover:bg-zinc-200 text-black text-[15px] sm:text-base font-bold transition-all shadow-md cursor-pointer active:scale-95 ${FOCUS_RING}`}
            >
              Reset Filters
            </button>
          </div>
        ) : (
          <div className="divide-y divide-white/[0.06]">
            {filteredCards.map((card, idx) => {
              const isOpen = expandedCardId === card.id;
              const isLast = idx === filteredCards.length - 1;
              const effectiveMastery: FlashcardMastery = isAllDone ? 'mastered' : card.mastery;
              const meta = MASTERY_META[effectiveMastery];
              const cardNum = String(idx + 1).padStart(2, '0');
              const isDueNow = card.due && !isAllDone;
              const deck = deckById.get(card.deckId);
              const deckTopic = getDeckTopic(deck?.title);
              const chapterLabel = card.chapterNumber
                ? `Chapter ${String(card.chapterNumber).padStart(2, '0')}`
                : 'General';
              const retentionPct = getRetentionPercent(card, isAllDone);
              const days = reviewInterval(card.streak + 1);
              const reviewTone = getReviewScheduleTone(card.nextReviewDate, Boolean(isDueNow), isAllDone, today);
              const toggleRow = () => {
                setConfirmDeleteId(null);
                setExpandedCardId(isOpen ? null : card.id);
              };

              return (
                <div key={card.id} className={isLast ? 'rounded-b-2xl overflow-hidden' : ''}>
                  {/* Locked Split Row — clicking anywhere on the row toggles details */}
                  <div
                    onClick={toggleRow}
                    className={`grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_130px_125px_145px_150px] items-center gap-3 lg:gap-4 px-5 sm:px-7 py-5 transition-colors cursor-pointer ${
                      isOpen ? 'bg-white/[0.03]' : 'hover:bg-white/[0.025]'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleRow();
                      }}
                      aria-expanded={isOpen}
                      className={`flex items-start gap-4 text-left min-w-0 cursor-pointer rounded-xl ${FOCUS_RING}`}
                    >
                      <span
                        style={LANDING_NUMERAL_STYLE}
                        className={`text-[15.5px] sm:text-[16.5px] font-bold tabular-nums pt-0.5 shrink-0 w-8 transition-colors ${
                          isOpen ? 'text-white' : 'text-white/45'
                        }`}
                      >
                        {cardNum}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div
                          className={`text-[18.5px] sm:text-[20px] font-bold text-white tracking-[-0.015em] leading-snug ${
                            isOpen ? 'whitespace-normal' : 'truncate'
                          }`}
                        >
                          <RichMathText text={card.front} />
                        </div>
                        <div
                          style={LANDING_NUMERAL_STYLE}
                          className="flex lg:hidden items-center gap-2.5 text-[14.5px] font-medium text-white/55 mt-1.5 tabular-nums flex-wrap"
                        >
                          <span className="text-white/85 font-jakarta font-semibold">{card.subject}</span>
                          <span>·</span>
                          <span className={`${reviewTone} font-semibold`}>
                            {isDueNow ? 'Due today' : card.nextReviewDate}
                          </span>
                          <span>·</span>
                          <span className={meta.textColor}>{meta.label}</span>
                        </div>
                      </div>
                    </button>

                    <div className="hidden lg:block text-[16px] font-semibold text-white/85 truncate">
                      {card.subject}
                    </div>

                    <div
                      style={LANDING_NUMERAL_STYLE}
                      className={`hidden lg:block text-[15.5px] font-semibold tabular-nums ${reviewTone}`}
                    >
                      {isDueNow ? 'Due today' : card.nextReviewDate}
                    </div>

                    <div className="hidden lg:flex items-center">
                      <span className="inline-flex items-center gap-2.5 px-3 py-1.5 rounded-lg bg-[#000000] border border-white/[0.12]">
                        <span className="inline-flex items-end gap-[2.5px] h-3.5" aria-hidden="true">
                          <span className={`w-[3px] h-1.5 rounded-full ${meta.bars >= 1 ? meta.barColor : 'bg-white/15'}`} />
                          <span className={`w-[3px] h-2.5 rounded-full ${meta.bars >= 2 ? meta.barColor : 'bg-white/15'}`} />
                          <span className={`w-[3px] h-3.5 rounded-full ${meta.bars >= 3 ? meta.barColor : 'bg-white/15'}`} />
                        </span>
                        <span
                          style={LANDING_NUMERAL_STYLE}
                          className={`text-[12.5px] font-bold uppercase tracking-[0.08em] ${meta.textColor}`}
                        >
                          {meta.label}
                        </span>
                      </span>
                    </div>

                    <div className="flex items-center justify-end gap-2">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onStartStudy(card.deckId, {
                            specificCardId: card.id,
                            customTitle: card.subject,
                          });
                        }}
                        className={`h-10 px-4 rounded-full bg-white hover:bg-zinc-200 text-black text-[14px] font-bold inline-flex items-center gap-1.5 transition-all shadow-sm active:scale-95 cursor-pointer ${FOCUS_RING}`}
                      >
                        <Play className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
                        <span>Study</span>
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleRow();
                        }}
                        aria-label={isOpen ? 'Collapse card details' : 'Expand card details'}
                        aria-expanded={isOpen}
                        className={`w-10 h-10 rounded-full border flex items-center justify-center transition-colors cursor-pointer shrink-0 ${FOCUS_RING} ${
                          isOpen
                            ? 'bg-[#000000] border-white/30 text-white'
                            : 'bg-transparent border-white/[0.12] text-white/55 hover:border-white/30 hover:text-white'
                        }`}
                      >
                        <ChevronDown
                          className={`w-[18px] h-[18px] transition-transform duration-200 ${
                            isOpen ? 'rotate-180' : ''
                          }`}
                          aria-hidden="true"
                        />
                      </button>
                    </div>
                  </div>

                  {/* Expanded Card Details — Locked 3-Column Stats & Interval Strip */}
                  {isOpen && (
                    <div className="px-5 sm:px-7 py-6 bg-[#000000] border-t border-white/[0.08] sm:pl-[76px]">
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-6 items-start">
                        {/* 1. Curriculum location */}
                        <div className="flex flex-col gap-1.5 min-w-0">
                          <span
                            style={LANDING_NUMERAL_STYLE}
                            className="text-[12px] font-bold uppercase tracking-[0.09em] text-white/60"
                          >
                            Curriculum
                          </span>
                          <span className="text-[18.5px] font-bold text-white tracking-[-0.015em] leading-tight truncate">
                            {chapterLabel}
                          </span>
                          <span className="text-[14.5px] font-medium text-white/75 leading-snug truncate">
                            {deckTopic}
                          </span>
                        </div>

                        {/* 2. Recall performance */}
                        <div className="flex flex-col gap-1.5 min-w-0">
                          <span
                            style={LANDING_NUMERAL_STYLE}
                            className="text-[12px] font-bold uppercase tracking-[0.09em] text-white/60"
                          >
                            Recall
                          </span>
                          <span
                            style={LANDING_NUMERAL_STYLE}
                            className={`text-[19px] font-bold tabular-nums leading-tight ${
                              retentionPct === null
                                ? 'text-white'
                                : retentionPct >= 75
                                  ? 'text-emerald-400'
                                  : retentionPct >= 50
                                    ? 'text-amber-300'
                                    : 'text-rose-400'
                            }`}
                          >
                            {retentionPct === null ? 'New card' : `${retentionPct}%`}
                          </span>
                          <span
                            style={LANDING_NUMERAL_STYLE}
                            className="text-[14.5px] font-medium text-white/75 tabular-nums leading-snug"
                          >
                            {card.reviewCount === 0
                              ? 'Not reviewed yet'
                              : `${card.streak} streak · ${card.reviewCount} ${card.reviewCount === 1 ? 'review' : 'reviews'}`}
                          </span>
                        </div>

                        {/* 3. Next interval forecast */}
                        <div className="flex flex-col gap-1.5 min-w-0">
                          <span
                            style={LANDING_NUMERAL_STYLE}
                            className="text-[12px] font-bold uppercase tracking-[0.09em] text-white/60"
                          >
                            Next interval
                          </span>
                          <div
                            style={LANDING_NUMERAL_STYLE}
                            className="flex items-baseline gap-2 leading-tight tabular-nums"
                          >
                            <span className={`text-[19px] font-bold ${meta.textColor}`}>
                              +{days} {days === 1 ? 'day' : 'days'}
                            </span>
                            <span className="text-[14.5px] font-medium text-white/70">
                              if correct
                            </span>
                          </div>
                          <span
                            style={LANDING_NUMERAL_STYLE}
                            className="text-[14.5px] font-medium text-white/75 tabular-nums leading-snug"
                          >
                            If incorrect, review again today
                          </span>
                        </div>
                      </div>

                      {(onEditCard || onDeleteCard) && (
                        <div className="mt-5 pt-4 border-t border-white/[0.08] flex flex-wrap items-center justify-end gap-2.5">
                          {onEditCard && (
                            <button
                              type="button"
                              disabled={deletingCardId === card.id}
                              onClick={() => onEditCard(card)}
                              className={`h-10 px-4 rounded-full bg-[#050507] hover:bg-white/[0.08] border border-white/[0.16] text-white text-[13.5px] font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 ${FOCUS_RING}`}
                            >
                              <Pencil className="w-3.5 h-3.5 text-white/75" aria-hidden="true" />
                              <span>Edit Card</span>
                            </button>
                          )}

                          {onDeleteCard && (
                            confirmDeleteId === card.id ? (
                              <div className="inline-flex items-center gap-2">
                                <button
                                  type="button"
                                  disabled={deletingCardId === card.id}
                                  onClick={() => setConfirmDeleteId(null)}
                                  className={`h-10 px-4 rounded-full bg-transparent hover:bg-white/[0.06] border border-white/[0.16] text-white/75 text-[13.5px] font-semibold transition-colors cursor-pointer disabled:opacity-50 ${FOCUS_RING}`}
                                >
                                  Cancel
                                </button>
                                <button
                                  type="button"
                                  disabled={deletingCardId === card.id}
                                  onClick={async () => {
                                    const removed = await onDeleteCard(card);
                                    if (removed) {
                                      setConfirmDeleteId(null);
                                      setExpandedCardId((prev) => (prev === card.id ? null : prev));
                                    }
                                  }}
                                  className={`h-10 px-4 rounded-full bg-rose-500/20 hover:bg-rose-500/30 border border-rose-400/40 text-rose-300 text-[13.5px] font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 ${FOCUS_RING}`}
                                >
                                  <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                                  <span>{deletingCardId === card.id ? 'Deleting…' : 'Confirm Delete'}</span>
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                disabled={deletingCardId === card.id}
                                onClick={() => setConfirmDeleteId(card.id)}
                                className={`h-10 px-4 rounded-full bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/25 text-rose-300 text-[13.5px] font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 ${FOCUS_RING}`}
                              >
                                <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                                <span>Delete Card</span>
                              </button>
                            )
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {hasMore && onLoadMore && !loadingCards && (
          <div className="px-5 sm:px-7 py-5 bg-[#000000] border-t border-white/[0.08] flex flex-wrap items-center justify-between gap-3">
            <span className="text-[13.5px] font-medium text-white/55 tabular-nums">
              {activeFilterCount > 0 || searchQuery.trim()
                ? `Showing ${filteredCards.length} loaded matching cards`
                : activeDeck
                  ? `Showing ${filteredCards.length} loaded of ${activeDeck.totalCards} cards in deck`
                  : `Showing ${filteredCards.length} loaded${totalCardCount ? ` of ${totalCardCount} total cards` : ' cards'}`}
            </span>
            <button
              type="button"
              disabled={loadingMore}
              onClick={onLoadMore}
              className={`h-10 px-5 rounded-full bg-[#050507] hover:bg-white/[0.08] border border-white/[0.16] text-white text-[13.5px] font-bold transition-colors cursor-pointer disabled:opacity-50 ${FOCUS_RING}`}
            >
              {loadingMore ? 'Loading more…' : 'Load more cards'}
            </button>
          </div>
        )}
      </section>
    </div>
  );
};
