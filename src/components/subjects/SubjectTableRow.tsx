import React from 'react';
import { Calendar, ChevronDown, Plus } from 'lucide-react';
import type { CurriculumFilters } from '@/lib/workspace/curriculum';
import type { ChapterData, SubjectData } from '../../types';
import { FOCUS_RING, NUMERAL_STYLE } from '../common/uiTokens';
import { CurriculumChapters } from './CurriculumChapters';

export interface SubjectTableRowProps {
  subject: SubjectData;
  isExpanded: boolean;
  isLastCourse: boolean;
  masteredCount: number;
  totalCount: number;
  chapterCountLabel: string;
  filterKey: string;
  filters: CurriculumFilters;
  chapterVersion: number;
  canAddChapter: boolean;
  onToggleExpand: () => void;
  onAddChapter: () => void;
  onScheduleRevision?: (nextChapter: ChapterData | null | undefined) => void;
  getNextUnmastered: (chapters: ChapterData[]) => ChapterData | null | undefined;
  renderChapterRow: (subject: SubjectData, chapter: ChapterData) => React.ReactNode;
}

export const SubjectTableRow: React.FC<SubjectTableRowProps> = ({
  subject: sub,
  isExpanded,
  isLastCourse,
  masteredCount,
  totalCount,
  chapterCountLabel,
  filterKey,
  filters,
  chapterVersion,
  canAddChapter,
  onToggleExpand,
  onAddChapter,
  onScheduleRevision,
  getNextUnmastered,
  renderChapterRow,
}) => {
  const isFullyMastered = totalCount > 0 && masteredCount === totalCount;

  return (
    <div className="flex flex-col w-full">
      <button
        type="button"
        onClick={onToggleExpand}
        aria-expanded={isExpanded}
        className={`grid grid-cols-1 sm:grid-cols-[1fr_130px_105px_115px_36px] items-center gap-2.5 sm:gap-4 px-5 sm:px-6 py-5 sm:py-[22px] hover:bg-white/[0.025] transition-colors cursor-pointer group w-full text-left ${FOCUS_RING} ${
          isLastCourse && !isExpanded ? 'rounded-b-2xl' : ''
        }`}
      >
        <div className="flex items-start min-w-0 sm:pr-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between sm:justify-start gap-2.5 min-w-0">
              <h3 className="text-[19px] sm:text-[21px] font-extrabold text-white tracking-[-0.02em] truncate">
                {sub.name}
              </h3>
              <ChevronDown
                className={`sm:hidden w-[18px] h-[18px] text-white/55 shrink-0 transition-transform duration-200 ${
                  isExpanded ? 'rotate-180 text-white' : ''
                }`}
                aria-hidden="true"
              />
            </div>
            <span
              className={`text-[14.5px] sm:text-[15px] font-medium block truncate mt-1 ${
                isFullyMastered ? 'text-[#facc15]' : 'text-white/85'
              }`}
            >
              {isFullyMastered
                ? 'All chapters mastered'
                : totalCount
                  ? `${totalCount - masteredCount} to review`
                  : 'No chapters yet'}
            </span>
            <div
              style={NUMERAL_STYLE}
              className="flex sm:hidden items-center gap-2 text-[14px] font-semibold text-white/75 mt-2 tabular-nums"
            >
              <span className="text-white/95">
                {chapterCountLabel} {totalCount === 1 ? 'chapter' : 'chapters'}
              </span>
              {sub.coefficient && (
                <>
                  <span className="text-white/40">·</span>
                  <span className="text-white/90">Coeff. {sub.coefficient}</span>
                </>
              )}
              <span className="text-white/40">·</span>
              <span className={masteredCount > 0 ? 'text-[#facc15] font-bold' : 'text-white/80'}>
                {masteredCount}/{totalCount}
              </span>
            </div>
          </div>
        </div>

        <div className="hidden sm:block text-[15.5px] font-semibold text-white/95 whitespace-nowrap">
          <span style={NUMERAL_STYLE} className="tabular-nums">
            {chapterCountLabel}
          </span>{' '}
          {totalCount === 1 ? 'chapter' : 'chapters'}
        </div>

        <div
          style={NUMERAL_STYLE}
          className="hidden sm:block text-[15.5px] font-semibold text-white/95 tabular-nums text-right whitespace-nowrap"
        >
          {sub.coefficient ? `Coeff. ${sub.coefficient}` : '—'}
        </div>

        <div
          style={NUMERAL_STYLE}
          className="hidden sm:block text-[15.5px] font-medium text-white/65 tabular-nums text-right whitespace-nowrap"
        >
          <span
            className={
              masteredCount > 0 ? 'text-[#facc15] font-bold' : 'text-white/85 font-semibold'
            }
          >
            {masteredCount}
          </span>{' '}
          / {totalCount}
        </div>

        <div className="hidden sm:flex justify-end" aria-hidden="true">
          <ChevronDown
            className={`w-[18px] h-[18px] transition-all duration-200 ${
              isExpanded ? 'rotate-180 text-white' : 'text-white/55 group-hover:text-white'
            }`}
          />
        </div>
      </button>

      {isExpanded && (
        <div
          className={`bg-[#000000] border-t border-white/[0.08] ${
            isLastCourse ? 'rounded-b-2xl' : ''
          }`}
        >
          <CurriculumChapters
            key={filterKey}
            subjectId={sub.id}
            name={sub.name}
            filters={filters}
            version={chapterVersion}
          >
            {(visibleChapters) => (
              <>
                {visibleChapters.length === 0 ? (
                  <div className="px-5 sm:px-7 py-8 text-center">
                    <p className="text-[14.5px] text-white/55 mb-3">
                      No chapters in {sub.name} yet.
                    </p>
                    <button
                      type="button"
                      disabled={!canAddChapter}
                      aria-label={`Add Chapter to ${sub.name}`}
                      onClick={onAddChapter}
                      className={`px-4 py-2 rounded-full bg-[#050507] border border-white/[0.16] hover:border-white/30 text-[13.5px] font-bold text-white inline-flex items-center gap-1.5 transition-colors cursor-pointer ${FOCUS_RING}`}
                    >
                      <Plus className="w-4 h-4" aria-hidden="true" />
                      <span>Add first chapter</span>
                    </button>
                  </div>
                ) : (
                  <>
                    <div>{visibleChapters.map((ch) => renderChapterRow(sub, ch))}</div>

                    <div
                      className={`px-5 sm:px-7 py-3.5 border-t border-white/[0.08] bg-[#050507] flex items-center justify-between gap-3 flex-wrap ${
                        isLastCourse ? 'rounded-b-2xl' : ''
                      }`}
                    >
                      <button
                        type="button"
                        disabled={!canAddChapter}
                        aria-label={`Add Chapter to ${sub.name}`}
                        onClick={onAddChapter}
                        className={`inline-flex items-center gap-1.5 text-[14px] font-semibold text-white/65 hover:text-white transition-colors cursor-pointer py-1 ${FOCUS_RING} rounded-lg`}
                      >
                        <Plus className="w-4 h-4" aria-hidden="true" />
                        <span>Add chapter</span>
                      </button>

                      {onScheduleRevision && (
                        <button
                          type="button"
                          onClick={() => onScheduleRevision(getNextUnmastered(visibleChapters))}
                          className={`inline-flex items-center gap-1.5 text-[14px] font-semibold text-white/65 hover:text-white transition-colors cursor-pointer py-1 ${FOCUS_RING} rounded-lg`}
                        >
                          <Calendar className="w-4 h-4" aria-hidden="true" />
                          <span>Schedule revision</span>
                        </button>
                      )}
                    </div>
                  </>
                )}
              </>
            )}
          </CurriculumChapters>
        </div>
      )}
    </div>
  );
};
