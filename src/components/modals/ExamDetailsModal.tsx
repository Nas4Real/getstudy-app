import React from 'react';
import {
  X,
  Clock,
  Calendar,
  MapPin,
  Info,
  Trash2,
  Pencil,
} from 'lucide-react';
import { formatSessionKindLabel, printDate } from '@/lib/workspace/dates';
import { browserSupabase } from '@/lib/supabase/client';
import { readExamAttachedFiles } from '@/lib/workspace/data';
import { Dialog } from '../common/Dialog';
import { FOCUS_RING, NUMERAL_STYLE as LANDING_NUMERAL_STYLE, SANS_STYLE as LANDING_SANS_STYLE } from '../common/uiTokens';
import { EventFilesSection } from './EventFilesSection';
import type { ChapterLevel, ExamData, SessionAttachedFile } from '../../types';

interface ExamDetailsModalProps {
  isOpen: boolean;
  exam: ExamData | null;
  onClose: () => void;
  onEdit?: (exam?: ExamData) => void;
  onDelete?: () => void;
  onFilesChange?: (files: SessionAttachedFile[]) => void;
  deleteLabel?: string;
  extraActions?: React.ReactNode;
}

const CHAPTER_LEVEL_META: Record<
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
    barClass: 'bg-white/35',
    textClass: 'text-white/45',
  },
  beginner: {
    label: 'Beginner',
    bars: 1,
    barClass: 'bg-amber-400',
    textClass: 'text-white/75',
  },
  intermediate: {
    label: 'Intermediate',
    bars: 2,
    barClass: 'bg-amber-400',
    textClass: 'text-amber-300',
  },
  mastered: {
    label: 'Mastered',
    bars: 3,
    barClass: 'bg-emerald-400',
    textClass: 'text-emerald-400',
  },
};

export const ExamDetailsModal: React.FC<ExamDetailsModalProps> = ({
  isOpen,
  exam,
  onClose,
  onEdit,
  onDelete,
  onFilesChange,
  deleteLabel = 'Delete',
  extraActions,
}) => {
  if (!isOpen || !exam) return null;

  const chapters = exam.chapters || [];
  const masteredCount = chapters.filter((c) => c.level === 'mastered').length;
  const isUrgent = Boolean(exam.isUrgent);
  const priorityLabel = exam.priority || (exam.isUrgent ? 'High' : 'Medium');
  const activeBars = priorityLabel === 'High' ? 3 : priorityLabel === 'Medium' ? 2 : 1;
  const barColor =
    priorityLabel === 'High'
      ? 'bg-red-400'
      : priorityLabel === 'Medium'
      ? 'bg-amber-400'
      : 'bg-white/45';

  const rawTypeLabel =
    exam.type === 'Devoir Surveillé'
      ? 'DS'
      : exam.type
        ? formatSessionKindLabel(exam.type)
        : undefined;
  const titleAlreadyHasExam = /\b(exam|ds|devoir|partiel|final)\b/i.test(exam.title);
  const typeLabel =
    rawTypeLabel && !(rawTypeLabel === 'Exam' && titleAlreadyHasExam)
      ? rawTypeLabel
      : undefined;
  const formattedDate =
    exam.date && /^\d{4}-\d{2}-\d{2}$/.test(exam.date)
      ? printDate(exam.date)
      : exam.date;
  const showDuration =
    Boolean(exam.duration) &&
    !(exam.time || '').toLowerCase().includes((exam.duration || '').toLowerCase()) &&
    !(exam.time || '').includes('(');

  const overviewText = exam.description || 'No description added.';

  return (
    <Dialog label="Exam details" onClose={onClose}>
      <div
        style={LANDING_SANS_STYLE}
        className="fixed inset-0 z-[120] flex items-center justify-center p-4 bg-black/85"
        onClick={onClose}
      >
        <section
          tabIndex={-1}
          data-autofocus
          onClick={(e) => e.stopPropagation()}
          style={{ contain: 'layout paint style' }}
          className="relative w-full max-w-[680px] max-h-[88vh] rounded-2xl bg-[#050507] border border-white/[0.14] overflow-hidden flex flex-col outline-none focus:outline-none focus-visible:outline-none"
        >
          {/* Solid #000000 Framed Header (1:1 design system match with Task/Chapter/Document modals) */}
          <div className="px-6 sm:px-8 pt-6 pb-5 bg-[#000000] border-b border-white/[0.1]">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <h2 className="text-[22px] sm:text-[24px] font-extrabold text-white tracking-[-0.025em] leading-[1.2]">
                  {exam.title}
                </h2>

                <div className="flex items-center flex-wrap gap-x-3 gap-y-2 mt-3 text-[14.5px]">
                  {exam.countdown && (
                    <span
                      style={LANDING_NUMERAL_STYLE}
                      className={`inline-flex items-center gap-1.5 font-bold tabular-nums ${
                        isUrgent ? 'text-red-400' : 'text-white/90'
                      }`}
                    >
                      <Clock className="w-4 h-4 shrink-0" aria-hidden="true" />
                      <span>{exam.countdown}</span>
                    </span>
                  )}

                  {exam.subject && (
                    <>
                      {exam.countdown && (
                        <span className="w-px h-3.5 bg-white/[0.16] shrink-0" aria-hidden="true" />
                      )}
                      <span className="font-bold text-white/90">{exam.subject}</span>
                    </>
                  )}

                  {typeLabel && (
                    <>
                      <span className="w-px h-3.5 bg-white/[0.16] shrink-0" aria-hidden="true" />
                      <span className="font-semibold text-white/80">{typeLabel}</span>
                    </>
                  )}

                  {exam.coefficient !== undefined && (
                    <>
                      <span className="w-px h-3.5 bg-white/[0.16] shrink-0" aria-hidden="true" />
                      <span
                        style={LANDING_NUMERAL_STYLE}
                        className="font-semibold text-white/65 tabular-nums"
                      >
                        Coeff. {exam.coefficient}
                      </span>
                    </>
                  )}
                </div>
              </div>

              <button
                type="button"
                onClick={onClose}
                aria-label="Close exam details"
                title="Close (Esc)"
                className={`w-9 h-9 rounded-full bg-[#050507] border border-white/[0.16] text-white/85 hover:text-white hover:bg-white/[0.1] hover:border-white/30 flex items-center justify-center transition-colors cursor-pointer shrink-0 ${FOCUS_RING}`}
              >
                <X className="w-[18px] h-[18px]" aria-hidden="true" />
              </button>
            </div>
          </div>

          {/* Clean Body */}
          <div className="flex-1 overflow-y-auto overscroll-contain scrollbar-hide px-6 sm:px-8 py-5 flex flex-col gap-5">
            {/* Inline Schedule & Venue Strip */}
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[14px] font-semibold text-white/90">
              {exam.date || exam.time || exam.room ? (
                <>
                  {exam.date && (
                    <span
                      style={LANDING_NUMERAL_STYLE}
                      className="inline-flex items-center gap-1.5 whitespace-nowrap tabular-nums"
                    >
                      <Calendar className="w-4 h-4 text-white/55 shrink-0" aria-hidden="true" />
                      <span>{formattedDate}</span>
                    </span>
                  )}

                  {exam.time && (
                    <>
                      {exam.date && (
                        <span className="text-white/20 hidden sm:inline" aria-hidden="true">
                          ·
                        </span>
                      )}
                      <span
                        style={LANDING_NUMERAL_STYLE}
                        className="inline-flex items-center gap-1.5 whitespace-nowrap tabular-nums"
                      >
                        <Clock className="w-4 h-4 text-white/55 shrink-0" aria-hidden="true" />
                        <span>
                          {exam.time}
                          {showDuration ? ` (${exam.duration})` : ''}
                        </span>
                      </span>
                    </>
                  )}

                  {exam.room && (
                    <>
                      {(exam.date || exam.time) && (
                        <span className="text-white/20 hidden sm:inline" aria-hidden="true">
                          ·
                        </span>
                      )}
                      <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                        <MapPin className="w-4 h-4 text-white/55 shrink-0" aria-hidden="true" />
                        <span>{exam.room}</span>
                      </span>
                    </>
                  )}
                </>
              ) : (
                exam.timeAndPlace && (
                  <span
                    style={LANDING_NUMERAL_STYLE}
                    className="inline-flex items-center gap-1.5 tabular-nums"
                  >
                    <Calendar className="w-4 h-4 text-white/55 shrink-0" aria-hidden="true" />
                    <span>{exam.timeAndPlace}</span>
                  </span>
                )
              )}
            </div>

            {/* Concise Overview + 3-Bar Priority Signal */}
            <div className="flex items-start justify-between gap-4">
              <p className="text-[15.5px] text-white/90 leading-[1.6] font-normal flex-1">
                {overviewText}
              </p>

              <span className="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl bg-[#000000] border border-white/[0.12] shrink-0 whitespace-nowrap text-white/90">
                <span className="inline-flex items-end gap-[2.5px] h-3.5" aria-hidden="true">
                  <span className={`w-[2.5px] h-1.5 rounded-full ${activeBars >= 1 ? barColor : 'bg-white/15'}`} />
                  <span className={`w-[2.5px] h-2.5 rounded-full ${activeBars >= 2 ? barColor : 'bg-white/15'}`} />
                  <span className={`w-[2.5px] h-3.5 rounded-full ${activeBars >= 3 ? barColor : 'bg-white/15'}`} />
                </span>
                <span
                  style={LANDING_NUMERAL_STYLE}
                  className="text-[12px] font-bold uppercase tracking-[0.08em] leading-none"
                >
                  {priorityLabel}
                </span>
              </span>
            </div>

            {/* Allowed Material Row */}
            {exam.allowedMaterial && (
              <div className="pt-4 border-t border-white/[0.08] flex items-center gap-2.5 text-[14px] text-white/75 min-w-0">
                <Info className="w-4 h-4 shrink-0 text-white/50" aria-hidden="true" />
                <span className="leading-snug">
                  <strong className="text-white/90 font-semibold">Materials:</strong>{' '}
                  {exam.allowedMaterial}
                </span>
              </div>
            )}

            {/* Tested Chapters Section */}
            {chapters.length > 0 && (
              <div className="pt-5 border-t border-white/[0.1] flex flex-col gap-2.5">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-[18px] sm:text-[19px] font-extrabold text-white tracking-[-0.02em]">
                    Tested Chapters
                  </h3>
                  <span
                    style={LANDING_NUMERAL_STYLE}
                    className="text-[14px] font-bold text-white/60 tabular-nums"
                  >
                    {masteredCount} / {chapters.length} ready
                  </span>
                </div>

                <ul className="divide-y divide-white/[0.08]">
                  {chapters.map((chap, idx) => {
                    const meta = CHAPTER_LEVEL_META[chap.level] || CHAPTER_LEVEL_META.not_started;
                    return (
                      <li
                        key={chap.id || idx}
                        className="py-3 first:pt-1.5 last:pb-0.5 flex items-center justify-between gap-3.5"
                      >
                        <div className="flex items-baseline gap-3.5 min-w-0">
                          <span
                            style={LANDING_NUMERAL_STYLE}
                            className="text-[13.5px] font-bold text-white/50 tabular-nums shrink-0 select-none"
                          >
                            {String(chap.number || idx + 1).padStart(2, '0')}
                          </span>
                          <span className="text-[15.5px] font-medium text-white/90 leading-snug truncate">
                            {chap.title}
                          </span>
                        </div>

                        <span className="inline-flex items-center gap-2 shrink-0 whitespace-nowrap">
                          <span className="inline-flex items-end gap-[2px] h-3" aria-hidden="true">
                            <span
                              className={`w-[2px] h-1.5 rounded-full ${
                                meta.bars >= 1 ? meta.barClass : 'bg-white/15'
                              }`}
                            />
                            <span
                              className={`w-[2px] h-2 rounded-full ${
                                meta.bars >= 2 ? meta.barClass : 'bg-white/15'
                              }`}
                            />
                            <span
                              className={`w-[2px] h-3 rounded-full ${
                                meta.bars >= 3 ? meta.barClass : 'bg-white/15'
                              }`}
                            />
                          </span>
                          <span
                            style={LANDING_NUMERAL_STYLE}
                            className={`text-[12.5px] font-semibold ${meta.textClass}`}
                          >
                            {meta.label}
                          </span>
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}

            {/* Format Guidelines Section — matching Tested Chapters & Notes Obsidian rows */}
            {!!exam.formatGuidelines?.length && (
              <div className="pt-5 border-t border-white/[0.1] flex flex-col gap-2.5">
                <h3 className="text-[18px] sm:text-[19px] font-extrabold text-white tracking-[-0.02em]">
                  Format Guidelines
                </h3>
                <ul className="divide-y divide-white/[0.08]">
                  {exam.formatGuidelines.map((line, index) => (
                    <li
                      key={index}
                      className="py-3 first:pt-1.5 last:pb-0.5 flex items-baseline gap-3.5"
                    >
                      <span
                        style={LANDING_NUMERAL_STYLE}
                        className="text-[13.5px] font-bold text-white/50 tabular-nums shrink-0 select-none"
                      >
                        {String(index + 1).padStart(2, '0')}
                      </span>
                      <span className="text-[15.5px] font-medium text-white/90 leading-[1.55]">
                        {line}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* Revision Files & Past Exams Section (mirrors SessionUnifiedModal Files) */}
            <EventFilesSection
              title="Revision Files"
              variant="exam"
              eventId={exam.id}
              subjectId={exam.subjectId}
              initialFiles={exam.attachedFiles}
              autoLoadDirect={exam.attachedFiles === undefined}
              onReloadFiles={() => readExamAttachedFiles(browserSupabase(), exam.id)}
              onFilesChange={onFilesChange}
            />
          </div>

          {/* Solid #000000 Framed Footer */}
          <div className="px-6 sm:px-8 py-4 border-t border-white/[0.1] bg-[#000000] flex items-center justify-between gap-3 shrink-0">
            <div>
              {extraActions}
              {onDelete && (
                <button
                  type="button"
                  onClick={onDelete}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 -ml-2.5 rounded-lg text-[14px] font-semibold text-white/55 hover:text-red-400 hover:bg-red-500/[0.08] transition-colors cursor-pointer ${FOCUS_RING}`}
                >
                  <Trash2 className="w-4 h-4" aria-hidden="true" />
                  <span>{deleteLabel}</span>
                </button>
              )}
            </div>

            <div className="flex items-center gap-2.5 shrink-0">
              {onEdit ? (
                <>
                  <button
                    type="button"
                    onClick={onClose}
                    className={`px-4 py-2.5 rounded-full bg-[#050507] hover:bg-white/[0.08] border border-white/[0.16] hover:border-white/30 text-[14px] font-bold text-white transition-colors cursor-pointer ${FOCUS_RING}`}
                  >
                    Close
                  </button>
                  <button
                    type="button"
                    onClick={() => onEdit(exam)}
                    className={`inline-flex items-center gap-2 px-5 sm:px-6 py-2.5 rounded-full bg-white hover:bg-white/90 text-black text-[14px] font-bold transition-colors cursor-pointer ${FOCUS_RING}`}
                  >
                    <Pencil className="w-4 h-4 stroke-[2.25]" aria-hidden="true" />
                    <span>Edit</span>
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={onClose}
                  className={`px-6 py-2.5 rounded-full bg-white hover:bg-white/90 text-black text-[14px] font-bold transition-colors cursor-pointer ${FOCUS_RING}`}
                >
                  Done
                </button>
              )}
            </div>
          </div>
        </section>
      </div>
    </Dialog>
  );
};
