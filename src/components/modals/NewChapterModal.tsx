import React, { useState, useEffect, useRef, memo } from 'react';
import {
  X,
  Plus,
  Minus,
  Tag,
  ChevronDown,
  Check,
  AlignLeft,
} from 'lucide-react';
import { Dialog } from '../common/Dialog';
import type { SubjectData, ChapterData, ChapterLevel } from '../../types';

interface NewChapterModalProps {
  isOpen: boolean;
  subjects: SubjectData[];
  defaultSubjectId?: string;
  nextChapterNumber: (subjectId: string) => number | undefined;
  onClose: () => void;
  onSubmit: (subjectId: string, chapter: Omit<ChapterData, 'id'>) => Promise<void>;
}

const LANDING_SANS_STYLE: React.CSSProperties = {
  fontFamily: '"Plus Jakarta Sans", sans-serif',
};

const LANDING_NUMERAL_STYLE: React.CSSProperties = {
  fontFamily: '"Space Grotesk", "Plus Jakarta Sans", sans-serif',
};

const FOCUS_RING =
  'focus:outline-none focus-visible:ring-2 focus-visible:ring-white/50 focus-visible:ring-offset-1 focus-visible:ring-offset-[#050507]';

const DIFFICULTIES: ('Easy' | 'Medium' | 'Hard')[] = ['Easy', 'Medium', 'Hard'];

const LEVELS: {
  value: ChapterLevel;
  label: string;
  bars: number;
  barClass: string;
}[] = [
  { value: 'not_started', label: 'Not Started', bars: 0, barClass: 'bg-white/30' },
  { value: 'beginner', label: 'Beginner', bars: 1, barClass: 'bg-white/65' },
  { value: 'intermediate', label: 'Intermediate', bars: 2, barClass: 'bg-sky-400' },
  { value: 'mastered', label: 'Mastered', bars: 3, barClass: 'bg-[#facc15]' },
];

const renderLevelBars = (bars: number, barClass: string) => (
  <span className="inline-flex items-end gap-[2.5px] h-3.5 shrink-0" aria-hidden="true">
    <span className={`w-[2.5px] h-1.5 rounded-full ${bars >= 1 ? barClass : 'bg-white/15'}`} />
    <span className={`w-[2.5px] h-2.5 rounded-full ${bars >= 2 ? barClass : 'bg-white/15'}`} />
    <span className={`w-[2.5px] h-3.5 rounded-full ${bars >= 3 ? barClass : 'bg-white/15'}`} />
  </span>
);

const NewChapterModalComponent: React.FC<NewChapterModalProps> = ({
  isOpen,
  subjects,
  defaultSubjectId, nextChapterNumber,
  onClose,
  onSubmit,
}) => {
  const [saving, setSaving] = useState(false);
  const [selectedSubjectId, setSelectedSubjectId] = useState(
    defaultSubjectId || subjects[0]?.id || ''
  );
  const [title, setTitle] = useState('');
  const [titleError, setTitleError] = useState('');
  const [description, setDescription] = useState('');
  const [showNote, setShowNote] = useState(false);
  const [chapterNumber, setChapterNumber] = useState(() => nextChapterNumber(selectedSubjectId) ?? 1);
  const [level, setLevel] = useState<ChapterLevel>('not_started');
  const [difficulty, setDifficulty] = useState<'Easy' | 'Medium' | 'Hard'>('Medium');
  const [openMenu, setOpenMenu] = useState<'subject' | 'level' | null>(null);

  const titleInputRef = useRef<HTMLInputElement>(null);
  const noteInputRef = useRef<HTMLTextAreaElement>(null);
  const subjectRef = useRef<HTMLDivElement>(null);
  const levelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!openMenu) return;
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      const activeRef = openMenu === 'subject' ? subjectRef : levelRef;
      if (activeRef.current && !activeRef.current.contains(target)) {
        setOpenMenu(null);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [openMenu]);

  if (!isOpen) return null;

  const selectedSubject =
    subjects.find((s) => s.id === selectedSubjectId) || subjects[0] || null;
  const selectedLevel = LEVELS.find((l) => l.value === level) || LEVELS[0];

  const handleSubjectChange = (newSubId: string) => {
    setSelectedSubjectId(newSubId);
    setChapterNumber(nextChapterNumber(newSubId) ?? 1);
    setOpenMenu(null);
  };

  const resetForm = () => {
    setTitle('');
    setTitleError('');
    setDescription('');
    setShowNote(false);
    setLevel('not_started');
    setDifficulty('Medium');
    setOpenMenu(null);
  };

  const handleClose = () => {
    if (saving) return;
    resetForm();
    onClose();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    const trimmed = title.trim();
    if (!trimmed) {
      setTitleError('Please enter a chapter title.');
      titleInputRef.current?.focus();
      return;
    }
    if (!selectedSubject) return;

    setSaving(true);
    try {
      await onSubmit(selectedSubject.id, {
        number: chapterNumber || 1,
        title: trimmed,
        description: description.trim() || undefined,
        level,
        difficulty,
      });
      resetForm();
      onClose();
    } catch (cause) {
      setTitleError(cause instanceof Error ? cause.message : 'Could not save. Try again.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      label="Add Chapter"
      onClose={() => {
        if (openMenu) {
          setOpenMenu(null);
        } else {
          handleClose();
        }
      }}
    >
      <div
        style={LANDING_SANS_STYLE}
        className="fixed inset-0 z-[120] flex items-center justify-center p-4 bg-black/85"
        onClick={handleClose}
      >
        <section
          tabIndex={-1}
          onClick={(e) => e.stopPropagation()}
          className="relative w-full max-w-[560px] rounded-2xl bg-[#050507] border border-white/[0.14] flex flex-col outline-none focus:outline-none focus-visible:outline-none"
        >
          <form onSubmit={handleSubmit} noValidate className="flex flex-col">
            {/* 1. Direct Quick-Capture Title Canvas (mirrors NewTaskModal) */}
            <div className="px-6 pt-5 pb-4 flex flex-col gap-1.5">
              <div className="flex items-start justify-between gap-3">
                <input
                  ref={titleInputRef}
                  id="quick-chapter-title"
                  type="text"
                  autoFocus
                  data-autofocus
                  value={title}
                  aria-label="Chapter title"
                  aria-invalid={!!titleError}
                  aria-describedby={titleError ? 'quick-chapter-error' : undefined}
                  onChange={(e) => {
                    setTitle(e.target.value);
                    if (titleError) setTitleError('');
                  }}
                  placeholder="e.g. Séries Entières & Convergence"
                  className="flex-1 min-w-0 bg-transparent text-[21px] sm:text-[22px] font-extrabold text-white placeholder:text-white/50 outline-none tracking-[-0.025em] leading-[1.25] caret-white"
                />

                <button
                  type="button"
                  onClick={handleClose}
                  aria-label="Close add chapter popup"
                  title="Close (Esc)"
                  className={`w-8 h-8 -mr-1 -mt-0.5 rounded-full text-white/65 hover:text-white hover:bg-white/[0.08] flex items-center justify-center transition-colors cursor-pointer shrink-0 ${FOCUS_RING}`}
                >
                  <X className="w-[18px] h-[18px]" aria-hidden="true" />
                </button>
              </div>

              {titleError && (
                <p id="quick-chapter-error" role="alert" className="text-[13px] font-medium text-red-400">
                  {titleError}
                </p>
              )}
            </div>

            {/* 2. One-Row Effortless Core Controls: Difficulty | Mastery Level | Chapter # */}
            <div className="px-6 pb-4 flex items-center flex-wrap gap-2">
              {/* 1-Click Difficulty Segmented Pill */}
              <div
                role="radiogroup"
                aria-label="Chapter difficulty"
                className="inline-flex items-center rounded-xl bg-[#000000] border border-white/[0.14] p-0.5"
              >
                {DIFFICULTIES.map((diff) => {
                  const active = difficulty === diff;
                  return (
                    <button
                      key={diff}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      onClick={() => setDifficulty(diff)}
                      className={`h-8 px-3 rounded-[9px] text-[13px] font-bold transition-colors cursor-pointer ${FOCUS_RING} ${
                        active
                          ? 'bg-white/[0.12] text-white'
                          : 'text-white/60 hover:text-white'
                      }`}
                    >
                      {diff}
                    </button>
                  );
                })}
              </div>

              {/* 3-Bar Signal Mastery Picker (mirrors Priority picker in NewTaskModal) */}
              <div ref={levelRef} className="relative">
                <button
                  type="button"
                  aria-label={`Mastery level: ${selectedLevel.label}`}
                  aria-haspopup="listbox"
                  aria-expanded={openMenu === 'level'}
                  onClick={() => setOpenMenu(openMenu === 'level' ? null : 'level')}
                  className={`h-9 px-3 rounded-xl bg-[#000000] border text-[13px] font-bold inline-flex items-center gap-2 transition-colors cursor-pointer ${FOCUS_RING} ${
                    openMenu === 'level'
                      ? 'border-white/35 text-white'
                      : 'border-white/[0.14] hover:border-white/25 text-white/90'
                  }`}
                >
                  {renderLevelBars(selectedLevel.bars, selectedLevel.barClass)}
                  <span>{selectedLevel.label}</span>
                  <ChevronDown
                    className={`w-3.5 h-3.5 text-white/50 transition-transform ${
                      openMenu === 'level' ? 'rotate-180 text-white' : ''
                    }`}
                    aria-hidden="true"
                  />
                </button>

                {openMenu === 'level' && (
                  <div
                    role="listbox"
                    aria-label="Starting mastery level"
                    className="absolute left-0 top-full mt-2 z-50 w-[178px] rounded-xl border border-white/[0.16] bg-[#000000] p-1.5"
                  >
                    <div className="space-y-0.5">
                      {LEVELS.map((lvl) => {
                        const isSelected = lvl.value === level;
                        return (
                          <button
                            key={lvl.value}
                            type="button"
                            role="option"
                            aria-selected={isSelected}
                            onClick={() => {
                              setLevel(lvl.value);
                              setOpenMenu(null);
                            }}
                            className={`w-full flex items-center justify-between px-3 py-2 rounded-lg text-[13.5px] font-semibold transition-colors cursor-pointer ${FOCUS_RING} ${
                              isSelected
                                ? 'bg-white/[0.1] text-white'
                                : 'text-white/80 hover:text-white hover:bg-white/[0.06]'
                            }`}
                          >
                            <span className="flex items-center gap-2.5">
                              {renderLevelBars(lvl.bars, lvl.barClass)}
                              <span>{lvl.label}</span>
                            </span>
                            {isSelected && (
                              <Check className="w-4 h-4 text-white shrink-0" aria-hidden="true" />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              {/* Compact Chapter Number Stepper */}
              <div className="inline-flex items-center rounded-xl bg-[#000000] border border-white/[0.14] p-0.5 h-9">
                <button
                  type="button"
                  onClick={() => setChapterNumber((n) => Math.max(1, n - 1))}
                  aria-label="Decrease chapter number"
                  className={`w-7 h-full rounded-[8px] text-white/65 hover:text-white hover:bg-white/[0.08] flex items-center justify-center transition-colors cursor-pointer ${FOCUS_RING}`}
                >
                  <Minus className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
                <input type="number" min="1" max="2147483647" aria-label="Chapter number"
                  value={chapterNumber} onChange={e => setChapterNumber(Math.max(1, Number(e.target.value)))}
                  style={LANDING_NUMERAL_STYLE} className="w-14 text-center bg-transparent text-[13px] font-bold text-white" />
                <button
                  type="button"
                  onClick={() => setChapterNumber((n) => Math.min(2147483647, n + 1))}
                  aria-label="Increase chapter number"
                  className={`w-7 h-full rounded-[8px] text-white/65 hover:text-white hover:bg-white/[0.08] flex items-center justify-center transition-colors cursor-pointer ${FOCUS_RING}`}
                >
                  <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>

            {/* 3. Optional Note Field (revealed via footer trigger) */}
            {showNote && (
              <div className="px-6 py-3.5 border-t border-white/[0.08]">
                <textarea
                  ref={noteInputRef}
                  rows={2}
                  value={description}
                  aria-label="Key topics and notes"
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Key theorems, formulas, or topics..."
                  className="w-full bg-transparent text-[14.5px] font-medium text-white placeholder:text-white/45 outline-none resize-none leading-relaxed caret-white"
                />
              </div>
            )}

            {/* 4. Framed #000000 Footer: Monochrome Subject Picker + Note + Primary CTA */}
            <div className="px-5 sm:px-6 py-3.5 border-t border-white/[0.1] bg-[#000000] rounded-b-2xl flex items-center justify-between gap-2 flex-wrap sm:flex-nowrap">
              <div className="flex items-center flex-wrap gap-1 -ml-2">
                {/* Monochrome Subject Picker */}
                <div ref={subjectRef} className="relative">
                  <button
                    type="button"
                    aria-label={
                      selectedSubject ? `Subject: ${selectedSubject.name}` : 'Select subject'
                    }
                    aria-haspopup="listbox"
                    aria-expanded={openMenu === 'subject'}
                    onClick={() => setOpenMenu(openMenu === 'subject' ? null : 'subject')}
                    className={`inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg text-[13px] font-semibold transition-colors cursor-pointer ${FOCUS_RING} ${
                      openMenu === 'subject' || selectedSubject
                        ? 'bg-white/[0.1] text-white'
                        : 'text-white/65 hover:text-white hover:bg-white/[0.08]'
                    }`}
                  >
                    <Tag className="w-3.5 h-3.5 shrink-0 opacity-75" aria-hidden="true" />
                    <span className="font-bold text-white">
                      {selectedSubject?.name || 'Subject'}
                    </span>
                    <ChevronDown
                      className={`w-3 h-3 text-white/55 transition-transform ${
                        openMenu === 'subject' ? 'rotate-180 text-white' : ''
                      }`}
                      aria-hidden="true"
                    />
                  </button>

                  {openMenu === 'subject' && (
                    <div
                      role="listbox"
                      aria-label="Choose subject"
                      className="absolute left-0 bottom-full mb-2 z-50 w-[200px] max-h-56 overflow-y-auto rounded-xl border border-white/[0.16] bg-[#000000] p-1.5 scrollbar-hide"
                    >
                      <div className="space-y-0.5">
                        {subjects.map((sub) => {
                          const isSelected = sub.id === selectedSubject?.id;
                          return (
                            <button
                              key={sub.id}
                              type="button"
                              role="option"
                              aria-selected={isSelected}
                              onClick={() => handleSubjectChange(sub.id)}
                              className={`w-full flex items-center justify-between px-3 py-2 rounded-lg text-[13.5px] font-semibold transition-colors cursor-pointer ${FOCUS_RING} ${
                                isSelected
                                  ? 'bg-white/[0.1] text-white'
                                  : 'text-white/80 hover:text-white hover:bg-white/[0.06]'
                              }`}
                            >
                              <span className="truncate">{sub.name}</span>
                              {isSelected && (
                                <Check className="w-4 h-4 text-white shrink-0" aria-hidden="true" />
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>

                {!showNote && (
                  <button
                    type="button"
                    onClick={() => {
                      setShowNote(true);
                      requestAnimationFrame(() => noteInputRef.current?.focus());
                    }}
                    className={`inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg text-[13px] font-semibold text-white/65 hover:text-white hover:bg-white/[0.08] transition-colors cursor-pointer ${FOCUS_RING}`}
                  >
                    <AlignLeft className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Note</span>
                  </button>
                )}
              </div>

              <button
                type="submit"
                disabled={!selectedSubject || saving} aria-label="Add Chapter"
                className={`inline-flex items-center gap-1.5 px-5 py-2 rounded-full bg-white hover:bg-white/90 text-black text-[14px] font-bold transition-colors cursor-pointer shrink-0 ml-auto disabled:opacity-45 ${FOCUS_RING}`}
              >
                <Plus className="w-4 h-4 stroke-[2.5]" aria-hidden="true" />
                <span>Add chapter</span>
              </button>
            </div>
          </form>
        </section>
      </div>
    </Dialog>
  );
};

export const NewChapterModal = memo(NewChapterModalComponent);
