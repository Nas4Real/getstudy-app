import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  X,
  RotateCcw,
  Lightbulb,
  FileText,
  Lock,
} from 'lucide-react';
import type { FlashcardItem } from '../../types';
import { RichMathText, preloadKatex } from '../common/LatexMath';
import { getQuizForCard } from './quizBank';

const LANDING_SANS_STYLE: React.CSSProperties = {
  fontFamily: '"Plus Jakarta Sans", sans-serif',
};

const LANDING_NUMERAL_STYLE: React.CSSProperties = {
  fontFamily: '"Space Grotesk", "Plus Jakarta Sans", sans-serif',
};

const FOCUS_RING =
  'focus:outline-none focus-visible:ring-2 focus-visible:ring-white/45 focus-visible:ring-offset-1 focus-visible:ring-offset-black';


interface FlashcardStudySessionProps {
  cards: FlashcardItem[];
  deckName: string;
  onSaveNote: (cardId: string, note: string) => Promise<boolean>;
  today: string;
  onFinish: (results: Record<string, 'correct' | 'incorrect'>, session: { id: string; date: string }) => Promise<boolean>;
  onExit: () => void;
  onShowToast?: (msg: string) => void;
  initialAllDone?: boolean;
}

export const FlashcardStudySession: React.FC<FlashcardStudySessionProps> = ({
  cards,
  deckName,
  onSaveNote,
  today,
  onFinish,
  onExit,
  onShowToast,
  initialAllDone = false,
}) => {
  const [currentIndex, setCurrentIndex] = useState(0);
  const [selectedOptionId, setSelectedOptionId] = useState<string | null>(null);
  const [revealedHintsCount, setRevealedHintsCount] = useState(0);
  const [isCompleted, setIsCompleted] = useState(initialAllDone);
  const [isAdvancing, setIsAdvancing] = useState(false);
  const [cardResultsById, setCardResultsById] = useState<Record<string, 'correct' | 'incorrect'>>(
    {}
  );
  const [notesByCardId, setNotesByCardId] = useState<Record<string, string>>(() =>
    Object.fromEntries(cards.filter((c) => c.note).map((c) => [c.id, c.note ?? '']))
  );
  const [noteState, setNoteState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const mountedRef = useRef(true);
  const isAdvancingRef = useRef(false);
  const submission = useRef<{ id: string; date: string } | null>(null);
  const currentCardIdRef = useRef<string | null>(cards[0]?.id ?? null);
  const noteTimerRef = useRef<number | null>(null);
  const pendingNotesRef = useRef<Map<string, string>>(new Map());
  const noteSeqByCardRef = useRef<Map<string, number>>(new Map());
  const inFlightNoteSaveRef = useRef<Promise<void> | null>(null);
  const [sessionStats, setSessionStats] = useState({
    correct: 0,
    incorrect: 0,
    hintsUsed: 0,
  });

  useEffect(() => {
    mountedRef.current = true;
    preloadKatex();
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const currentCard = cards[currentIndex] || cards[0];
  currentCardIdRef.current = currentCard?.id ?? null;
  const quiz = useMemo(
    () => (currentCard ? getQuizForCard(currentCard, cards) : null),
    [currentCard, cards]
  );

  const isAnswered = selectedOptionId !== null;
  const selectedOption = quiz?.options.find((o) => o.id === selectedOptionId) || null;
  const isCorrectSelection = Boolean(selectedOption?.isCorrect);
  const totalHints = quiz?.hints.length ?? 0;
  const currentNote = currentCard ? notesByCardId[currentCard.id] || '' : '';

  const progressPercent =
    cards.length > 0
      ? Math.round(((currentIndex + (isAnswered ? 1 : 0)) / cards.length) * 100)
      : 100;

  const chapterLabel = currentCard?.chapterNumber
    ? `Chapter ${String(currentCard.chapterNumber).padStart(2, '0')}`
    : null;
  const primaryTopicTag = currentCard?.tags?.[0] || null;
  const isSubjectInDeckName = Boolean(
    currentCard?.subject &&
      deckName.toLowerCase().includes(currentCard.subject.toLowerCase())
  );
  const totalAnswered = sessionStats.correct + sessionStats.incorrect;

  const flushPendingNote = useCallback(async () => {
    if (noteTimerRef.current !== null) {
      window.clearTimeout(noteTimerRef.current);
      noteTimerRef.current = null;
    }
    if (inFlightNoteSaveRef.current) {
      await inFlightNoteSaveRef.current;
    }
    if (pendingNotesRef.current.size === 0) return;

    const run = (async () => {
      while (pendingNotesRef.current.size > 0) {
        const nextEntry = pendingNotesRef.current.entries().next().value;
        if (!nextEntry) break;
        const [cardId, value] = nextEntry;
        pendingNotesRef.current.delete(cardId);
        const seq = noteSeqByCardRef.current.get(cardId) ?? 0;

        if (mountedRef.current && currentCardIdRef.current === cardId) {
          setNoteState('saving');
        }
        const ok = await onSaveNote(cardId, value);
        if (
          mountedRef.current &&
          currentCardIdRef.current === cardId &&
          (noteSeqByCardRef.current.get(cardId) ?? 0) === seq &&
          !pendingNotesRef.current.has(cardId)
        ) {
          setNoteState(ok ? 'saved' : 'error');
        }
      }
    })();

    inFlightNoteSaveRef.current = run;
    try {
      await run;
    } finally {
      if (inFlightNoteSaveRef.current === run) {
        inFlightNoteSaveRef.current = null;
      }
    }
  }, [onSaveNote]);

  useEffect(() => {
    return () => {
      if (noteTimerRef.current !== null) {
        window.clearTimeout(noteTimerRef.current);
        noteTimerRef.current = null;
      }
      if (pendingNotesRef.current.size > 0) {
        void flushPendingNote();
      }
    };
  }, [flushPendingNote]);

  const handleNoteChange = (value: string) => {
    if (!currentCard) return;
    const bounded = value.slice(0, 4000);
    const nextSeq = (noteSeqByCardRef.current.get(currentCard.id) ?? 0) + 1;
    noteSeqByCardRef.current.set(currentCard.id, nextSeq);
    setNotesByCardId((prev) => {
      const next = { ...prev };
      if (bounded) next[currentCard.id] = bounded;
      else delete next[currentCard.id];
      return next;
    });
    pendingNotesRef.current.set(currentCard.id, bounded);
    setNoteState('saving');
    if (noteTimerRef.current !== null) {
      window.clearTimeout(noteTimerRef.current);
    }
    noteTimerRef.current = window.setTimeout(() => {
      void flushPendingNote();
    }, 350);
  };

  const handleExit = useCallback(() => {
    void flushPendingNote();
    onExit();
  }, [flushPendingNote, onExit]);

  const handleRevealNextHint = useCallback(() => {
    if (!quiz || revealedHintsCount >= quiz.hints.length) return;
    setRevealedHintsCount(count => count + 1);
    setSessionStats(stats => ({ ...stats, hintsUsed: stats.hintsUsed + 1 }));
  }, [quiz, revealedHintsCount]);

  const handleSelectOption = useCallback(
    (optionId: string) => {
      if (isAnswered || !quiz || !currentCard) return;
      const chosen = quiz.options.find((o) => o.id === optionId);
      if (!chosen) return;

      setSelectedOptionId(optionId);
      setCardResultsById((prev) => ({
        ...prev,
        [currentCard.id]: chosen.isCorrect ? 'correct' : 'incorrect',
      }));
      setSessionStats((prev) => ({
        ...prev,
        correct: prev.correct + (chosen.isCorrect ? 1 : 0),
        incorrect: prev.incorrect + (chosen.isCorrect ? 0 : 1),
      }));
    },
    [isAnswered, quiz, currentCard]
  );

  const handleNext = useCallback(async () => {
    if (!isAnswered || isAdvancingRef.current) return;
    isAdvancingRef.current = true;
    setIsAdvancing(true);
    try {
      await flushPendingNote();
      if (!mountedRef.current) return;
      if (currentIndex + 1 < cards.length) {
        setCurrentIndex((prev) => prev + 1);
        setSelectedOptionId(null);
        setRevealedHintsCount(0);
        setNoteState('idle');
      } else {
        // Pin both the key and the review day across retries, including midnight.
        submission.current ??= { id: crypto.randomUUID(), date: today };
        const saved = await onFinish(cardResultsById, submission.current);
        if (!saved || !mountedRef.current) return;
        setIsCompleted(true);
        onShowToast?.(
          `Completed review of ${cards.length} ${cards.length === 1 ? 'card' : 'cards'}.`
        );
      }
    } finally {
      isAdvancingRef.current = false;
      if (mountedRef.current) {
        setIsAdvancing(false);
      }
    }
  }, [isAnswered, flushPendingNote, currentIndex, cards.length, onShowToast, onFinish, cardResultsById, today]);

  // Keyboard shortcuts: 1/2/3 or A/B/C pick option; H reveals next hint; Enter/Space advances; Esc exits
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        if (e.key === 'Escape') {
          target.blur();
        }
        return;
      }

      if (e.key === 'Escape') {
        handleExit();
        return;
      }

      if (isCompleted || !quiz) return;

      const key = e.key.toLowerCase();
      if (!isAnswered) {
        if (key === '1' || key === 'a') handleSelectOption(quiz.options[0].id);
        else if (key === '2' || key === 'b') handleSelectOption(quiz.options[1].id);
        else if (key === '3' || key === 'c') handleSelectOption(quiz.options[2].id);
        else if (key === 'h') handleRevealNextHint();
      } else if (e.key === 'Enter' || e.code === 'Space') {
        if (target instanceof HTMLElement && target.closest('button, a, [role="button"]')) {
          return;
        }
        e.preventDefault();
        void handleNext();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isCompleted, isAnswered, quiz, handleSelectOption, handleRevealNextHint, handleNext, handleExit]);

  const handleRestart = () => {
    submission.current = null;
    setCurrentIndex(0);
    setSelectedOptionId(null);
    setRevealedHintsCount(0);
    setIsCompleted(false);
    setCardResultsById({});
    setSessionStats({ correct: 0, incorrect: 0, hintsUsed: 0 });
  };

  if (isCompleted || cards.length === 0 || !currentCard || !quiz) {
    const accuracyPct =
      totalAnswered > 0 ? Math.round((sessionStats.correct / totalAnswered) * 100) : 100;
    const reviewedCount = totalAnswered > 0 ? totalAnswered : cards.length;
    const displayedCorrect = totalAnswered > 0 ? sessionStats.correct : cards.length;
    const displayedIncorrect = sessionStats.incorrect;
    const reviewedCardRows = cards.map((item) => ({
      card: item,
      outcome: cardResultsById[item.id] || 'correct',
    }));

    return (
      <div
        style={LANDING_SANS_STYLE}
        className="flex-1 flex flex-col h-full w-full bg-black text-white overflow-y-auto antialiased"
      >
        {/* Top Bar */}
        <header className="px-4 sm:px-8 py-4 border-b border-white/[0.08] bg-black/95 sticky top-0 z-20 shrink-0">
          <div className="max-w-[1440px] mx-auto flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-3 min-w-0">
              <button
                type="button"
                onClick={onExit}
                aria-label="Back to flashcards"
                className={`w-9 h-9 rounded-full bg-[#050507] border border-white/[0.14] hover:border-white/30 flex items-center justify-center text-white/75 hover:text-white transition-colors cursor-pointer shrink-0 ${FOCUS_RING}`}
              >
                <ArrowLeft className="w-[17px] h-[17px]" aria-hidden="true" />
              </button>
              <h2 className="text-[16px] sm:text-[17px] font-bold text-white tracking-tight truncate">
                {deckName}
              </h2>
            </div>

            <span
              style={LANDING_NUMERAL_STYLE}
              className="text-[13.5px] font-bold text-emerald-400 tabular-nums shrink-0"
            >
              100%
            </span>
          </div>
        </header>

        {/* Breakdown Summary */}
        <div className="flex-1 px-4 sm:px-8 py-8 sm:py-10 w-full">
          <div className="max-w-[1120px] mx-auto flex flex-col gap-6">
            {/* Top Title + Primary Actions */}
            <div className="flex items-start sm:items-center justify-between gap-4 flex-wrap">
              <div className="flex items-center gap-4 min-w-0">
                <span className="w-11 h-11 rounded-full bg-emerald-400 text-black flex items-center justify-center shrink-0">
                  <Check className="w-6 h-6 stroke-[3]" aria-hidden="true" />
                </span>
                <div className="min-w-0">
                  <h1 className="text-[28px] sm:text-[32px] font-jakarta font-extrabold text-white tracking-tight leading-none">
                    Session complete
                  </h1>
                  <p className="mt-2 text-[15.5px] text-zinc-400 font-medium">
                    {deckName} · {reviewedCount} {reviewedCount === 1 ? 'card' : 'cards'} reviewed
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2.5 shrink-0">
                <button
                  type="button"
                  onClick={handleRestart}
                  className={`h-11 px-5 rounded-full bg-[#050507] hover:bg-white/[0.06] text-white border border-white/[0.16] hover:border-white/30 text-[14px] font-bold inline-flex items-center gap-2 transition-colors cursor-pointer ${FOCUS_RING}`}
                >
                  <RotateCcw className="w-4 h-4" aria-hidden="true" />
                  <span>Practice Again</span>
                </button>
                <button
                  type="button"
                  onClick={onExit}
                  className={`h-11 px-6 rounded-full bg-[#facc15] hover:bg-[#fde047] text-black text-[14.5px] font-bold inline-flex items-center gap-2 transition-colors active:scale-95 cursor-pointer ${FOCUS_RING}`}
                >
                  <span>Back to Flashcards</span>
                  <ArrowRight className="w-4 h-4" aria-hidden="true" />
                </button>
              </div>
            </div>

            {/* Unified 4-Column Obsidian Metric Bar */}
            <div className="rounded-2xl bg-[#050507] border border-[#facc15]/20 shadow-[0_12px_32px_rgba(0,0,0,0.65),inset_0_1px_0_0_rgba(250,204,21,0.16)] grid grid-cols-2 sm:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-white/[0.08] overflow-hidden">
              <div className="px-6 py-6">
                <span
                  style={LANDING_NUMERAL_STYLE}
                  className="text-[12px] font-bold uppercase tracking-[0.09em] text-zinc-400 block"
                >
                  Accuracy
                </span>
                <span
                  style={LANDING_NUMERAL_STYLE}
                  className="text-[32px] font-extrabold text-white tabular-nums mt-1.5 block leading-none"
                >
                  {accuracyPct}%
                </span>
              </div>
              <div className="px-6 py-6">
                <span
                  style={LANDING_NUMERAL_STYLE}
                  className="text-[12px] font-bold uppercase tracking-[0.09em] text-emerald-400/85 block"
                >
                  Correct
                </span>
                <span
                  style={LANDING_NUMERAL_STYLE}
                  className="text-[32px] font-extrabold text-emerald-400 tabular-nums mt-1.5 block leading-none"
                >
                  {displayedCorrect}
                </span>
              </div>
              <div className="px-6 py-6">
                <span
                  style={LANDING_NUMERAL_STYLE}
                  className="text-[12px] font-bold uppercase tracking-[0.09em] text-rose-400/85 block"
                >
                  Incorrect
                </span>
                <span
                  style={LANDING_NUMERAL_STYLE}
                  className="text-[32px] font-extrabold text-rose-400 tabular-nums mt-1.5 block leading-none"
                >
                  {displayedIncorrect}
                </span>
              </div>
              <div className="px-6 py-6">
                <span
                  style={LANDING_NUMERAL_STYLE}
                  className="text-[12px] font-bold uppercase tracking-[0.09em] text-[#facc15]/85 block"
                >
                  Hints Used
                </span>
                <span
                  style={LANDING_NUMERAL_STYLE}
                  className="text-[32px] font-extrabold text-[#facc15] tabular-nums mt-1.5 block leading-none"
                >
                  {sessionStats.hintsUsed}
                </span>
              </div>
            </div>

            {/* Reviewed Cards Breakdown Table */}
            <div className="rounded-2xl bg-[#050507] border border-white/[0.12] overflow-hidden">
              <div className="px-6 sm:px-8 py-4 bg-[#000000] border-b border-white/[0.08] flex items-center justify-between gap-3">
                <h2 className="text-[17.5px] font-jakarta font-extrabold text-white tracking-tight">
                  Reviewed Cards
                </h2>
                <span
                  style={LANDING_NUMERAL_STYLE}
                  className="text-[13px] font-extrabold text-[#facc15] uppercase tracking-wider tabular-nums"
                >
                  {reviewedCount} Total
                </span>
              </div>

              <div className="divide-y divide-white/[0.06]">
                {reviewedCardRows.map(({ card: reviewedCard, outcome }, idx) => {
                  const isRight = outcome === 'correct';
                  const rowMetaParts: string[] = [];
                  if (!deckName.toLowerCase().includes(reviewedCard.subject.toLowerCase())) {
                    rowMetaParts.push(reviewedCard.subject);
                  }
                  if (reviewedCard.chapterNumber) {
                    rowMetaParts.push(`Chapter ${String(reviewedCard.chapterNumber).padStart(2, '0')}`);
                  }
                  if (reviewedCard.tags?.[0] && rowMetaParts.length < 2) {
                    rowMetaParts.push(reviewedCard.tags[0]);
                  }

                  return (
                    <div
                      key={reviewedCard.id}
                      className="px-6 sm:px-8 py-5 flex items-center justify-between gap-4 hover:bg-white/[0.02] transition-colors"
                    >
                      <div className="flex items-center gap-4 min-w-0">
                        <span
                          style={LANDING_NUMERAL_STYLE}
                          className="text-[14px] font-bold text-[#facc15] tabular-nums shrink-0"
                        >
                          {String(idx + 1).padStart(2, '0')}
                        </span>
                        <div className="min-w-0">
                          <p className="text-[16.5px] font-jakarta font-bold text-white truncate">
                            <RichMathText text={reviewedCard.front} />
                          </p>
                          {rowMetaParts.length > 0 && (
                            <p className="text-[13.5px] text-zinc-400 font-medium mt-0.5">
                              {rowMetaParts.join(' · ')}
                            </p>
                          )}
                        </div>
                      </div>

                      <span
                        style={LANDING_NUMERAL_STYLE}
                        className={`inline-flex items-center gap-2 text-[12.5px] font-extrabold uppercase tracking-[0.09em] shrink-0 ${
                          isRight ? 'text-emerald-400' : 'text-rose-400'
                        }`}
                      >
                        <span
                          className={`w-5 h-5 rounded-full flex items-center justify-center ${
                            isRight ? 'bg-emerald-400 text-black' : 'bg-rose-500 text-white'
                          }`}
                        >
                          {isRight ? (
                            <Check className="w-3 h-3 stroke-[3]" aria-hidden="true" />
                          ) : (
                            <X className="w-3 h-3 stroke-[3]" aria-hidden="true" />
                          )}
                        </span>
                        <span>{isRight ? 'Correct' : 'Incorrect'}</span>
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const isLastCard = currentIndex + 1 >= cards.length;
  const nextButtonLabel = isLastCard ? 'Finish Session' : 'Next Card';

  // =========================================================================
  // RIGHT COMPANION RAIL: HINTS (Calendar Day Reminders Style) + CARD NOTES
  // =========================================================================
  const renderRightCompanionRail = () => (
    <aside aria-label="Hints and card notes" className="w-full flex flex-col gap-5">
      {/* -------------------------------------------------------------------
          1. PROGRESSIVE HINTS PANEL (H3 List · Calendar Day Reminders Style)
          ------------------------------------------------------------------- */}
      <div className="rounded-2xl bg-[#050507] border border-[#facc15]/20 shadow-[0_12px_32px_rgba(0,0,0,0.65),inset_0_1px_0_0_rgba(250,204,21,0.16)] overflow-hidden flex flex-col">
        <div className="px-5 py-4 bg-[#000000] border-b border-[#facc15]/15 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <Lightbulb className="w-[18px] h-[18px] text-[#facc15] shrink-0" aria-hidden="true" />
            <h3 className="text-[17.5px] font-jakarta font-extrabold text-white tracking-tight">
              Hints
            </h3>
          </div>
          <span
            style={LANDING_NUMERAL_STYLE}
            className="px-2.5 py-1 rounded-full bg-[#facc15]/[0.14] border border-[#facc15]/30 text-[13px] font-space font-bold text-[#facc15] tabular-nums leading-none"
          >
            {revealedHintsCount}/{totalHints}
          </span>
        </div>

        <div className="divide-y divide-white/[0.06]">
          {quiz.hints.map((hint, idx) => {
            const isUnlocked = idx < revealedHintsCount;
            const isNext = idx === revealedHintsCount;

            if (isUnlocked) {
              return (
                <div
                  key={idx}
                  className="px-5 py-4 flex items-start gap-3.5 hover:bg-[#facc15]/[0.03] transition-colors"
                >
                  <span
                    style={LANDING_NUMERAL_STYLE}
                    className="text-[14.5px] font-space font-bold text-[#facc15] tabular-nums mt-[2px] shrink-0 select-none"
                  >
                    {String(idx + 1).padStart(2, '0')}
                  </span>
                  <p className="flex-1 text-[16px] font-jakarta font-semibold text-white leading-[1.45] min-w-0">
                    <RichMathText text={hint} />
                  </p>
                </div>
              );
            }

            return (
              <button
                key={idx}
                type="button"
                disabled={!isNext}
                onClick={() => isNext && handleRevealNextHint()}
                className={`w-full px-5 py-4 flex items-center justify-between gap-3 text-left transition-colors ${FOCUS_RING} ${
                  isNext
                    ? 'hover:bg-[#facc15]/[0.04] cursor-pointer'
                    : 'cursor-not-allowed'
                }`}
              >
                <div className="flex items-center gap-3.5 min-w-0">
                  <span
                    style={LANDING_NUMERAL_STYLE}
                    className={`text-[14.5px] font-space font-bold tabular-nums shrink-0 select-none ${
                      isNext ? 'text-[#facc15]/80' : 'text-zinc-600'
                    }`}
                  >
                    {String(idx + 1).padStart(2, '0')}
                  </span>
                  <span
                    className={`text-[16px] font-jakarta font-semibold truncate ${
                      isNext ? 'text-white/90' : 'text-zinc-500'
                    }`}
                  >
                    {isNext ? `Reveal hint ${idx + 1}` : `Locked hint ${idx + 1}`}
                  </span>
                </div>
                {isNext ? (
                  <kbd
                    style={LANDING_NUMERAL_STYLE}
                    className="px-2.5 py-1 rounded-lg bg-[#facc15]/[0.12] border border-[#facc15]/30 text-[12px] font-space font-bold text-[#facc15] leading-none shrink-0"
                  >
                    H
                  </kbd>
                ) : (
                  <Lock className="w-4 h-4 text-zinc-600 shrink-0" aria-hidden="true" />
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* -------------------------------------------------------------------
          2. PER-CARD USER NOTES PANEL (Locked to N1 · Obsidian Scratchpad)
          ------------------------------------------------------------------- */}
      <div className="rounded-2xl bg-[#050507] border border-white/[0.12] overflow-hidden flex flex-col">
        <div className="px-5 py-4 bg-[#000000] border-b border-white/[0.08] flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <FileText className="w-[18px] h-[18px] text-white/80 shrink-0" aria-hidden="true" />
            <h3 className="text-[17.5px] font-jakarta font-extrabold text-white tracking-tight">
              Card Notes
            </h3>
          </div>

          {noteState !== 'error' && (noteState === 'saving' || currentNote.trim().length > 0) && (
            <span
              style={LANDING_NUMERAL_STYLE}
              className={`text-[11.5px] font-semibold ${noteState === 'saving' ? 'text-amber-300' : 'text-emerald-400'}`}
            >
              {noteState === 'saving' ? 'Saving…' : 'Saved'}
            </span>
          )}
        </div>

        <div className="p-5 flex flex-col gap-3">
          <label htmlFor={`card-note-n1-${currentCard.id}`} className="sr-only">
            Personal notes for {currentCard.front}
          </label>
          <textarea
            id={`card-note-n1-${currentCard.id}`}
            value={currentNote}
            maxLength={4000}
            onChange={(e) => handleNoteChange(e.target.value)}
            onBlur={() => { void flushPendingNote(); }}
            placeholder="Write a personal note, mnemonic, or trap to remember for this card..."
            rows={9}
            className={`w-full rounded-xl bg-[#000000] border border-white/[0.12] focus:border-white/35 px-4 py-3.5 text-[15.5px] text-white/95 placeholder:text-white/35 leading-relaxed resize-y min-h-[240px] transition-colors ${FOCUS_RING}`}
          />
          <div className="flex items-center justify-between text-[12.5px] text-white/45">
            <span style={LANDING_NUMERAL_STYLE} className="tabular-nums">
              {noteState === 'error'
                ? 'Could not save note to your account'
                : noteState === 'saving'
                  ? 'Syncing note…'
                  : currentNote.trim().length > 0
                    ? `${currentNote.trim().split(/\s+/).length} words · Synced`
                    : 'Auto-synced to your account'}
            </span>
            {currentNote.trim().length > 0 && (
              <button
                type="button"
                onClick={() => handleNoteChange('')}
                className={`font-semibold text-white/55 hover:text-white transition-colors cursor-pointer ${FOCUS_RING}`}
              >
                Clear
              </button>
            )}
          </div>
        </div>
      </div>
    </aside>
  );

  return (
    <div
      style={LANDING_SANS_STYLE}
      className="flex-1 flex flex-col h-full w-full bg-black text-white overflow-y-auto antialiased"
    >
      {/* Top Bar */}
      <header className="px-4 sm:px-8 py-4 border-b border-white/[0.08] bg-black/95 sticky top-0 z-20 shrink-0">
        <div className="max-w-[1440px] mx-auto flex flex-col gap-3">
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-3 min-w-0">
              <button
                type="button"
                onClick={handleExit}
                aria-label="Exit study session"
                className={`w-9 h-9 rounded-full bg-[#050507] border border-white/[0.14] hover:border-white/30 flex items-center justify-center text-white/75 hover:text-white transition-colors cursor-pointer shrink-0 ${FOCUS_RING}`}
              >
                <ArrowLeft className="w-[17px] h-[17px]" aria-hidden="true" />
              </button>
              <h2 className="text-[16px] sm:text-[17px] font-bold text-white tracking-tight truncate">
                {deckName}
              </h2>
            </div>

            <div className="flex items-center gap-3 flex-wrap">
              {totalAnswered > 0 && (
                <div
                  style={LANDING_NUMERAL_STYLE}
                  className="inline-flex items-center gap-3 text-[13.5px] font-bold tabular-nums"
                  aria-label={`${sessionStats.correct} correct, ${sessionStats.incorrect} incorrect`}
                >
                  <span className="inline-flex items-center gap-1 text-emerald-400">
                    <Check className="w-3.5 h-3.5 stroke-[2.75]" aria-hidden="true" />
                    <span>{sessionStats.correct}</span>
                  </span>
                  <span className="inline-flex items-center gap-1 text-rose-400">
                    <X className="w-3.5 h-3.5 stroke-[2.75]" aria-hidden="true" />
                    <span>{sessionStats.incorrect}</span>
                  </span>
                  <span className="w-px h-3.5 bg-white/[0.14]" aria-hidden="true" />
                </div>
              )}
              <span
                style={LANDING_NUMERAL_STYLE}
                className="text-[13.5px] font-bold text-white/75 tabular-nums shrink-0"
              >
                {progressPercent}%
              </span>
            </div>
          </div>

          {/* Hairline Progress Bar */}
          <div className="w-full h-1 bg-white/[0.08] rounded-full overflow-hidden">
            <div
              className="h-full bg-white transition-all duration-300"
              style={{ width: `${progressPercent}%` }}
            />
          </div>
        </div>
      </header>

      {/* Main Content + Right Hints / Notes Rail */}
      <div className="flex-1 px-4 sm:px-8 py-6 sm:py-7 w-full">
        <div className="max-w-[1440px] mx-auto grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_420px] gap-6 lg:gap-8 items-start">
          {/* ====================================================================
              LEFT / MAIN QUIZ AREA (Stage Scale · Gold Slats + A3 Attached)
              ==================================================================== */}
          <div className="min-w-0">
            <div className="w-full rounded-2xl bg-[#050507] border border-[#facc15]/20 shadow-[0_12px_32px_rgba(0,0,0,0.65),inset_0_1px_0_0_rgba(250,204,21,0.16)] overflow-hidden">
              <div className="px-7 sm:px-10 py-5 sm:py-6 bg-[#000000] border-b border-[#facc15]/15 flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 text-[18px] sm:text-[19px] font-jakarta font-extrabold tracking-tight min-w-0">
                  {isSubjectInDeckName ? (
                    <>
                      <span
                        style={chapterLabel ? LANDING_NUMERAL_STYLE : undefined}
                        className="text-white tabular-nums shrink-0"
                      >
                        {chapterLabel || primaryTopicTag || 'Question'}
                      </span>
                      {chapterLabel && primaryTopicTag && (
                        <>
                          <span className="w-px h-4 bg-white/[0.2] shrink-0" aria-hidden="true" />
                          <span className="text-zinc-300 font-semibold truncate">
                            {primaryTopicTag}
                          </span>
                        </>
                      )}
                    </>
                  ) : (
                    <>
                      <span className="text-white shrink-0">{currentCard.subject}</span>
                      {chapterLabel && (
                        <>
                          <span className="w-px h-4 bg-white/[0.2] shrink-0" aria-hidden="true" />
                          <span style={LANDING_NUMERAL_STYLE} className="text-zinc-300 font-semibold tabular-nums shrink-0">
                            {chapterLabel}
                          </span>
                        </>
                      )}
                    </>
                  )}
                </div>

                {/* Dashboard "IN 2 DAYS" style — crisp bold borderless gold label */}
                <span
                  style={LANDING_NUMERAL_STYLE}
                  className="text-[17.5px] sm:text-[18.5px] font-extrabold text-[#facc15] tracking-wider uppercase tabular-nums leading-none shrink-0"
                >
                  {String(currentIndex + 1).padStart(2, '0')} / {String(cards.length).padStart(2, '0')}
                </span>
              </div>

              <div className="px-7 sm:px-9 py-8 sm:py-9 bg-[#000000]/45 border-b border-white/[0.08]">
                <h3 className="text-[24px] sm:text-[28px] font-jakarta font-bold text-white tracking-[-0.02em] leading-[1.36]">
                  <RichMathText text={quiz.prompt} />
                </h3>
              </div>

              <div
                className="divide-y divide-white/[0.06]"
                role="radiogroup"
                aria-label="Answer options"
              >
                {quiz.options.map((opt, idx) => {
                  const isSelected = selectedOptionId === opt.id;
                  const showCorrectState = isAnswered && opt.isCorrect;
                  const showWrongState = isAnswered && isSelected && !opt.isCorrect;
                  const isDimmed = isAnswered && !opt.isCorrect && !isSelected;

                  return (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={isAnswered}
                      onClick={() => handleSelectOption(opt.id)}
                      className={`group w-full text-left px-7 sm:px-10 transition-colors ${FOCUS_RING} ${
                        showCorrectState
                          ? 'py-6 sm:py-7 bg-emerald-500/[0.11]'
                          : showWrongState
                            ? 'py-6 sm:py-7 bg-rose-500/[0.11]'
                            : isDimmed
                              ? 'py-4 opacity-35'
                              : 'py-7 sm:py-8 hover:bg-[#facc15]/[0.035] cursor-pointer'
                      }`}
                    >
                      <div className="flex items-start gap-4">
                        <span
                          style={LANDING_NUMERAL_STYLE}
                          className={`tabular-nums shrink-0 flex items-center justify-center transition-colors ${
                            showCorrectState
                              ? 'w-7 h-7 rounded-full bg-emerald-400 text-black mt-0.5'
                              : showWrongState
                                ? 'w-7 h-7 rounded-full bg-rose-500 text-white mt-0.5'
                                : 'text-[16px] font-bold text-[#facc15] mt-[3px] w-7'
                          }`}
                        >
                          {showCorrectState ? (
                            <Check className="w-4 h-4 stroke-[3]" aria-hidden="true" />
                          ) : showWrongState ? (
                            <X className="w-4 h-4 stroke-[3]" aria-hidden="true" />
                          ) : (
                            String(idx + 1).padStart(2, '0')
                          )}
                        </span>

                        <div className="flex-1 min-w-0 flex flex-col gap-3.5">
                          <div className="flex items-start justify-between gap-4">
                            <span
                              className={`font-jakarta text-white leading-[1.45] ${
                                showCorrectState || showWrongState
                                  ? 'text-[19px] sm:text-[20px] font-bold'
                                  : 'text-[18.5px] sm:text-[20px] font-semibold'
                              }`}
                            >
                              <RichMathText text={opt.label} />
                            </span>

                            {showCorrectState || showWrongState ? (
                              <span
                                style={LANDING_NUMERAL_STYLE}
                                className={`text-[12.5px] font-extrabold uppercase tracking-[0.09em] shrink-0 mt-1 ${
                                  showCorrectState ? 'text-emerald-400' : 'text-rose-400'
                                }`}
                              >
                                {showCorrectState
                                  ? isSelected
                                    ? 'Correct'
                                    : 'Correct Answer'
                                  : 'Incorrect'}
                              </span>
                            ) : (
                              !isAnswered && (
                                <ArrowRight
                                  className="w-4 h-4 text-[#facc15] opacity-0 group-hover:opacity-100 group-hover:translate-x-0.5 transition-all shrink-0 mt-1.5"
                                  aria-hidden="true"
                                />
                              )
                            )}
                          </div>

                          {(showCorrectState || showWrongState) && (
                            <p
                              className={`pt-3.5 border-t text-[16.5px] sm:text-[17.5px] font-jakarta text-zinc-100 leading-[1.55] font-medium ${
                                showCorrectState ? 'border-emerald-400/20' : 'border-rose-400/20'
                              }`}
                            >
                              <RichMathText text={opt.explanation} />
                            </p>
                          )}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>

              {/* Answered Verdict Footer */}
              {isAnswered && (
                <div
                  className={`px-7 sm:px-10 py-5 bg-[#000000] border-t-2 flex items-center justify-between gap-4 ${
                    isCorrectSelection ? 'border-t-emerald-400/60' : 'border-t-rose-500/60'
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <span
                      className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 ${
                        isCorrectSelection
                          ? 'bg-emerald-500/15 border border-emerald-400/35 text-emerald-400'
                          : 'bg-rose-500/15 border border-rose-400/35 text-rose-400'
                      }`}
                    >
                      {isCorrectSelection ? (
                        <Check className="w-5 h-5 stroke-[2.75]" aria-hidden="true" />
                      ) : (
                        <X className="w-5 h-5 stroke-[2.75]" aria-hidden="true" />
                      )}
                    </span>
                    <span
                      style={LANDING_NUMERAL_STYLE}
                      className={`text-[17px] sm:text-[18px] font-extrabold tracking-tight ${
                        isCorrectSelection ? 'text-emerald-400' : 'text-rose-400'
                      }`}
                    >
                      {isCorrectSelection ? 'Correct answer' : 'Incorrect answer'}
                    </span>
                  </div>

                  <button
                    type="button"
                    disabled={isAdvancing}
                    onClick={() => { void handleNext(); }}
                    className={`h-11 px-6 rounded-full bg-[#facc15] hover:bg-[#fde047] text-black text-[14.5px] font-bold inline-flex items-center gap-2 transition-colors active:scale-95 cursor-pointer shrink-0 disabled:opacity-50 ${FOCUS_RING}`}
                  >
                    <span>{isAdvancing ? 'Saving…' : nextButtonLabel}</span>
                    <ArrowRight className="w-4 h-4" aria-hidden="true" />
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* ====================================================================
              RIGHT COMPANION RAIL: HINTS + CARD NOTES
              ==================================================================== */}
          {renderRightCompanionRail()}
        </div>
      </div>
    </div>
  );
};
