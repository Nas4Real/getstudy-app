import React, { memo, useEffect, useRef, useState } from 'react';
import { X, CalendarPlus, Trash2 } from 'lucide-react';
import { Dialog } from '../common/Dialog';
import {
  DESTRUCTIVE_PILL,
  FOCUS_RING,
  NUMERAL_STYLE as LANDING_NUMERAL_STYLE,
  SANS_STYLE as LANDING_SANS_STYLE,
} from '../common/uiTokens';
import type { ChapterData, ChapterLevel, SubjectData } from '../../types';

interface ChapterDetailsModalProps {
  isOpen: boolean;
  chapter: ChapterData | null;
  subject: SubjectData | null;
  onClose: () => void;
  onLevelChange?: (level: ChapterLevel) => void;
  onScheduleRevision?: (chapter: ChapterData, subject: SubjectData) => void;
  onDelete?: () => Promise<void>;
}

const LEVEL_ORDER: ChapterLevel[] = ['not_started', 'beginner', 'intermediate', 'mastered'];

const LEVEL_META: Record<
  ChapterLevel,
  {
    label: string;
    bars: number;
    barClass: string;
    textClass: string;
  }
> = {
  not_started: {
    label: 'Not Started',
    bars: 0,
    barClass: 'bg-white/30',
    textClass: 'text-white/60',
  },
  beginner: {
    label: 'Beginner',
    bars: 1,
    barClass: 'bg-white/65',
    textClass: 'text-white/85',
  },
  intermediate: {
    label: 'Intermediate',
    bars: 2,
    barClass: 'bg-sky-400',
    textClass: 'text-sky-300',
  },
  mastered: {
    label: 'Mastered',
    bars: 3,
    barClass: 'bg-[#facc15]',
    textClass: 'text-[#facc15]',
  },
};

const DIFFICULTY_COLOR: Record<'Easy' | 'Medium' | 'Hard', string> = {
  Easy: 'text-emerald-400',
  Medium: 'text-[#facc15]',
  Hard: 'text-rose-400',
};

const CORE_TOPICS = [
  'Fundamental definitions & formal criterion proofs',
  'Standard examination exercise archetypes',
  'Edge cases and boundary conditions',
];

const ChapterDetailsModalComponent: React.FC<ChapterDetailsModalProps> = ({
  isOpen,
  chapter,
  subject,
  onClose,
  onLevelChange,
  onScheduleRevision,
  onDelete,
}) => {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const deletingRef = useRef(false);
  const chapterKey = chapter?.id ?? '';
  const [prevChapterKey, setPrevChapterKey] = useState(chapterKey);
  if (prevChapterKey !== chapterKey) {
    setPrevChapterKey(chapterKey);
    setConfirmDelete(false);
    setDeleting(false);
    setDeleteError('');
  }
  useEffect(() => {
    deletingRef.current = false;
  }, [chapterKey]);

  if (!isOpen || !chapter || !subject) return null;

  const currentMeta = LEVEL_META[chapter.level];
  const handleSafeClose = () => {
    if (!deletingRef.current && !deleting) onClose();
  };

  async function handleConfirmDelete() {
    if (!onDelete || deletingRef.current) return;
    deletingRef.current = true;
    setDeleting(true);
    setDeleteError('');
    try {
      await onDelete();
    } catch (cause) {
      setDeleteError(cause instanceof Error ? cause.message : 'Could not delete this chapter.');
      setDeleting(false);
    } finally {
      deletingRef.current = false;
    }
  }

  return (
    <Dialog label="Chapter details" onClose={handleSafeClose}>
      <div
        style={LANDING_SANS_STYLE}
        className="fixed inset-0 z-[120] flex items-center justify-center p-4 bg-black/85"
        onClick={handleSafeClose}
      >
        <section
          tabIndex={-1}
          data-autofocus
          onClick={(e) => e.stopPropagation()}
          style={{ contain: 'layout paint style' }}
          className="relative w-full max-w-[540px] max-h-[88vh] rounded-2xl bg-[#050507] border border-white/[0.14] overflow-hidden flex flex-col outline-none focus:outline-none focus-visible:outline-none"
        >
          {/* Solid #000000 Framed Header (1:1 twin of TaskDetailsModal) */}
          <div className="px-6 sm:px-7 pt-6 pb-5 bg-[#000000] border-b border-white/[0.1]">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <h2
                  id="chapter-dialog-title"
                  className="text-[22px] sm:text-[24px] font-extrabold text-white tracking-[-0.025em] leading-[1.2]"
                >
                  {chapter.title}
                </h2>

                <div className="flex items-center flex-wrap gap-x-3 gap-y-2 mt-3 text-[14.5px]">
                  <span
                    style={LANDING_NUMERAL_STYLE}
                    className="font-bold text-white/90 tabular-nums"
                  >
                    Ch. {String(chapter.number).padStart(2, '0')}
                  </span>

                  <span className="w-px h-3.5 bg-white/[0.16] shrink-0" aria-hidden="true" />

                  <span className="font-bold text-white/90">{subject.name}</span>

                  {chapter.difficulty && (
                    <>
                      <span className="w-px h-3.5 bg-white/[0.16] shrink-0" aria-hidden="true" />
                      <span className={`font-bold ${DIFFICULTY_COLOR[chapter.difficulty]}`}>
                        {chapter.difficulty}
                      </span>
                    </>
                  )}

                  {subject.coefficient && (
                    <>
                      <span className="w-px h-3.5 bg-white/[0.16] shrink-0" aria-hidden="true" />
                      <span
                        style={LANDING_NUMERAL_STYLE}
                        className="font-semibold text-white/65 tabular-nums"
                      >
                        Coeff. {subject.coefficient}
                      </span>
                    </>
                  )}
                </div>
              </div>

              <button
                type="button"
                disabled={deleting}
                onClick={handleSafeClose}
                aria-label="Close chapter details"
                title="Close (Esc)"
                className={`w-9 h-9 rounded-full bg-[#050507] border border-white/[0.16] text-white/85 hover:text-white hover:bg-white/[0.1] hover:border-white/30 flex items-center justify-center transition-colors cursor-pointer shrink-0 disabled:opacity-50 ${FOCUS_RING}`}
              >
                <X className="w-[18px] h-[18px]" aria-hidden="true" />
              </button>
            </div>
          </div>

          {/* Clean Body */}
          <div className="flex-1 overflow-y-auto overscroll-contain scrollbar-hide px-6 sm:px-7 py-5 flex flex-col gap-5">
            {/* Concise Overview + 3-Bar Mastery Signal */}
            <div className="flex items-start justify-between gap-4">
              <p className="text-[15.5px] text-white/90 leading-[1.6] font-normal flex-1">
                {chapter.description || 'No notes added.'}
              </p>

              <span className="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl bg-[#000000] border border-white/[0.12] shrink-0 whitespace-nowrap">
                <span className="inline-flex items-end gap-[2.5px] h-3.5" aria-hidden="true">
                  <span
                    className={`w-[2.5px] h-1.5 rounded-full ${
                      currentMeta.bars >= 1 ? currentMeta.barClass : 'bg-white/15'
                    }`}
                  />
                  <span
                    className={`w-[2.5px] h-2.5 rounded-full ${
                      currentMeta.bars >= 2 ? currentMeta.barClass : 'bg-white/15'
                    }`}
                  />
                  <span
                    className={`w-[2.5px] h-3.5 rounded-full ${
                      currentMeta.bars >= 3 ? currentMeta.barClass : 'bg-white/15'
                    }`}
                  />
                </span>
                <span
                  style={LANDING_NUMERAL_STYLE}
                  className={`text-[12px] font-bold uppercase tracking-[0.08em] leading-none ${currentMeta.textClass}`}
                >
                  {currentMeta.label}
                </span>
              </span>
            </div>

            {/* Interactive Mastery Selector */}
            <div className="pt-5 border-t border-white/[0.1] flex flex-col gap-3">
              <h3 className="text-[18px] sm:text-[19px] font-extrabold text-white tracking-[-0.02em]">
                Mastery
              </h3>

              <div
                role="radiogroup"
                aria-label="Chapter mastery level"
                className="grid grid-cols-2 sm:grid-cols-4 gap-1 rounded-xl bg-[#000000] border border-white/[0.12] p-1"
              >
                {LEVEL_ORDER.map((lvlKey) => {
                  const isSelected = chapter.level === lvlKey;
                  const meta = LEVEL_META[lvlKey];
                  return (
                      <button
                        key={lvlKey}
                        type="button"
                        role="radio"
                        disabled={deleting}
                        aria-checked={isSelected}
                        onClick={() => onLevelChange?.(lvlKey)}
                        className={`h-9 px-2.5 rounded-lg text-[13px] font-bold transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50 ${FOCUS_RING} ${
                          isSelected
                            ? `bg-white/[0.12] ${meta.textClass}`
                            : 'text-white/55 hover:text-white'
                        }`}
                      >
                      {meta.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Core Topics List (mirrors TaskDetailsModal Checklist / DocumentDetailsModal Key Points) */}
            <div className="pt-5 border-t border-white/[0.1] flex flex-col gap-2.5">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-[18px] sm:text-[19px] font-extrabold text-white tracking-[-0.02em]">
                  Core Topics
                </h3>
                <span
                  style={LANDING_NUMERAL_STYLE}
                  className="text-[14px] font-bold text-white/60 tabular-nums"
                >
                  {CORE_TOPICS.length}
                </span>
              </div>

              <ul className="divide-y divide-white/[0.08]">
                {CORE_TOPICS.map((topic, idx) => (
                  <li
                    key={idx}
                    className="py-3 first:pt-1.5 last:pb-0.5 flex items-baseline gap-3.5"
                  >
                    <span
                      style={LANDING_NUMERAL_STYLE}
                      className="text-[13.5px] font-bold text-white/50 tabular-nums shrink-0 select-none"
                    >
                      {String(idx + 1).padStart(2, '0')}
                    </span>
                    <span className="text-[15.5px] font-medium text-white/90 leading-snug">
                      {topic}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          </div>

          {deleteError && (
            <div className="px-6 sm:px-7 py-2.5 bg-red-500/10 border-t border-red-500/25">
              <p role="alert" className="text-[13.5px] font-medium text-red-300">
                {deleteError}
              </p>
            </div>
          )}

          {/* Solid #000000 Framed Footer (1:1 twin of TaskDetailsModal) */}
          <div className="px-6 sm:px-7 py-4 border-t border-white/[0.1] bg-[#000000] flex items-center justify-between gap-3 shrink-0 flex-wrap">
            {confirmDelete && onDelete ? (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={deleting}
                  onClick={() => void handleConfirmDelete()}
                  className={`${DESTRUCTIVE_PILL} px-4 py-2 text-[13.5px]`}
                >
                  <Trash2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>{deleting ? 'Deleting…' : 'Confirm Delete'}</span>
                </button>
                <button
                  type="button"
                  disabled={deleting}
                  onClick={() => {
                    setConfirmDelete(false);
                    setDeleteError('');
                  }}
                  className={`px-2.5 py-1.5 rounded-lg text-[13.5px] font-semibold text-white/60 hover:text-white hover:bg-white/[0.06] transition-colors cursor-pointer disabled:opacity-50 ${FOCUS_RING}`}
                >
                  Cancel
                </button>
              </div>
            ) : (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={deleting}
                  onClick={handleSafeClose}
                  className={`px-2.5 py-1.5 -ml-2.5 rounded-lg text-[14px] font-semibold text-white/55 hover:text-white hover:bg-white/[0.06] transition-colors cursor-pointer disabled:opacity-50 ${FOCUS_RING}`}
                >
                  Close
                </button>
                {onDelete && (
                  <button
                    type="button"
                    disabled={deleting}
                    onClick={() => setConfirmDelete(true)}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[13.5px] font-semibold text-red-400 hover:text-red-300 hover:bg-red-500/10 transition-colors cursor-pointer disabled:opacity-50 ${FOCUS_RING}`}
                  >
                    <Trash2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>Delete</span>
                  </button>
                )}
              </div>
            )}

            <button
              type="button"
              disabled={deleting}
              onClick={() => {
                onScheduleRevision?.(chapter, subject);
                handleSafeClose();
              }}
              className={`inline-flex items-center gap-2 px-6 py-2.5 rounded-full bg-white hover:bg-white/90 text-black text-[14px] font-bold transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50 ${FOCUS_RING}`}
            >
              <CalendarPlus className="w-4 h-4 stroke-[2.5]" aria-hidden="true" />
              <span>Schedule revision</span>
            </button>
          </div>
        </section>
      </div>
    </Dialog>
  );
};

export const ChapterDetailsModal = memo(ChapterDetailsModalComponent);
