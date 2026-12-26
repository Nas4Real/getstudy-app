import React from 'react';
import { Play, ChevronDown, Pencil, Trash2 } from 'lucide-react';
import type { FlashcardItem, StudyFilterOptions } from '../../../types';
import { RichMathText } from '../../common/LatexMath';
import { formatFormulaAsMath } from '../quizBank';
import { FOCUS_RING, NUMERAL_STYLE as LANDING_NUMERAL_STYLE } from '../../common/uiTokens';

export interface MasteryMeta {
  readonly label: string;
  readonly bars: number;
  readonly barColor: string;
  readonly textColor: string;
  readonly rank: number;
}

interface FlashcardTableRowProps {
  readonly card: FlashcardItem;
  readonly cardNum: string;
  readonly isOpen: boolean;
  readonly isLast: boolean;
  readonly isDueNow: boolean;
  readonly meta: MasteryMeta;
  readonly reviewTone: string;
  readonly chapterLabel: string;
  readonly deckTopic: string;
  readonly retentionPct: number | null;
  readonly nextIntervalDays: number;
  readonly isConfirmingDelete: boolean;
  readonly isDeleting: boolean;
  readonly onToggle: (cardId: string) => void;
  readonly onStartStudy: (deckId?: string, options?: StudyFilterOptions) => void;
  readonly onEditCard?: (card: FlashcardItem) => void;
  readonly onRequestDelete: (cardId: string | null) => void;
  readonly onConfirmDelete?: (card: FlashcardItem) => Promise<void>;
}

const COLLAPSED_ROW_STYLE: React.CSSProperties = {
  contentVisibility: 'auto',
  containIntrinsicSize: 'auto 76px',
};

export const FlashcardTableRow = React.memo(function FlashcardTableRow({
  card,
  cardNum,
  isOpen,
  isLast,
  isDueNow,
  meta,
  reviewTone,
  chapterLabel,
  deckTopic,
  retentionPct,
  nextIntervalDays,
  isConfirmingDelete,
  isDeleting,
  onToggle,
  onStartStudy,
  onEditCard,
  onRequestDelete,
  onConfirmDelete,
}: FlashcardTableRowProps) {
  const formulaDisplay = isOpen ? (formatFormulaAsMath(card.formula, true) ?? '') : '';

  return (
    <div
      style={isOpen ? undefined : COLLAPSED_ROW_STYLE}
      className={isLast ? 'rounded-b-2xl overflow-hidden' : ''}
    >
      {/* Locked Split Row — clicking anywhere on the row toggles details */}
      <div
        onClick={() => onToggle(card.id)}
        className={`grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_130px_125px_145px_150px] items-center gap-3 lg:gap-4 px-5 sm:px-7 py-5 transition-colors cursor-pointer ${
          isOpen ? 'bg-white/[0.03]' : 'hover:bg-white/[0.025]'
        }`}
      >
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onToggle(card.id);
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
              onToggle(card.id);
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

      {/* Expanded Card Details — Key Formula + 3-Column Stats & Interval Strip */}
      {isOpen && (
        <div className="px-5 sm:px-7 py-6 bg-[#000000] border-t border-white/[0.08] sm:pl-[76px]">
          {formulaDisplay && (
            <div
              data-testid="flashcard-expanded-formula"
              className="mb-5 px-4 py-3 rounded-xl bg-white/[0.03] border border-white/[0.08] overflow-x-auto text-white/95"
            >
              <span
                style={LANDING_NUMERAL_STYLE}
                className="block text-[11.5px] font-bold uppercase tracking-[0.09em] text-white/55 mb-1.5"
              >
                Key Formula
              </span>
              <div className="text-[15px] leading-relaxed">
                <RichMathText text={formulaDisplay} />
              </div>
            </div>
          )}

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
                  +{nextIntervalDays} {nextIntervalDays === 1 ? 'day' : 'days'}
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

          {(onEditCard || onConfirmDelete) && (
            <div className="mt-5 pt-4 border-t border-white/[0.08] flex flex-wrap items-center justify-end gap-2.5">
              {onEditCard && (
                <button
                  type="button"
                  disabled={isDeleting}
                  onClick={() => onEditCard(card)}
                  className={`h-10 px-4 rounded-full bg-[#050507] hover:bg-white/[0.08] border border-white/[0.16] text-white text-[13.5px] font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 ${FOCUS_RING}`}
                >
                  <Pencil className="w-3.5 h-3.5 text-white/75" aria-hidden="true" />
                  <span>Edit Card</span>
                </button>
              )}

              {onConfirmDelete && (
                isConfirmingDelete ? (
                  <div className="inline-flex items-center gap-2">
                    <button
                      type="button"
                      disabled={isDeleting}
                      onClick={() => onRequestDelete(null)}
                      className={`h-10 px-4 rounded-full bg-transparent hover:bg-white/[0.06] border border-white/[0.16] text-white/75 text-[13.5px] font-semibold transition-colors cursor-pointer disabled:opacity-50 ${FOCUS_RING}`}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      disabled={isDeleting}
                      onClick={() => void onConfirmDelete(card)}
                      className={`h-10 px-4 rounded-full bg-rose-500/20 hover:bg-rose-500/30 border border-rose-400/40 text-rose-300 text-[13.5px] font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 ${FOCUS_RING}`}
                    >
                      <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>{isDeleting ? 'Deleting…' : 'Confirm Delete'}</span>
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={isDeleting}
                    onClick={() => onRequestDelete(card.id)}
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
});
