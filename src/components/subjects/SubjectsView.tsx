import React, { useState, useCallback, useEffect, useMemo, useRef, lazy, Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import {
  Plus,
  FilePlus2,
  Search,
  X,
  ChevronDown,
  ChevronRight,
  Check,
  BookOpen,
  Calendar,
  ArrowUpDown,
  SlidersHorizontal,
} from 'lucide-react';
import type { SubjectData, ChapterData, ChapterLevel } from '../../types';

const NewSubjectModal = lazy(() => import('../modals/NewSubjectModal').then((m) => ({ default: m.NewSubjectModal })));
const NewChapterModal = lazy(() => import('../modals/NewChapterModal').then((m) => ({ default: m.NewChapterModal })));
const ChapterDetailsModal = lazy(() => import('../modals/ChapterDetailsModal').then((m) => ({ default: m.ChapterDetailsModal })));

import { browserSupabase } from '@/lib/supabase/client';
import { curriculumPageSize, readCurriculumSummaries } from '@/lib/workspace/curriculum';
import { useResource } from '../workspace/useResource';
import { useWorkspace } from '../workspace/WorkspaceContext';
import { CurriculumChapters, CurriculumPagination } from './CurriculumChapters';

interface SubjectsViewProps {
  subjects: SubjectData[];
  onAddSubject: (subject: Omit<SubjectData, 'id' | 'chapters'>) => Promise<void>;
  onAddChapter: (subjectId: string, chapter: Omit<ChapterData, 'id'>) => Promise<void>;
  onUpdateLevel: (chapterId: string, level: ChapterLevel) => Promise<void>;
  startNewSubject?: boolean;
  onOpenNewSession?: (prefill: { title: string; subjectId: string }) => void;
}

const LANDING_SANS_STYLE: React.CSSProperties = {
  fontFamily: '"Plus Jakarta Sans", sans-serif',
};

const LANDING_NUMERAL_STYLE: React.CSSProperties = {
  fontFamily: '"Space Grotesk", "Plus Jakarta Sans", sans-serif',
};

const FOCUS_RING =
  'focus:outline-none focus-visible:ring-2 focus-visible:ring-white/45 focus-visible:ring-offset-1 focus-visible:ring-offset-black';

const LEVEL_ORDER: ChapterLevel[] = ['not_started', 'beginner', 'intermediate', 'mastered'];

const LEVEL_META: Record<
  ChapterLevel,
  {
    label: string;
    bars: number;
    barColor: string;
    textColor: string;
    borderTint: string;
    activeBorder: string;
  }
> = {
  not_started: {
    label: 'Not Started',
    bars: 0,
    barColor: 'bg-white/30',
    textColor: 'text-white/55',
    borderTint: 'border-white/[0.12]',
    activeBorder: 'border-white/[0.16]',
  },
  beginner: {
    label: 'Beginner',
    bars: 1,
    barColor: 'bg-white/65',
    textColor: 'text-white/85',
    borderTint: 'border-white/[0.14]',
    activeBorder: 'border-white/[0.18]',
  },
  intermediate: {
    label: 'Intermediate',
    bars: 2,
    barColor: 'bg-sky-400',
    textColor: 'text-sky-300',
    borderTint: 'border-sky-400/25',
    activeBorder: 'border-sky-400/30',
  },
  mastered: {
    label: 'Mastered',
    bars: 3,
    barColor: 'bg-[#facc15]',
    textColor: 'text-[#facc15]',
    borderTint: 'border-[#facc15]/30',
    activeBorder: 'border-[#facc15]/35',
  },
};

const DIFFICULTY_COLOR: Record<'Easy' | 'Medium' | 'Hard', string> = {
  Easy: 'text-emerald-400',
  Medium: 'text-[#facc15]',
  Hard: 'text-rose-400',
};

type SearchParamReader = { get(name: string): string | null } | null;

const parseSubjectFilterFromUrl = (p: SearchParamReader): string => {
  const sub = (p?.get('subject') || '').toLowerCase();
  if (!sub || sub === 'all') return 'all';
  if (sub === 'analyse' || sub === 'sub-analyse') return 'sub-analyse';
  if (sub === 'algebre' || sub === 'alg' || sub === 'sub-algebre') return 'sub-algebre';
  if (sub === 'physique' || sub === 'phys' || sub === 'sub-physique') return 'sub-physique';
  if (sub === 'informatique' || sub === 'info' || sub === 'sub-informatique') return 'sub-informatique';
  return sub;
};

const parseLevelFilterFromUrl = (p: SearchParamReader): string => {
  const lvl = (p?.get('level') || '').toLowerCase();
  if (lvl === 'mastered') return 'mastered';
  if (lvl === 'intermediate') return 'intermediate';
  if (lvl === 'beginner') return 'beginner';
  if (lvl === 'not_started' || lvl === 'not-started') return 'not_started';
  if (lvl === 'in_progress' || lvl === 'in-progress' || lvl === 'studying') return 'in_progress';
  return 'all';
};

const parseDifficultyFilterFromUrl = (p: SearchParamReader): 'all' | 'Easy' | 'Medium' | 'Hard' => {
  const d = (p?.get('difficulty') || p?.get('diff') || '').toLowerCase();
  if (d === 'hard') return 'Hard';
  if (d === 'medium') return 'Medium';
  if (d === 'easy') return 'Easy';
  return 'all';
};

const parseSearchQueryFromUrl = (p: SearchParamReader): string => {
  return p?.get('q') || p?.get('search') || '';
};

export const SubjectsView: React.FC<SubjectsViewProps> = ({
  subjects, onAddSubject, onAddChapter, onUpdateLevel, startNewSubject, onOpenNewSession,
}) => {
  const { user } = useWorkspace();
  const searchParams = useSearchParams();
  const [writeError, setWriteError] = useState('');
  const [selectedSubjectFilter, setSelectedSubjectFilter] = useState<string>(() => parseSubjectFilterFromUrl(searchParams));
  const [levelFilter, setLevelFilter] = useState(() => parseLevelFilterFromUrl(searchParams));
  const [hideMastered, setHideMastered] = useState(false);
  const selectedLevelFilter = hideMastered ? 'unmastered' : levelFilter;
  const [difficultyFilter, setDifficultyFilter] = useState<ReturnType<typeof parseDifficultyFilterFromUrl>>(() => parseDifficultyFilterFromUrl(searchParams));
  const [searchQuery, setSearchQuery] = useState(() => parseSearchQueryFromUrl(searchParams));
  const [expandedSubjects, setExpandedSubjects] = useState<Record<string, boolean>>({});
  const [chapterVersions, setChapterVersions] = useState<Record<string, number>>({});
  const [settledSearch, setSettledSearch] = useState(() => searchQuery.trim());
  const term = searchQuery.trim();
  const searching = term !== settledSearch;
  useEffect(() => {
    if (!searching) return;
    const timer = window.setTimeout(() => setSettledSearch(term), 250);
    return () => window.clearTimeout(timer);
  }, [searching, term]);
  const filters = useMemo(() => ({
    search: settledSearch, level: selectedLevelFilter, difficulty: difficultyFilter,
  }), [settledSearch, selectedLevelFilter, difficultyFilter]);
  const filterKey = JSON.stringify(filters);
  const subjectIdsKey = subjects.map((subject) => subject.id).join(',');
  const chapterVersionsKey = JSON.stringify(chapterVersions);
  const loadOverview = useCallback(async () => ({
    summaries: await readCurriculumSummaries(browserSupabase(), subjects.map((subject) => subject.id), filters),
    filterKey, subjectIdsKey, chapterVersionsKey,
  }), [subjects, filters, filterKey, subjectIdsKey, chapterVersionsKey]);
  const overview = useResource(loadOverview, 0, {
    ownerId: user.id,
    key: `curriculum:overview:${filterKey}:${subjectIdsKey}:${chapterVersionsKey}`,
    staleTimeMs: 30_000,
  });
  const summaries = overview.value?.subjectIdsKey === subjectIdsKey ? overview.value.summaries : undefined;
  const overviewLoading = searching || !summaries || overview.value?.filterKey !== filterKey;
  const canAddChapter =
    subjects.length > 0 &&
    !!summaries &&
    !overview.error &&
    overview.value?.chapterVersionsKey === chapterVersionsKey;

  function refreshCurriculum(subjectId: string) {
    setChapterVersions((current) => ({ ...current, [subjectId]: (current[subjectId] ?? 0) + 1 }));
  }
  const updateUrlParam = (key: string, value: string | null) => {
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    if (!value || value === 'all' || value === '') {
      url.searchParams.delete(key);
    } else {
      url.searchParams.set(key, value);
    }
    window.history.replaceState(null, '', url.pathname + url.search);
  };

  // Modals state
  const [isNewSubjectModalOpen, setIsNewSubjectModalOpen] = useState(Boolean(startNewSubject));
  const [isNewChapterModalOpen, setIsNewChapterModalOpen] = useState(false);
  const [defaultSubjectForNewChapter, setDefaultSubjectForNewChapter] = useState<string>();
  const [selectedChapterDetails, setSelectedChapterDetails] = useState<{ chapter: ChapterData; subject: SubjectData } | null>(null);

  // Active level dropdown popover (chapterId: string | null)
  const [activeDropdownChapterId, setActiveDropdownChapterId] = useState<string | null>(null);

  // Close level dropdown on global click
  React.useEffect(() => {
    const handleOutside = () => setActiveDropdownChapterId(null);
    if (activeDropdownChapterId) {
      document.addEventListener('click', handleOutside);
    }
    return () => document.removeEventListener('click', handleOutside);
  }, [activeDropdownChapterId]);

  async function handleUpdateChapterLevel(subjectId: string, chapterId: string, level: ChapterLevel) {
    setActiveDropdownChapterId(null);
    setWriteError('');
    try {
      await onUpdateLevel(chapterId, level);
      refreshCurriculum(subjectId);
      setSelectedChapterDetails((current) => current?.chapter.id === chapterId
        ? { ...current, chapter: { ...current.chapter, level } }
        : current);
    } catch (cause) {
      setWriteError(cause instanceof Error ? cause.message : 'Could not change chapter mastery.');
    }
  }

  const [coeffFilter, setCoeffFilter] = useState<string>('all');
  const [sortBy, setSortBy] = useState<'coeff' | 'chapters' | 'priority' | 'name'>('coeff');
  const [openFilterMenu, setOpenFilterMenu] = useState<'filter' | 'sort' | null>(null);
  const filterMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!openFilterMenu) return;
    const handleOutside = (e: MouseEvent) => {
      if (filterMenuRef.current && !filterMenuRef.current.contains(e.target as Node)) {
        setOpenFilterMenu(null);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenFilterMenu(null);
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleEsc);
    };
  }, [openFilterMenu]);

  const availableCoeffs = useMemo(() => {
    const set = new Set<number>();
    subjects.forEach((s) => {
      if (typeof s.coefficient === 'number' && s.coefficient > 0) {
        set.add(s.coefficient);
      }
    });
    return Array.from(set).sort((a, b) => b - a);
  }, [subjects]);

  const activeFilterCount =
    (selectedSubjectFilter !== 'all' ? 1 : 0) +
    (levelFilter !== 'all' ? 1 : 0) +
    (coeffFilter !== 'all' ? 1 : 0) +
    (difficultyFilter !== 'all' ? 1 : 0) +
    (hideMastered ? 1 : 0);

  const hasChapterFilter = difficultyFilter !== 'all' || selectedLevelFilter !== 'all';

  const clearFilters = () => {
    setSelectedSubjectFilter('all');
    setLevelFilter('all');
    setCoeffFilter('all');
    setDifficultyFilter('all');
    setHideMastered(false);
  };
  const resetAllFilters = () => {
    clearFilters();
    setSearchQuery('');
  };


  useEffect(() => {
    updateUrlParam('q', settledSearch);
    updateUrlParam('difficulty', difficultyFilter);
    updateUrlParam('subject', selectedSubjectFilter);
    updateUrlParam('level', levelFilter);
  }, [settledSearch, difficultyFilter, selectedSubjectFilter, levelFilter]);

  const stats = { mastered: 0, total: 0 };
  for (const row of summaries?.values() ?? []) {
    stats.total += row.chapter_count;
    stats.mastered += row.mastered_count;
  }

  const filteredSubjects = useMemo(() => subjects.filter((subject) => {
    if (coeffFilter !== 'all' && String(subject.coefficient) !== coeffFilter) return false;
    if (selectedSubjectFilter !== 'all' && subject.id !== selectedSubjectFilter) return false;
    const byName = filters.search && subject.name.toLowerCase().includes(filters.search.toLowerCase());
    if (filters.level === 'all' && filters.difficulty === 'all' && (!filters.search || byName)) return true;
    return (summaries?.get(subject.id)?.matching_count ?? 0) > 0;
    }).sort((left, right) => {
    if (sortBy === 'name') return left.name.localeCompare(right.name);
    if (sortBy === 'coeff') return (right.coefficient ?? 0) - (left.coefficient ?? 0);
    const score = (id: string) => {
      const row = summaries?.get(id);
      return row ? row.chapter_count - (sortBy === 'priority' ? row.mastered_count : 0) : 0;
    };
    return score(right.id) - score(left.id);
  }), [subjects, filters, summaries, selectedSubjectFilter, coeffFilter, sortBy]);
  const subjectPageKey = JSON.stringify([filterKey, selectedSubjectFilter, coeffFilter, sortBy]);
  const [position, setPosition] = useState({ key: subjectPageKey, page: 0 });
  const maxPage = Math.max(0, Math.ceil(filteredSubjects.length / curriculumPageSize) - 1);
  const subjectPage = position.key === subjectPageKey ? Math.min(position.page, maxPage) : 0;
  if (position.key !== subjectPageKey || position.page !== subjectPage) {
    setPosition({ key: subjectPageKey, page: subjectPage });
  }
  const visibleSubjects = filteredSubjects.slice(subjectPage * curriculumPageSize, (subjectPage + 1) * curriculumPageSize);
  const courseExpanded = (subjectId: string) => expandedSubjects[subjectId] ?? selectedSubjectFilter === subjectId;
  function toggleSubject(subjectId: string) {
    setExpandedSubjects((current) => ({ ...current, [subjectId]: !courseExpanded(subjectId) }));
  }

  const getNextUnmastered = (chapters: ChapterData[]) =>
    chapters.find((ch) => ch.level !== 'mastered') || null;

  // Shared 3-bar Signal Mastery Badge + obsidian dropdown (matches Filter & Sort design system)
  const renderMasterySignalBadge = (sub: SubjectData, ch: ChapterData) => {
    const meta = LEVEL_META[ch.level];
    const isOpen = activeDropdownChapterId === ch.id;

    return (
      <div className="relative shrink-0">
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setActiveDropdownChapterId(isOpen ? null : ch.id);
          }}
          className={`inline-flex items-center gap-2.5 px-3.5 py-2 rounded-xl border bg-[#050507] transition-colors shrink-0 whitespace-nowrap cursor-pointer hover:border-white/30 ${meta.borderTint} ${FOCUS_RING}`}
          aria-expanded={isOpen}
          aria-haspopup="true"
          title="Click to change chapter level"
              aria-label={`Change mastery level for ${ch.title}`}
        >
          <span className="inline-flex items-end gap-[3px] h-3.5" aria-hidden="true">
            <span
              className={`w-[3px] h-1.5 rounded-full ${
                meta.bars >= 1 ? meta.barColor : 'bg-white/15'
              }`}
            />
            <span
              className={`w-[3px] h-2.5 rounded-full ${
                meta.bars >= 2 ? meta.barColor : 'bg-white/15'
              }`}
            />
            <span
              className={`w-[3px] h-3.5 rounded-full ${
                meta.bars >= 3 ? meta.barColor : 'bg-white/15'
              }`}
            />
          </span>
          <span
            style={LANDING_NUMERAL_STYLE}
            className={`text-[12px] font-bold uppercase tracking-[0.08em] leading-none ${meta.textColor}`}
          >
            {meta.label}
          </span>
          <ChevronDown
            className={`w-3.5 h-3.5 text-white/45 transition-transform ${
              isOpen ? 'rotate-180 text-white' : ''
            }`}
            aria-hidden="true"
          />
        </button>

        {isOpen && (
          <div
            role="group"
            aria-label="Mastery level"
            onClick={(e) => e.stopPropagation()}
            className="absolute right-0 top-full mt-2 w-52 bg-[#000000] border border-white/[0.16] rounded-2xl p-1.5 z-50 shadow-[0_18px_42px_rgba(0,0,0,0.9)]"
          >
            <div className="px-2.5 pt-1.5 pb-2 mb-1 border-b border-white/[0.08] text-[10.5px] font-bold uppercase tracking-[0.09em] text-white/45 select-none">
              Mastery level
            </div>

            <div className="flex flex-col gap-0.5">
              {LEVEL_ORDER.map((lvl) => {
                const item = LEVEL_META[lvl];
                const isSelected = ch.level === lvl;
                return (
                  <button
                    key={lvl}
                    type="button"
                    aria-label={lvl === "beginner" ? "Beginner Learning concepts" : item.label}
                    aria-pressed={isSelected}
                    onClick={() => handleUpdateChapterLevel(sub.id, ch.id, lvl)}
                    className={`w-full flex items-center justify-between px-2.5 py-2 rounded-xl text-[13px] font-semibold border transition-colors cursor-pointer ${FOCUS_RING} ${
                      isSelected
                        ? `bg-[#050507] ${item.activeBorder} ${lvl === 'mastered' ? 'text-[#facc15]' : 'text-white'}`
                        : 'border-transparent text-white/75 hover:bg-white/[0.05] hover:text-white'
                    }`}
                  >
                    <span className="flex items-center gap-2.5">
                      <span className="inline-flex items-end gap-[2.5px] h-3 shrink-0" aria-hidden="true">
                        <span
                          className={`w-[2.5px] h-1 rounded-full ${
                            item.bars >= 1 ? item.barColor : 'bg-white/15'
                          }`}
                        />
                        <span
                          className={`w-[2.5px] h-2 rounded-full ${
                            item.bars >= 2 ? item.barColor : 'bg-white/15'
                          }`}
                        />
                        <span
                          className={`w-[2.5px] h-3 rounded-full ${
                            item.bars >= 3 ? item.barColor : 'bg-white/15'
                          }`}
                        />
                      </span>
                      <span>{item.label}</span>
                    </span>
                    {isSelected && (
                      <Check
                        className={`w-3.5 h-3.5 shrink-0 ${
                          lvl === 'mastered' ? 'text-[#facc15]' : 'text-white'
                        }`}
                        aria-hidden="true"
                      />
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
    );
  };

  // Shared Chapter Row
  const renderChapterRow = (sub: SubjectData, ch: ChapterData) => {
    const isOpen = activeDropdownChapterId === ch.id;

    return (
      <div
        key={ch.id}
        className={`flex flex-col sm:flex-row sm:items-center justify-between gap-4 px-5 sm:px-7 py-4 sm:py-5 border-b border-white/[0.06] last:border-b-0 hover:bg-white/[0.025] transition-colors relative ${
          isOpen ? 'z-30' : 'z-0'
        }`}
      >
        <button
          type="button"
          onClick={() => setSelectedChapterDetails({ chapter: ch, subject: sub })}
          className={`flex items-start gap-4 sm:gap-5 flex-1 min-w-0 text-left cursor-pointer group/row rounded-xl ${FOCUS_RING}`}
        >
          <span
            style={LANDING_NUMERAL_STYLE}
            className="text-[14.5px] font-bold text-white/55 tabular-nums pt-0.5 shrink-0 w-7"
          >
            {String(ch.number).padStart(2, '0')}
          </span>

          <div className="flex flex-col gap-1.5 min-w-0 flex-1">
            <h3 className="text-[17.5px] sm:text-[18.5px] font-bold text-white tracking-[-0.015em] leading-snug truncate">
              {ch.title}
            </h3>

            <div className="flex items-center gap-2.5 sm:gap-3 min-w-0 text-[14px] sm:text-[14.5px] font-medium">
              {ch.difficulty && (
                <span
                  className={`font-bold shrink-0 ${DIFFICULTY_COLOR[ch.difficulty]}`}
                >
                  {ch.difficulty}
                </span>
              )}
              {ch.description && (
                <>
                  {ch.difficulty && (
                    <span
                      className="w-px h-3.5 bg-white/[0.18] shrink-0 hidden sm:inline-block"
                      aria-hidden="true"
                    />
                  )}
                  <span className="text-white/75 truncate flex-1 min-w-0 hidden sm:block">
                    {ch.description}
                  </span>
                </>
              )}
            </div>
          </div>
        </button>

        <div className="flex items-center gap-3 shrink-0 self-end sm:self-center">
          {renderMasterySignalBadge(sub, ch)}

          <button
            type="button"
            onClick={() => setSelectedChapterDetails({ chapter: ch, subject: sub })}
            aria-label={`Open ${ch.title} details`}
            className={`w-9 h-9 rounded-full bg-transparent hover:bg-white/[0.06] text-white/45 hover:text-white flex items-center justify-center transition-colors cursor-pointer shrink-0 ${FOCUS_RING}`}
          >
            <ChevronRight className="w-[18px] h-[18px]" aria-hidden="true" />
          </button>
        </div>
      </div>
    );
  };

  return (
    <div
      id="page-subjects"
      style={LANDING_SANS_STYLE}
      className="flex flex-col h-full w-full bg-black text-white relative overflow-hidden"
    >
      {/* Header — Obsidian design system matched to Tasks & Documents */}
      <header className="px-4 sm:px-8 pt-6 sm:pt-8 pb-5 shrink-0 flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/[0.08] bg-black/95 sticky top-0 z-20">
        <div className="min-w-0">
          <h1 className="text-[28px] sm:text-[34px] font-bold text-white tracking-tight leading-none mb-2">
            Subjects
          </h1>
          <p className="text-[15px] font-medium text-white/55">
            <span>{subjects.length} {subjects.length === 1 ? 'subject' : 'subjects'}</span>
              {summaries && <span> · {stats.mastered} of {stats.total} chapters exam-ready</span>}
          </p>
        </div>

        <div className="flex items-center gap-2.5 sm:gap-3 w-full sm:w-auto justify-end shrink-0">
          <button
            type="button" id="cta-new-chapter" disabled={!canAddChapter}
            onClick={() => {
              setDefaultSubjectForNewChapter(subjects[0]?.id);
              setIsNewChapterModalOpen(true);
            }}
            className={`flex-1 sm:flex-initial justify-center bg-[#000000] hover:bg-white/[0.06] text-white border border-white/[0.16] hover:border-white/30 px-5 sm:px-6 py-2.5 rounded-full text-sm font-bold flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap shrink-0 ${FOCUS_RING}`}
          >
            <FilePlus2 className="w-4 h-4 text-white/80" aria-hidden="true" />
            <span>Add Chapter</span>
          </button>

          <button
            type="button"
            onClick={() => setIsNewSubjectModalOpen(true)}
            id="cta-new-subject"
            className={`flex-1 sm:flex-initial justify-center bg-white hover:bg-zinc-200 text-black px-5 sm:px-6 py-2.5 rounded-full text-sm font-bold flex items-center gap-2 transition-all shadow-sm active:scale-95 cursor-pointer whitespace-nowrap shrink-0 ${FOCUS_RING}`}
          >
            <Plus className="w-4 h-4 stroke-[2.5]" aria-hidden="true" />
            <span>New Subject</span>
          </button>
        </div>
      </header>

      {/* Main Scrollable Full-Width Body */}
      <div className="flex-1 overflow-y-auto px-4 sm:px-8 py-6 sm:py-8 pb-24 md:pb-12 flex flex-col gap-6 scrollbar-hide">
        {writeError && <p role="alert" className="text-rose-300">{writeError}</p>}
        {overview.error && <p role="alert" className="text-rose-300">Could not load the curriculum. <button onClick={overview.refresh} className="underline">Retry</button></p>}
        {subjects.length === 0 ? (
          <div className="shrink-0 py-20 px-4 text-center flex flex-col items-center justify-center max-w-md mx-auto">
            <div className="w-16 h-16 rounded-2xl bg-[#050507] border border-white/[0.12] flex items-center justify-center text-white/80 mb-5">
              <BookOpen className="w-8 h-8" aria-hidden="true" />
            </div>
            <h2 className="text-xl font-bold text-white tracking-tight mb-2">
              No subjects added yet
            </h2>
            <p className="text-[15px] text-white/55 leading-relaxed mb-6">
              Add your courses and chapters to organize your syllabus.
            </p>
            <button
              type="button"
              onClick={() => setIsNewSubjectModalOpen(true)}
              className={`px-6 py-3 rounded-full bg-white hover:bg-white/90 text-black font-bold text-[15px] transition-colors inline-flex items-center gap-2 cursor-pointer ${FOCUS_RING}`}
            >
              <Plus className="w-[18px] h-[18px] stroke-[2.5]" aria-hidden="true" />
              <span>Add First Subject</span>
            </button>
          </div>
        ) : (
          <>
            {/* Unified Search + Enlarged Filter & Sort Toolbar */}
            <div className="shrink-0 w-full flex flex-col gap-3">
              <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 w-full">
                <div className="w-full sm:flex-1 min-w-0 flex items-center bg-[#050507] border border-white/[0.12] focus-within:border-white/35 rounded-2xl px-5 h-[52px] sm:h-[56px] transition-colors">
                  <Search className="w-5 h-5 text-white/55 mr-3.5 shrink-0" aria-hidden="true" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    aria-label="Search courses and chapters"
                    placeholder="Search chapters, theorems, formulas, or subjects..."
                    className="bg-transparent border-none outline-none text-[15.5px] sm:text-[16px] text-white w-full placeholder:text-white/50 font-medium caret-white"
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

                <div ref={filterMenuRef} className="flex items-center gap-2.5 shrink-0">
                  {/* Enlarged Filter Button */}
                  <div className="relative flex-1 sm:flex-initial">
                    <button
                      type="button"
                      onClick={() =>
                        setOpenFilterMenu((prev) => (prev === 'filter' ? null : 'filter'))
                      }
                      aria-haspopup="dialog"
                      aria-expanded={openFilterMenu === 'filter'}
                      className={`w-full sm:w-auto inline-flex items-center justify-center gap-2.5 h-[48px] sm:h-[56px] px-4 sm:px-5 rounded-2xl bg-[#050507] border text-[14.5px] font-bold transition-colors cursor-pointer whitespace-nowrap ${FOCUS_RING} ${
                        activeFilterCount > 0 || openFilterMenu === 'filter'
                          ? 'border-white/30 text-white'
                          : 'border-white/[0.14] text-white/80 hover:text-white hover:border-white/25'
                      }`}
                    >
                      <SlidersHorizontal
                        className="w-4 h-4 text-white/60 shrink-0"
                        aria-hidden="true"
                      />
                      <span>Filter</span>
                      {activeFilterCount > 0 && (
                        <span
                          style={LANDING_NUMERAL_STYLE}
                          className="min-w-[20px] h-[20px] px-1.5 rounded-md bg-white text-black text-[11.5px] font-extrabold tabular-nums inline-flex items-center justify-center"
                        >
                          {activeFilterCount}
                        </span>
                      )}
                      <ChevronDown
                        className={`w-4 h-4 text-white/45 transition-transform ${
                          openFilterMenu === 'filter' ? 'rotate-180 text-white' : ''
                        }`}
                        aria-hidden="true"
                      />
                    </button>

                    {openFilterMenu === 'filter' && (
                      <div
                        role="dialog"
                        aria-label="Filter courses and chapters"
                        className="absolute left-0 sm:left-auto sm:right-0 top-full mt-2 w-[280px] rounded-2xl bg-[#000000] border border-white/[0.16] p-3.5 z-40 shadow-[0_18px_42px_rgba(0,0,0,0.88)] flex flex-col gap-3.5"
                      >
                        {/* 1. Coefficient */}
                        <div className="flex flex-col gap-1.5">
                          <span className="text-[11px] font-bold uppercase tracking-[0.08em] text-white/45">
                            Coefficient
                          </span>
                          <div
                            role="radiogroup"
                            aria-label="Filter by coefficient"
                            className="inline-flex items-center flex-wrap gap-1 rounded-xl bg-[#050507] border border-white/[0.12] p-0.5 w-full"
                          >
                            <button
                              type="button"
                              role="radio"
                              aria-checked={coeffFilter === 'all'}
                              onClick={() => setCoeffFilter('all')}
                              className={`flex-1 h-8 px-2 rounded-[8px] text-[13px] font-bold transition-colors cursor-pointer ${FOCUS_RING} ${
                                coeffFilter === 'all'
                                  ? 'bg-white/[0.14] text-white'
                                  : 'text-white/55 hover:text-white'
                              }`}
                            >
                              All
                            </button>
                            {availableCoeffs.map((coeff) => {
                              const key = String(coeff);
                              const active = coeffFilter === key;
                              return (
                                <button
                                  key={key}
                                  type="button"
                                  role="radio"
                                  aria-checked={active}
                                  onClick={() => setCoeffFilter(key)}
                                  style={LANDING_NUMERAL_STYLE}
                                  className={`flex-1 h-8 px-2 rounded-[8px] text-[13px] font-bold tabular-nums transition-colors cursor-pointer ${FOCUS_RING} ${
                                    active
                                      ? 'bg-white/[0.14] text-white'
                                      : 'text-white/55 hover:text-white'
                                  }`}
                                >
                                  {coeff}
                                </button>
                              );
                            })}
                          </div>
                        </div>

                        {/* 2. Chapter Difficulty */}
                        <div className="flex flex-col gap-1.5">
                          <span className="text-[11px] font-bold uppercase tracking-[0.08em] text-white/45">
                            Chapter difficulty
                          </span>
                          <div
                            role="radiogroup"
                            aria-label="Filter by chapter difficulty"
                            className="grid grid-cols-4 gap-0.5 rounded-xl bg-[#050507] border border-white/[0.12] p-0.5"
                          >
                            {(['all', 'Easy', 'Medium', 'Hard'] as const).map((diff) => {
                              const active = difficultyFilter === diff;
                              return (
                                <button
                                  key={diff}
                                  type="button"
                                  role="radio"
                                  aria-checked={active}
                                  onClick={() => setDifficultyFilter(diff)}
                                  className={`h-8 rounded-[8px] text-[12.5px] font-bold transition-colors cursor-pointer ${FOCUS_RING} ${
                                    active
                                      ? 'bg-white/[0.14] text-white'
                                      : 'text-white/55 hover:text-white'
                                  }`}
                                >
                                  {diff === 'all' ? 'All' : diff}
                                </button>
                              );
                            })}
                          </div>
                        </div>

                        {/* 3. Revision Focus Toggle */}
                        <div className="pt-2.5 border-t border-white/[0.08] flex items-center justify-between gap-3">
                          <div className="flex flex-col">
                            <span className="text-[13.5px] font-semibold text-white/90 leading-tight">
                              Hide mastered
                            </span>
                            <span className="text-[12px] text-white/50 leading-snug">
                              Show only chapters left to review
                            </span>
                          </div>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={hideMastered}
                            aria-label="Hide mastered chapters"
                            onClick={() => setHideMastered((v) => !v)}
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
                              onClick={clearFilters}
                              className={`text-[12.5px] font-semibold text-white/60 hover:text-white px-2 py-1 rounded-lg hover:bg-white/[0.06] transition-colors cursor-pointer ${FOCUS_RING}`}
                            >
                              Reset filters
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Enlarged Sort Button */}
                  <div className="relative flex-1 sm:flex-initial">
                    <button
                      type="button"
                      onClick={() =>
                        setOpenFilterMenu((prev) => (prev === 'sort' ? null : 'sort'))
                      }
                      aria-haspopup="menu"
                      aria-expanded={openFilterMenu === 'sort'}
                      className={`w-full sm:w-auto inline-flex items-center justify-center gap-2.5 h-[48px] sm:h-[56px] px-4 sm:px-5 rounded-2xl bg-[#050507] border text-[14.5px] font-bold transition-colors cursor-pointer whitespace-nowrap ${FOCUS_RING} ${
                        openFilterMenu === 'sort'
                          ? 'border-white/30 text-white'
                          : 'border-white/[0.14] text-white/80 hover:text-white hover:border-white/25'
                      }`}
                    >
                      <ArrowUpDown
                        className="w-4 h-4 text-white/60 shrink-0"
                        aria-hidden="true"
                      />
                      <span>
                        {sortBy === 'coeff'
                          ? 'Coeff. ↓'
                          : sortBy === 'chapters'
                            ? 'Chapters ↓'
                            : sortBy === 'priority'
                              ? 'To review ↓'
                              : 'A–Z'}
                      </span>
                      <ChevronDown
                        className={`w-4 h-4 text-white/45 transition-transform ${
                          openFilterMenu === 'sort' ? 'rotate-180 text-white' : ''
                        }`}
                        aria-hidden="true"
                      />
                    </button>

                    {openFilterMenu === 'sort' && (
                      <div
                        role="menu"
                        className="absolute right-0 top-full mt-2 w-52 rounded-2xl bg-[#000000] border border-white/[0.16] p-1.5 z-40 shadow-[0_18px_42px_rgba(0,0,0,0.9)]"
                      >
                        <div className="px-2.5 pt-1.5 pb-2 mb-1 border-b border-white/[0.08] text-[10.5px] font-bold uppercase tracking-[0.09em] text-white/45 select-none">
                          Sort courses
                        </div>
                        <div className="flex flex-col gap-0.5">
                          {(
                            [
                              { id: 'coeff', label: 'Highest Coeff.' },
                              { id: 'chapters', label: 'Most Chapters' },
                              { id: 'priority', label: 'Most to Review' },
                              { id: 'name', label: 'Name (A–Z)' },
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
                                className={`w-full flex items-center justify-between px-2.5 py-2 rounded-xl text-[13px] font-semibold border transition-colors cursor-pointer ${FOCUS_RING} ${
                                  active
                                    ? 'bg-[#050507] border-white/[0.16] text-white'
                                    : 'border-transparent text-white/75 hover:bg-white/[0.05] hover:text-white'
                                }`}
                              >
                                <span>{opt.label}</span>
                                {active && (
                                  <Check className="w-3.5 h-3.5 text-white" aria-hidden="true" />
                                )}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Active Filter Chips Row (only shown when filters are active) */}
              {activeFilterCount > 0 && (
                <div className="flex items-center gap-2 flex-wrap">
                  {coeffFilter !== 'all' && (
                    <button
                      type="button"
                      onClick={() => setCoeffFilter('all')}
                      aria-label={`Remove coefficient ${coeffFilter} filter`}
                      className={`inline-flex items-center gap-1.5 h-8 px-3 rounded-xl bg-[#050507] border border-white/[0.16] text-[13px] font-semibold text-white hover:border-white/30 transition-colors cursor-pointer ${FOCUS_RING}`}
                    >
                      <span style={LANDING_NUMERAL_STYLE} className="tabular-nums">
                        Coeff. {coeffFilter}
                      </span>
                      <X className="w-3.5 h-3.5 text-white/55" aria-hidden="true" />
                    </button>
                  )}

                  {difficultyFilter !== 'all' && (
                    <button
                      type="button"
                      onClick={() => setDifficultyFilter('all')}
                      aria-label={`Remove ${difficultyFilter} difficulty filter`}
                      className={`inline-flex items-center gap-1.5 h-8 px-3 rounded-xl bg-[#050507] border border-white/[0.16] text-[13px] font-semibold hover:border-white/30 transition-colors cursor-pointer ${FOCUS_RING} ${DIFFICULTY_COLOR[difficultyFilter]}`}
                    >
                      <span>{difficultyFilter}</span>
                      <X className="w-3.5 h-3.5 text-white/55" aria-hidden="true" />
                    </button>
                  )}

                  {hideMastered && (
                    <button
                      type="button"
                      onClick={() => setHideMastered(false)}
                      aria-label="Show mastered chapters"
                      className={`inline-flex items-center gap-1.5 h-8 px-3 rounded-xl bg-[#050507] border border-white/[0.16] text-[13px] font-semibold text-white hover:border-white/30 transition-colors cursor-pointer ${FOCUS_RING}`}
                    >
                      <span>To review</span>
                      <X className="w-3.5 h-3.5 text-white/55" aria-hidden="true" />
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={clearFilters}
                    className={`h-8 px-2.5 rounded-xl text-[13px] font-semibold text-white/55 hover:text-white transition-colors cursor-pointer ${FOCUS_RING}`}
                  >
                    Clear all
                  </button>
                </div>
              )}
            </div>

            {/* Single-Header Obsidian Courses Table (matches Documents Files table) */}
            <section className="shrink-0 rounded-2xl bg-[#050507] border border-white/[0.12] w-full">
              <div className="grid grid-cols-1 sm:grid-cols-[1fr_130px_105px_115px_36px] items-center gap-4 px-5 sm:px-6 py-4 bg-[#000000] border-b border-white/[0.08] rounded-t-2xl">
                <h2 className="text-[14px] sm:text-[14.5px] font-extrabold text-white/85 uppercase tracking-[0.09em]">
                  Courses
                </h2>
                <div className="hidden sm:block text-[13px] font-bold text-white/65 uppercase tracking-[0.09em]">
                  Chapters
                </div>
                <div className="hidden sm:block text-[13px] font-bold text-white/65 uppercase tracking-[0.09em] text-right">
                  Coeff.
                </div>
                <div className="hidden sm:block text-[13px] font-bold text-white/65 uppercase tracking-[0.09em] text-right">
                  Mastered
                </div>
                <div className="hidden sm:block" aria-hidden="true" />
              </div>

              {overviewLoading ? <div role="status" className="p-4 text-zinc-400">{!overview.error && 'Loading curriculum…'}</div> : !visibleSubjects.length ? (
                <div className="px-6 py-16 text-center rounded-b-2xl">
                  <p className="text-[16px] font-bold text-white mb-1.5">
                    No matching courses or chapters
                  </p>
                  <p className="text-[14.5px] text-white/55 mb-5">
                    Clear your search or active filters to view all courses.
                  </p>
                  <button
                    type="button"
                    onClick={resetAllFilters}
                    className={`px-5 py-2.5 rounded-full bg-[#000000] border border-white/[0.16] hover:border-white/30 text-[14px] font-bold text-white transition-colors cursor-pointer ${FOCUS_RING}`}
                  >
                    Reset Filters
                  </button>
                </div>
              ) : (
                <>
                  <div className="divide-y divide-white/[0.06]">
                    {visibleSubjects.map((sub, idx) => {
                      const isExpanded = courseExpanded(sub.id);
                      const isLastCourse = idx === visibleSubjects.length - 1;
                      const summary = summaries?.get(sub.id);
                      const masteredCount = summary?.mastered_count ?? 0;
                      const totalCount = summary?.chapter_count ?? 0;
                      const isFullyMastered = totalCount > 0 && masteredCount === totalCount;
                      const chapterCountLabel = hasChapterFilter ? (summary?.matching_count ?? 0) + ' / ' + totalCount : String(totalCount);

                    return (
                      <div key={sub.id} className="flex flex-col w-full">
                        <button
                          type="button"
                          onClick={() => toggleSubject(sub.id)}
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
                              {isFullyMastered ? 'All chapters mastered' : totalCount ? (totalCount - masteredCount) + ' to review' : 'No chapters yet'}
                              </span>
                              <div
                                style={LANDING_NUMERAL_STYLE}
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
                            <span style={LANDING_NUMERAL_STYLE} className="tabular-nums">
                              {chapterCountLabel}
                            </span>{' '}
                            {totalCount === 1 ? 'chapter' : 'chapters'}
                          </div>

                          <div
                            style={LANDING_NUMERAL_STYLE}
                            className="hidden sm:block text-[15.5px] font-semibold text-white/95 tabular-nums text-right whitespace-nowrap"
                          >
                            {sub.coefficient ? `Coeff. ${sub.coefficient}` : '—'}
                          </div>

                          <div
                            style={LANDING_NUMERAL_STYLE}
                            className="hidden sm:block text-[15.5px] font-medium text-white/65 tabular-nums text-right whitespace-nowrap"
                          >
                            <span
                              className={
                                masteredCount > 0
                                  ? 'text-[#facc15] font-bold'
                                  : 'text-white/85 font-semibold'
                              }
                            >
                              {masteredCount}
                            </span>{' '}
                            / {totalCount}
                          </div>

                          <div className="hidden sm:flex justify-end" aria-hidden="true">
                            <ChevronDown
                              className={`w-[18px] h-[18px] transition-all duration-200 ${
                                isExpanded
                                  ? 'rotate-180 text-white'
                                  : 'text-white/55 group-hover:text-white'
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
                            <CurriculumChapters key={filterKey} subjectId={sub.id} name={sub.name}
                              filters={filters} version={chapterVersions[sub.id] ?? 0}>
                              {(visibleChapters) => <>
                            {visibleChapters.length === 0 ? (
                              <div className="px-5 sm:px-7 py-8 text-center">
                                <p className="text-[14.5px] text-white/55 mb-3">
                                  No chapters in {sub.name} yet.
                                </p>
                                <button
                                  type="button"
                                  disabled={!canAddChapter} aria-label={"Add Chapter to " + sub.name}
                                    onClick={() => {
                                      setDefaultSubjectForNewChapter(sub.id);
                                    setIsNewChapterModalOpen(true);
                                  }}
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
                                    disabled={!canAddChapter} aria-label={"Add Chapter to " + sub.name}
                                    onClick={() => {
                                      setDefaultSubjectForNewChapter(sub.id);
                                      setIsNewChapterModalOpen(true);
                                    }}
                                    className={`inline-flex items-center gap-1.5 text-[14px] font-semibold text-white/65 hover:text-white transition-colors cursor-pointer py-1 ${FOCUS_RING} rounded-lg`}
                                  >
                                    <Plus className="w-4 h-4" aria-hidden="true" />
                                    <span>Add chapter</span>
                                  </button>

                                  {onOpenNewSession && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        const next = getNextUnmastered(visibleChapters);
                                        onOpenNewSession({
                                          title: next
                                            ? `Revise ${next.title}`
                                            : `Review ${sub.name}`,
                                          subjectId: sub.id,
                                        });
                                      }}
                                      className={`inline-flex items-center gap-1.5 text-[14px] font-semibold text-white/65 hover:text-white transition-colors cursor-pointer py-1 ${FOCUS_RING} rounded-lg`}
                                    >
                                      <Calendar className="w-4 h-4" aria-hidden="true" />
                                      <span>Schedule revision</span>
                                    </button>
                                  )}
                                </div>
                              </>
                            )}
                              </>}
                            </CurriculumChapters>
                          </div>
                        )}
                      </div>
                    );
                  })}
                  </div>
                  <CurriculumPagination label="Subject pages" page={subjectPage}
                    hasNext={subjectPage < maxPage} onChange={(page) => setPosition({ key: subjectPageKey, page })} />
                </>
              )}
            </section>
          </>
        )}
      </div>

      <Suspense fallback={null}>
      {isNewSubjectModalOpen && <NewSubjectModal
        isOpen={isNewSubjectModalOpen}
        onClose={() => {
          setIsNewSubjectModalOpen(false);
          updateUrlParam('modal', null);
        }}
        onSubmit={onAddSubject}
      />}

      {/* New Chapter Modal */}
      {isNewChapterModalOpen && <NewChapterModal
        isOpen={isNewChapterModalOpen}
        subjects={subjects}
        defaultSubjectId={defaultSubjectForNewChapter}
        nextChapterNumber={(subjectId) => {
          const summary = summaries?.get(subjectId);
          return summary && summary.last_number + 1;
        }}
        onClose={() => {
          setIsNewChapterModalOpen(false);
          updateUrlParam('modal', null);
        }}
        onSubmit={async (subjectId, chapter) => {
          await onAddChapter(subjectId, chapter);
          refreshCurriculum(subjectId);
        }}
      />}

      {/* Chapter Details Modal */}
      {selectedChapterDetails && <ChapterDetailsModal
        isOpen={selectedChapterDetails !== null}
        chapter={selectedChapterDetails?.chapter || null}
        subject={selectedChapterDetails?.subject || null}
        onClose={() => {
          setSelectedChapterDetails(null);
          updateUrlParam('modal', null);
        }}
        onLevelChange={(newLevel) => {
          if (selectedChapterDetails) {
            handleUpdateChapterLevel(
              selectedChapterDetails.subject.id,
              selectedChapterDetails.chapter.id,
              newLevel
            );
          }
        }}
        onScheduleRevision={(ch, sub) => {
          onOpenNewSession?.({
            title: `Revise ${ch.title}`,
            subjectId: sub.id,
          });
        }}
      />}
      </Suspense>
    </div>
  );
};
