import React, { useState, useEffect, useRef } from 'react';
import {
  FileText,
  BookOpen,
  Calendar,
  Check,
  FolderOpen,
  CloudCheck,
  Sparkles,
} from 'lucide-react';
import { LatexMath } from '../../common/LatexMath';

type StageIndex = 0 | 1 | 2 | 3;

interface SectionOutline {
  num: string;
  title: string;
  theorems: number;
  exercises: number;
  masteryPct: number;
}

const COURSE_TRACE = {
  subject: 'Linear Algebra',
  workspaceSlug: 'linear-algebra',
  doc: {
    fileName: 'Ch01.LinearAlgebra.pdf',
    folderPath: 'Linear Algebra / Ch. 01 · Transformations & Matrices',
    pages: 18,
    extractedTheorems: 5,
    extractedExercises: 12,
    sections: [
      { num: '01', title: 'Matrix Operations & Properties', theorems: 2, exercises: 4, masteryPct: 100 },
      { num: '02', title: 'Determinants & Inverses', theorems: 1, exercises: 5, masteryPct: 100 },
      { num: '03', title: 'Eigenvalues & Scaling', theorems: 2, exercises: 3, masteryPct: 25 },
    ] satisfies SectionOutline[],
  },
  syllabus: {
    chapterNum: '01',
    chapterTitle: 'Linear Transformations & Matrices',
    masteryPct: 75, // Exact average of sections: (100 + 100 + 25) / 3 = 75%
  },
  calendar: {
    dayLabel: 'Thursday, Oct 17',
    timeRange: '16:00 – 17:30',
  },
} as const;

const STAGES = [
  {
    index: 0 as StageIndex,
    num: '01',
    module: 'Smart Vault',
    slug: 'vault',
    shortLabel: 'Upload PDF',
    summary: 'Auto-indexed into your subject directory with instant chapter filing.',
    bullets: [
      'Organized by subject and syllabus chapter',
      'Theorems and exercises structured per section',
    ],
    icon: FileText,
  },
  {
    index: 1 as StageIndex,
    num: '02',
    module: 'AI Copilot',
    slug: 'copilot',
    shortLabel: 'AI Assistant',
    summary: 'Grounded mathematical reasoning anchored directly to your lecture PDF.',
    bullets: [
      'Exact section and page citations for every formula',
      'Plain-language intuition with symbol-by-symbol keys',
    ],
    icon: Sparkles,
  },
  {
    index: 2 as StageIndex,
    num: '03',
    module: 'Curriculum',
    slug: 'syllabus',
    shortLabel: 'Track Syllabus',
    summary: 'Section-by-section mastery mapped straight from your lecture outline.',
    bullets: [
      'Live chapter readiness updated as you complete sections',
      'Pinpoints unfinished topics ready for your next study block',
    ],
    icon: BookOpen,
  },
  {
    index: 3 as StageIndex,
    num: '04',
    module: 'Timetable',
    slug: 'calendar',
    shortLabel: 'Block Revision',
    summary: 'Automated study sessions scheduled around your existing classes.',
    bullets: [
      'Zero overlap with lectures, tutorials, or exams',
      'Built-in rest buffers to protect focused deep work',
    ],
    icon: Calendar,
  },
] as const;

interface AlulaConnectedWorkflowProps {
  onNavigateApp?: () => void;
  onOpenAuth?: (mode: 'signin' | 'signup') => void;
}

export const AlulaConnectedWorkflow: React.FC<AlulaConnectedWorkflowProps> = React.memo(() => {
  const [activeStage, setActiveStage] = useState<StageIndex>(0);
  const [visible, setVisible] = useState<boolean>(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return true;
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  });
  const sectionRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (visible || typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const el = sectionRef.current;
    if (!el) return;
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          obs.disconnect();
        }
      },
      { rootMargin: '-40px 0px', threshold: 0.05 }
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [visible]);

  const revealClass = (delayClass: string) =>
    `transition-[opacity,transform,border-color,background-color] duration-500 ease-[cubic-bezier(0.16,1,0.3,1)] ${delayClass} ${
      visible ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-7'
    }`;

  const trace = COURSE_TRACE;
  const targetSection = trace.doc.sections[2];
  const currentStageMeta = STAGES[activeStage];

  const handleStageSelect = (idx: StageIndex) => {
    setActiveStage(idx);
  };

  const handleStageKeyDown = (e: React.KeyboardEvent, idx: StageIndex) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
      e.preventDefault();
      handleStageSelect(((idx + 1) % 4) as StageIndex);
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
      e.preventDefault();
      handleStageSelect(((idx + 3) % 4) as StageIndex);
    }
  };

  const renderSpineNumber = (st: (typeof STAGES)[number], isActive: boolean, isPassed: boolean) => {
    if (isPassed) {
      return (
        <span className="w-12 h-12 rounded-full flex items-center justify-center shrink-0 border border-emerald-500/35 bg-[#0a1510] text-emerald-400 transition-all">
          <Check className="w-4 h-4" aria-hidden="true" />
        </span>
      );
    }

    if (isActive) {
      return (
        <span className="w-12 h-12 rounded-full flex items-center justify-center shrink-0 font-space font-bold text-base sm:text-[17px] tracking-tight border border-white/30 bg-black text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.1),0_4px_12px_rgba(0,0,0,0.8)] transition-all">
          {st.num}
        </span>
      );
    }

    return (
      <span className="w-12 h-12 rounded-full flex items-center justify-center shrink-0 font-space font-medium text-base sm:text-[17px] border border-white/[0.06] bg-black text-zinc-400 transition-all">
        {st.num}
      </span>
    );
  };

  const renderFocusedStagePreview = (stage: StageIndex) => {
    if (stage === 0) {
      return (
        <div key="stage-0" className="workflow-stage-enter space-y-7">
          {/* File Identity */}
          <div className="flex flex-wrap items-start justify-between gap-4 pb-6 border-b border-white/[0.06]">
            <div className="flex items-start gap-3.5 min-w-0">
              <div className="w-11 h-11 rounded-xl bg-white/[0.06] text-white flex items-center justify-center shrink-0 mt-0.5">
                <FileText className="w-5 h-5" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <div className="text-xl sm:text-2xl font-bold text-white tracking-tight truncate">
                  {trace.doc.fileName}
                </div>
                <div className="flex items-center gap-2 text-sm text-zinc-400 font-mono mt-1">
                  <FolderOpen className="w-4 h-4 text-zinc-400 shrink-0" aria-hidden="true" />
                  <span className="truncate">{trace.doc.folderPath}</span>
                </div>
              </div>
            </div>
            <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-emerald-500/10 text-emerald-300 text-xs sm:text-[13px] font-mono font-semibold shrink-0">
              <CloudCheck className="w-4 h-4" aria-hidden="true" />
              <span>Synced</span>
            </span>
          </div>

          {/* 3 Clean Key Figures (Centered, High Clarity) */}
          <div className="grid grid-cols-3 gap-6 text-center">
            <div className="flex flex-col items-center justify-center">
              <div className="text-xs sm:text-sm font-mono uppercase tracking-wider text-zinc-200 font-semibold">Pages</div>
              <div className="text-3xl sm:text-4xl font-extrabold text-white tabular-nums mt-1.5 leading-none">
                {trace.doc.pages}
              </div>
            </div>
            <div className="flex flex-col items-center justify-center">
              <div className="text-xs sm:text-sm font-mono uppercase tracking-wider text-zinc-200 font-semibold">Theorems</div>
              <div className="text-3xl sm:text-4xl font-extrabold text-white tabular-nums mt-1.5 leading-none">
                {trace.doc.extractedTheorems}
              </div>
            </div>
            <div className="flex flex-col items-center justify-center">
              <div className="text-xs sm:text-sm font-mono uppercase tracking-wider text-zinc-200 font-semibold">Exercises</div>
              <div className="text-3xl sm:text-4xl font-extrabold text-white tabular-nums mt-1.5 leading-none">
                {trace.doc.extractedExercises}
              </div>
            </div>
          </div>

          {/* Clean Indexed Outline (Bigger Rows & Clearer Metadata) */}
          <div className="divide-y divide-white/[0.08] border-t border-white/[0.08]">
            {trace.doc.sections.map((sec) => (
              <div key={sec.num} className="py-4.5 sm:py-5 flex items-center justify-between gap-4">
                <div className="flex items-center gap-3.5 sm:gap-4 min-w-0">
                  <span className="text-base sm:text-lg font-space font-bold text-zinc-400 shrink-0">
                    {sec.num}
                  </span>
                  <span className="text-base sm:text-lg font-semibold text-white truncate">{sec.title}</span>
                </div>
                <div className="flex items-center gap-2.5 text-sm sm:text-base font-mono shrink-0 tabular-nums">
                  <span>
                    <strong className="font-bold text-white">{sec.theorems}</strong>{' '}
                    <span className="font-semibold text-[#facc15]">{sec.theorems === 1 ? 'Theorem' : 'Theorems'}</span>
                  </span>
                  <span className="text-zinc-600 font-semibold" aria-hidden="true">·</span>
                  <span>
                    <strong className="font-bold text-white">{sec.exercises}</strong>{' '}
                    <span className="font-semibold text-emerald-400">{sec.exercises === 1 ? 'Exercise' : 'Exercises'}</span>
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
      );
    }

    if (stage === 1) {
      return (
        <div key="stage-1-copilot" className="workflow-stage-enter space-y-6">
          {/* Student Question */}
          <div className="space-y-1.5">
            <div className="text-xs sm:text-[13px] font-mono uppercase tracking-wider text-zinc-200 font-semibold">
              Question
            </div>
            <p className="text-lg sm:text-xl text-white font-semibold tracking-tight">
              &ldquo;What is the geometric intuition of an eigenvector?&rdquo;
            </p>
          </div>

          {/* Clear, Objective AI Explanation */}
          <div className="space-y-2 pt-4 border-t border-white/[0.08]">
            <div className="text-xs sm:text-[13px] font-mono uppercase tracking-wider text-zinc-200 font-semibold">
              Intuition
            </div>
            <p className="text-sm sm:text-base text-zinc-300 leading-relaxed text-pretty">
              Most vectors change direction under matrix transformation. An <strong className="text-white font-semibold">eigenvector</strong> is a unique direction that never rotates—it stays on its original line and only stretches or shrinks by factor <LatexMath math="\lambda" className="text-[#facc15] font-semibold" />.
            </p>
          </div>

          {/* 2-Column Split Bento: Formula Hero + Parameter Instrument */}
          <div className="grid grid-cols-1 sm:grid-cols-12 gap-3.5 items-stretch">
            {/* Left 7-Col: Obsidian Formula Cell */}
            <div className="sm:col-span-7 p-5 sm:p-6 rounded-2xl bg-[#08080c] border border-white/[0.08] flex flex-col justify-between gap-4">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs sm:text-[13px] font-mono text-zinc-200 font-medium">
                  Definition · Section {targetSection.num}
                </span>
                <span className="text-xs sm:text-[13px] font-mono text-zinc-300 font-semibold">
                  P. 14
                </span>
              </div>

              <div className="py-3 sm:py-4 text-2xl sm:text-3xl font-medium text-white tracking-wide text-center">
                <LatexMath math="A \mathbf{v} = \lambda \mathbf{v}" />
              </div>

              <div className="flex items-center gap-2 text-xs sm:text-[13px] font-mono text-zinc-200 font-medium pt-3 border-t border-white/[0.08] truncate">
                <FileText className="w-3.5 h-3.5 text-zinc-300 shrink-0" aria-hidden="true" />
                <span className="truncate">{trace.doc.fileName}</span>
              </div>
            </div>

            {/* Right 5-Col: Mathematical Parameter Key (Clean Typographic Minimalist) */}
            <div className="sm:col-span-5 p-5 sm:p-6 rounded-2xl bg-[#08080c] border border-white/[0.08] flex flex-col justify-between gap-3">
              <div className="text-xs sm:text-[13px] font-mono uppercase tracking-wider text-zinc-200 font-semibold">
                Parameters
              </div>

              <div className="divide-y divide-white/[0.06]">
                {/* Parameter A */}
                <div className="flex items-center gap-3.5 py-3">
                  <span className="w-6 shrink-0 font-mono text-base font-semibold text-white tracking-wide text-center">
                    <LatexMath math="A" />
                  </span>
                  <span className="text-sm font-medium text-zinc-200 text-left">
                    Transformation Matrix
                  </span>
                </div>

                {/* Parameter v */}
                <div className="flex items-center gap-3.5 py-3">
                  <span className="w-6 shrink-0 font-mono text-base font-semibold text-white tracking-wide text-center">
                    <LatexMath math="\mathbf{v}" />
                  </span>
                  <span className="text-sm font-medium text-zinc-200 text-left">
                    Invariant Direction
                  </span>
                </div>

                {/* Parameter lambda */}
                <div className="flex items-center gap-3.5 py-3">
                  <span className="w-6 shrink-0 font-mono text-base font-semibold text-[#facc15] tracking-wide text-center">
                    <LatexMath math="\lambda" />
                  </span>
                  <span className="text-sm font-medium text-zinc-200 text-left">
                    Scaling Factor
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>
      );
    }

    if (stage === 2) {
      return (
        <div key="stage-2" className="workflow-stage-enter space-y-6">
          {/* Chapter Header + Live Readiness % */}
          <div className="space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2.5 mb-2">
                  <span className="w-2 h-2 rounded-full bg-[#facc15] shrink-0" aria-hidden="true" />
                  <span className="text-sm sm:text-[15px] font-mono uppercase tracking-wider text-zinc-200 font-semibold">
                    {trace.subject} · Chapter {trace.syllabus.chapterNum}
                  </span>
                </div>
                <h3 className="text-xl sm:text-2xl font-bold text-white tracking-tight leading-snug">
                  {trace.syllabus.chapterTitle}
                </h3>
              </div>

              <div className="text-right shrink-0">
                <div className="flex items-baseline justify-end gap-1.5">
                  <span className="text-3xl sm:text-4xl font-extrabold text-white font-space tabular-nums leading-none">
                    {trace.syllabus.masteryPct}%
                  </span>
                  <span className="text-xs font-mono font-semibold text-[#facc15] uppercase tracking-wider">
                    Mastery
                  </span>
                </div>
              </div>
            </div>

            {/* Clean Progress Bar */}
            <div className="w-full h-2 rounded-full bg-white/[0.08] overflow-hidden">
              <div
                className="h-full rounded-full bg-[#facc15] transition-[width] duration-300 ease-out"
                style={{ width: `${trace.syllabus.masteryPct}%` }}
              />
            </div>
          </div>

          {/* Key Topics List Mapped Directly from PDF Outline */}
          <div className="space-y-3.5">
            <div className="text-xs sm:text-sm font-mono uppercase tracking-wider text-zinc-300 font-semibold">
              Chapter Topics
            </div>

            <div className="divide-y divide-white/[0.08] rounded-2xl bg-[#08080c] border border-white/[0.08] overflow-hidden">
              {trace.doc.sections.map((topic) => (
                <div
                  key={topic.num}
                  className="py-4.5 sm:py-5 px-4.5 sm:px-5 flex items-center justify-between gap-4 hover:bg-white/[0.02] transition-colors"
                >
                  <div className="flex items-center gap-3.5 sm:gap-4 min-w-0">
                    <span className="text-base sm:text-lg font-space font-bold text-zinc-400 shrink-0">
                      {topic.num}
                    </span>
                    <span className="text-base sm:text-lg font-semibold text-white truncate">
                      {topic.title}
                    </span>
                  </div>

                  {/* Minimal Text Status Indicator */}
                  <div className="shrink-0 flex items-center">
                    {topic.masteryPct === 100 && (
                      <span className="flex items-center gap-2 text-sm sm:text-base font-mono text-emerald-400 font-semibold">
                        <Check className="w-4 h-4 text-emerald-400 stroke-[2.5]" aria-hidden="true" />
                        <span>Mastered</span>
                      </span>
                    )}
                    {topic.masteryPct > 0 && topic.masteryPct < 100 && (
                      <span className="flex items-center gap-2 text-sm sm:text-base font-mono text-[#facc15] font-semibold">
                        <span className="w-2 h-2 rounded-full bg-[#facc15] animate-pulse" aria-hidden="true" />
                        <span>In Review · {topic.masteryPct}%</span>
                      </span>
                    )}
                    {topic.masteryPct === 0 && (
                      <span className="flex items-center gap-2 text-sm sm:text-base font-mono text-zinc-400 font-medium">
                        <span className="w-2 h-2 rounded-full bg-zinc-600" aria-hidden="true" />
                        <span>Up Next</span>
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      );
    }

    // Stage 3: Calendar Revision Block (Focus Bento with Numbered Targets)
    return (
      <div key="stage-3" className="workflow-stage-enter space-y-6">
        {/* Header Block (Matching Question & Intuition Typographic Hierarchy) */}
        <div className="space-y-1.5">
          <div className="text-xs sm:text-[13px] font-mono uppercase tracking-wider text-zinc-200 font-semibold">
            Scheduled Block
          </div>
          <p className="text-lg sm:text-xl text-white font-semibold tracking-tight">
            {trace.calendar.dayLabel} · 90-Minute Revision
          </p>
        </div>

        {/* 2-Column Split Bento */}
        <div className="grid grid-cols-1 sm:grid-cols-12 gap-3.5 items-stretch">
          {/* Left 7-Col: Session Anatomy */}
          <div className="sm:col-span-7 p-5 sm:p-6 rounded-2xl bg-[#08080c] border border-white/[0.08] flex flex-col justify-between gap-5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm sm:text-[15px] font-mono text-zinc-200 font-medium">
                Slot 04 · {trace.subject}
              </span>
              <span className="text-sm sm:text-[15px] font-mono text-zinc-200 font-semibold">
                90 Min
              </span>
            </div>

            <div className="space-y-1.5">
              <div className="text-4xl sm:text-[42px] font-bold font-space text-white tracking-tight leading-none">
                {trace.calendar.timeRange}
              </div>
              <div className="text-base sm:text-lg font-semibold text-zinc-100">
                Chapter {trace.syllabus.chapterNum} · {targetSection.title}
              </div>
            </div>

            {/* Concise Numbered Practice Targets (Synced 1:1 with Section 03 Counts) */}
            <div className="space-y-3 pt-3.5 border-t border-white/[0.06] text-[15px] sm:text-base text-zinc-200">
              <div className="flex items-start gap-2.5">
                <span className="font-mono text-sm sm:text-[15px] font-semibold text-zinc-400 shrink-0 select-none tabular-nums pt-[1px]">
                  1.
                </span>
                <span className="leading-snug">
                  Review {targetSection.theorems} core theorems (Eigenbasis &amp; Cayley-Hamilton)
                </span>
              </div>
              <div className="flex items-start gap-2.5">
                <span className="font-mono text-sm sm:text-[15px] font-semibold text-zinc-400 shrink-0 select-none tabular-nums pt-[1px]">
                  2.
                </span>
                <span className="leading-snug">
                  Solve {targetSection.exercises} targeted eigenvalue scaling exercises
                </span>
              </div>
            </div>
          </div>

          {/* Right 5-Col: Telemetry Parameters */}
          <div className="sm:col-span-5 p-5 sm:p-6 rounded-2xl bg-[#08080c] border border-white/[0.08] flex flex-col justify-between gap-4">
            <div className="text-xs sm:text-[13px] font-mono uppercase tracking-wider text-zinc-200 font-semibold">
              Parameters
            </div>

            <div className="divide-y divide-white/[0.06] my-auto">
              <div className="flex items-center gap-4 py-3">
                <span className="w-12 shrink-0 font-mono text-base font-semibold text-white tracking-wide text-left tabular-nums">
                  90m
                </span>
                <span className="text-sm font-medium text-zinc-200 text-left">
                  Deep Work Window
                </span>
              </div>

              <div className="flex items-center gap-4 py-3">
                <span className="w-12 shrink-0 font-mono text-base font-semibold text-emerald-400 tracking-wide text-left tabular-nums">
                  +15m
                </span>
                <span className="text-sm font-medium text-zinc-200 text-left">
                  Rest Buffer
                </span>
              </div>

              <div className="flex items-center gap-4 py-3">
                <span className="w-12 shrink-0 font-mono text-base font-semibold text-[#facc15] tracking-wide text-left tabular-nums">
                  0
                </span>
                <span className="text-sm font-medium text-zinc-200 text-left">
                  Schedule Clashes
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  };

  return (
    <section
      ref={sectionRef}
      id="workflow"
      aria-labelledby="workflow-section-heading"
      className="relative w-full py-28 px-6 sm:px-10 bg-[#000000] border-t border-white/[0.04] overflow-hidden scroll-mt-24 font-jakarta"
      style={{ contentVisibility: 'auto', containIntrinsicSize: '1px 920px' }}
    >
      {/* Legacy anchor compatibility */}
      <span id="second-brain" className="absolute -top-24" aria-hidden="true" />

      {/* Subtle Background Architectural Blueprint Grid */}
      <div className="absolute inset-0 pointer-events-none" aria-hidden="true">
        <div
          className="absolute inset-0 opacity-[0.03]"
          style={{
            backgroundImage: `
              linear-gradient(to right, rgba(255, 255, 255, 0.08) 1px, transparent 1px),
              linear-gradient(to bottom, rgba(255, 255, 255, 0.08) 1px, transparent 1px)
            `,
            backgroundSize: '64px 64px',
          }}
        />
        <div className="absolute inset-0 bg-gradient-to-b from-black via-transparent to-black" />
      </div>

      <div className="max-w-7xl mx-auto relative z-10">
        {/* Section Header */}
        <div className={`max-w-3xl text-left mb-14 ${revealClass('')}`}>
          <h2
            id="workflow-section-heading"
            className="text-4xl sm:text-5xl md:text-6xl font-extrabold text-white tracking-tight leading-[1.08] mb-5 text-balance font-jakarta"
          >
            One lecture PDF.{' '}
            <span className="font-serif italic font-normal text-[#facc15]">Four synced views.</span>
          </h2>
          <p className="text-lg sm:text-xl text-zinc-400 max-w-2xl leading-relaxed font-sans text-pretty">
            Upload a handout once. GetStudy breaks down proofs with AI, tracks your syllabus readiness, and schedules conflict-free revision automatically.
          </p>
        </div>

        {/* ================================================================= */}
        {/* MINIMALIST ARCHITECTURAL STUDIO                                   */}
        {/* ================================================================= */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 lg:gap-10 items-start">
          {/* Left 5-Col Open-Canvas Architectural Vertical Spine */}
          <div className={`lg:col-span-5 relative pl-2 sm:pl-3 space-y-4 ${revealClass('delay-75')}`}>
            {/* Stages Timeline with Rail Track */}
            <div className="relative pt-1">
              {/* Vertical rail track centered cleanly behind the 48px spine nodes */}
              <div
                aria-hidden="true"
                className="absolute left-[40px] top-10 bottom-10 w-px bg-white/[0.08] pointer-events-none"
              >
                <div
                  className="w-full bg-white/40 transition-[height] duration-300 ease-out"
                  style={{ height: `${(activeStage / 3) * 100}%` }}
                />
              </div>

              <div role="tablist" aria-label="Study loop timeline" className="space-y-3 relative z-10">
                {STAGES.map((st) => {
                  const isActive = activeStage === st.index;
                  const isPassed = st.index < activeStage;
                  return (
                    <button
                      key={st.num}
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      onClick={() => handleStageSelect(st.index)}
                      onKeyDown={(e) => handleStageKeyDown(e, st.index)}
                      className={`w-full text-left flex items-start gap-4 p-4 rounded-2xl border transition-colors cursor-pointer ${
                        isActive
                          ? 'bg-black border-white/[0.08] hover:border-white/[0.16] shadow-[inset_0_1px_0_0_rgba(255,255,255,0.06),0_12px_32px_rgba(0,0,0,0.9)]'
                          : 'bg-transparent border-transparent hover:bg-white/[0.03]'
                      }`}
                    >
                      {/* Numbered Spine Node */}
                      {renderSpineNumber(st, isActive, isPassed)}

                      <div className="min-w-0 flex-1 pt-1.5 sm:pt-2">
                        <div
                          className={`text-lg font-bold tracking-tight ${
                            isActive ? 'text-white' : 'text-zinc-300'
                          }`}
                        >
                          {st.shortLabel}
                        </div>

                        {/* Progressive Disclosure: Expand full narrative only on active node */}
                        {isActive && (
                          <div className="workflow-stage-enter mt-2.5 space-y-2.5">
                            <p className="text-sm text-zinc-300 leading-relaxed text-pretty">
                              {st.summary}
                            </p>
                            <ul className="space-y-1.5 pt-2 border-t border-white/[0.06]">
                              {st.bullets.map((b) => (
                                <li key={b} className="flex items-start gap-2 text-sm text-zinc-300 leading-relaxed">
                                  <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-1" aria-hidden="true" />
                                  <span>{b}</span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
        </div>

          {/* Right 7-Col Elevated Obsidian App Preview Stage (No Arrow Buttons, No Footer) */}
          <div className={`lg:col-span-7 relative rounded-3xl bg-[#060609] border border-white/[0.08] overflow-hidden shadow-[0_28px_80px_rgba(0,0,0,0.92)] ${revealClass('delay-150')}`}>
            <div
              aria-hidden="true"
              className="absolute top-0 inset-x-0 h-px bg-gradient-to-r from-transparent via-white/[0.18] to-transparent pointer-events-none"
            />

            {/* App Stage Header: Terminal Prompt (Landing Page Gold Accent - Prominent Size) */}
            <div className="px-6 sm:px-8 py-4 sm:py-4.5 bg-[#08080c] border-b border-white/[0.06] flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0 text-sm sm:text-base font-mono">
                <span className="text-[#facc15] font-semibold shrink-0">getstudy:</span>
                <span className="text-zinc-400 shrink-0">~/{trace.workspaceSlug}/</span>
                <span className="text-white font-bold truncate">
                  {currentStageMeta.slug}
                </span>
                <span className="w-2 h-4 sm:h-4.5 bg-zinc-300 inline-block align-middle shrink-0 animate-pulse" aria-hidden="true" />
              </div>
            </div>

            {/* Stage Body */}
            <div className="p-7 sm:p-10 bg-[#050507]">
              {renderFocusedStagePreview(activeStage)}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
});

AlulaConnectedWorkflow.displayName = 'AlulaConnectedWorkflow';
export default AlulaConnectedWorkflow;
