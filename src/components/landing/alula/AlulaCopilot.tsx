import React, { useState, useEffect, useRef } from 'react';
import { LazyMotion, MotionConfig, domMax, m, AnimatePresence, useScroll, useMotionValueEvent, useReducedMotion } from 'framer-motion';
import {
  Calendar,
  CheckSquare,
  BookOpen,
  Check,
  RotateCcw,
  TrendingUp,
} from 'lucide-react';
import { LatexMath } from '../../common/LatexMath';

interface AlulaCopilotProps {
  onNavigateApp?: () => void;
  onOpenAuth?: (mode: 'signin' | 'signup') => void;
}

type ScenarioId = 'reschedule' | 'sprint' | 'catchup';

const SCENARIO_ORDER: ScenarioId[] = ['reschedule', 'sprint', 'catchup'];

interface TaskItem {
  id: string;
  title: string;
  time: string;
}

interface ScenarioData {
  id: ScenarioId;
  label: string;
  prompt: string;
  calendar: {
    category?: string;
    title: string;
    detail?: string;
  };
  tasks: {
    category?: string;
    items: TaskItem[];
  };
  summary: {
    category?: string;
    title: string;
    equation?: string;
    snippet: string;
  };
}

const SCENARIOS: Record<ScenarioId, ScenarioData> = {
  reschedule: {
    id: 'reschedule',
    label: 'Weekend Reschedule',
    prompt:
      "I'm exhausted tonight. Move my 2-hour study session to Saturday morning, organize my remaining exercises into a task list, and summarize the key concepts from today's lecture.",
    calendar: {
      title: 'Saturday, 10:00 – 12:00',
      detail: 'Calculus · Deep Focus Block (120m)',
    },
    tasks: {
      items: [
        { id: 'resched-t1', title: 'Solve Problem Set 4 (Problems 1–5)', time: '45m' },
        { id: 'resched-t2', title: 'Review Chain Rule & Key Formulas', time: '20m' },
        { id: 'resched-t3', title: 'Re-attempt Practice Exam Question 2', time: '35m' },
        { id: 'resched-t4', title: 'Verify Answers & Update Formula Sheet', time: '20m' },
      ],
    },
    summary: {
      title: 'Chain Rule for Derivatives',
      equation: "(f \\circ g)'(x) = f'(g(x)) \\cdot g'(x)",
      snippet:
        '“Differentiate the outside function, leave the inside unchanged, then multiply by the derivative of the inside.”',
    },
  },
  sprint: {
    id: 'sprint',
    label: 'Exam Sprint Setup',
    prompt:
      'I have an exam next Tuesday. Build a structured 5-day study plan, convert my lecture notes into revision flashcards, and set countdown milestones.',
    calendar: {
      category: '5-Day Revision',
      title: '14 Study Blocks Allocated',
      detail: 'Daily revision split across 5 days',
    },
    tasks: {
      category: 'Preparation Queue',
      items: [
        { id: 'sprint-t1', title: 'Draft Active Recall Deck (Ch 1 – 3)', time: '35m' },
        { id: 'sprint-t2', title: '2024 Practice Exam Simulation', time: '90m' },
        { id: 'sprint-t3', title: 'Formulas & Derivatives Self-Quiz', time: '25m' },
      ],
    },
    summary: {
      category: 'Active Recall Deck',
      title: 'Fundamental Theorem of Calculus',
      equation: '\\int_{a}^{b} f(x) \\, dx = F(b) - F(a)',
      snippet:
        '“The definite integral equals the net change in any antiderivative F evaluated across the interval [a, b].”',
    },
  },
  catchup: {
    id: 'catchup',
    label: 'Coursework Catch-Up',
    prompt:
      'I missed two lectures this week and have an assignment due Friday. Help me catch up, adjust my timetable, and list exactly what I need to complete.',
    calendar: {
      category: 'Adjusted Timetable',
      title: '2 Catch-Up Sessions',
      detail: 'Calculus Lecture 07 & Problem Set 4',
    },
    tasks: {
      category: 'Catch-Up Action Plan',
      items: [
        { id: 'catchup-t1', title: 'Watch Lecture 07 (Integration Techniques)', time: '50m' },
        { id: 'catchup-t2', title: 'Complete Problem Set 4 (Problems 1 – 4)', time: '45m' },
        { id: 'catchup-t3', title: 'Review Lecture 08 Summary Handout', time: '25m' },
      ],
    },
    summary: {
      category: 'Condensed Brief',
      title: 'Integration by Parts & Substitution',
      equation: '\\int u \\, dv = u v - \\int v \\, du',
      snippet:
        '“Core integration methods: formula and step-by-step worked example solutions extracted for Friday deadline.”',
    },
  },
};

export const AlulaCopilot: React.FC<AlulaCopilotProps> = React.memo(() => {
  const workbenchRef = useRef<HTMLDivElement>(null);

  const { scrollYProgress } = useScroll({
    target: workbenchRef,
    offset: ['start 90%', 'center 65%'],
  });

  const prefersReducedMotion = useReducedMotion();
  const [activeScenario, setActiveScenario] = useState<ScenarioId>('reschedule');
  const [tabDirection, setTabDirection] = useState<1 | -1>(1);
  const [hasSwitchedTab, setHasSwitchedTab] = useState<boolean>(false);
  const [displayedPrompt, setDisplayedPrompt] = useState<string>('');
  const [isTyping, setIsTyping] = useState<boolean>(false);
  const [executionStage, setExecutionStage] = useState<number>(0);
  const hasCompletedRef = useRef<boolean>(false);
  const maxProgressRef = useRef<number>(0);
  const lastStateRef = useRef<{ chars: number; stage: number; typing: boolean }>({
    chars: 0,
    stage: 0,
    typing: false,
  });


  const [checkedTasks, setCheckedTasks] = useState<Record<string, boolean>>({
    'resched-t1': true,
    'sprint-t1': true,
    'catchup-t1': true,
    'sprint-q1': true,
    'catchup-deliv-1': true,
    'catchup-act-1': true,
  });

  const toggleTask = (id: string) => {
    setCheckedTasks((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleSelectScenario = (id: ScenarioId) => {
    if (id === activeScenario && hasCompletedRef.current) return;
    if (id !== activeScenario) {
      const prevIdx = SCENARIO_ORDER.indexOf(activeScenario);
      const nextIdx = SCENARIO_ORDER.indexOf(id);
      setTabDirection(nextIdx >= prevIdx ? 1 : -1);
      setHasSwitchedTab(true);
    }
    hasCompletedRef.current = true;
    maxProgressRef.current = 1.0;
    setActiveScenario(id);
    setDisplayedPrompt(SCENARIOS[id].prompt);
    setIsTyping(false);
    setExecutionStage(3);
  };


  const getSwitchedCardMotion = (cardIdx: 0 | 1 | 2) => {
    if (prefersReducedMotion) {
      return {
        initial: false as const,
        animate: { opacity: 1, y: 0, scale: 1 },
        transition: { duration: 0 },
      };
    }
    return {
      initial: { opacity: 0, y: 12, scale: 0.985 },
      animate: { opacity: 1, y: 0, scale: 1 },
      transition: {
        duration: 0.28,
        delay: cardIdx * 0.045,
        ease: [0.16, 1, 0.3, 1] as const,
      },
    };
  };

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const applyReducedMotion = (reduced: boolean) => {
      if (reduced) {
        hasCompletedRef.current = true;
        maxProgressRef.current = 1.0;
        setDisplayedPrompt(SCENARIOS.reschedule.prompt);
        setIsTyping(false);
        setExecutionStage(3);
      }
    };

    applyReducedMotion(mq.matches);
    const onChange = (e: MediaQueryListEvent) => applyReducedMotion(e.matches);
    mq.addEventListener('change', onChange);

    // If already scrolled past workbench center on initial page load, display immediately
    if (workbenchRef.current && !hasCompletedRef.current) {
      const rect = workbenchRef.current.getBoundingClientRect();
      if (rect.top + rect.height / 2 <= window.innerHeight * 0.65) {
        hasCompletedRef.current = true;
        maxProgressRef.current = 1.0;
        setDisplayedPrompt(SCENARIOS.reschedule.prompt);
        setIsTyping(false);
        setExecutionStage(3);
      }
    }

    return () => {
      mq.removeEventListener('change', onChange);
    };
  }, []);

  useMotionValueEvent(scrollYProgress, 'change', (latest) => {
    if (hasCompletedRef.current) {
      // If user scrolls all the way back to the top of page, allow replaying
      if (typeof window !== 'undefined' && window.scrollY < 180) {
        hasCompletedRef.current = false;
        maxProgressRef.current = 0;
      } else {
        return;
      }
    }

    // Progressive ratchet: as long as you scroll more, it advances forward
    const currentMax = Math.max(maxProgressRef.current, latest);
    maxProgressRef.current = currentMax;

    const targetPrompt = SCENARIOS.reschedule.prompt;
    const writingRange = 0.45;
    let nextChars = 0;
    let nextTyping = false;
    let nextStage = 0;

    if (currentMax <= 0.02) {
      nextChars = 0;
      nextTyping = true;
      nextStage = 0;
    } else if (currentMax < writingRange) {
      const p = (currentMax - 0.02) / (writingRange - 0.02);
      nextChars = Math.min(targetPrompt.length, Math.max(1, Math.floor(p * targetPrompt.length)));
      nextTyping = true;
      nextStage = 0;
    } else {
      nextChars = targetPrompt.length;
      nextTyping = false;

      // Sequential box appearance as you scroll more:
      // Box 1 (Calendar) appears between 0.45 and 0.65
      // Box 2 (Tasks) appears between 0.65 and 0.85
      // Box 3 (Smart Summary) appears between 0.85 and 1.00
      if (currentMax < 0.65) {
        nextStage = 1;
      } else if (currentMax < 0.85) {
        nextStage = 2;
      } else {
        nextStage = 3;
      }

      if (currentMax >= 0.95) {
        hasCompletedRef.current = true;
      }
    }

    const prev = lastStateRef.current;
    if (
      prev.chars === nextChars &&
      prev.stage === nextStage &&
      prev.typing === nextTyping
    ) {
      return;
    }

    lastStateRef.current = { chars: nextChars, stage: nextStage, typing: nextTyping };

    if (prev.chars !== nextChars) {
      setDisplayedPrompt(nextChars === 0 ? '' : targetPrompt.slice(0, nextChars));
    }
    if (prev.typing !== nextTyping) {
      setIsTyping(nextTyping);
    }
    if (prev.stage !== nextStage) {
      setExecutionStage(nextStage);
    }
  });

  const currentScenario = SCENARIOS[activeScenario];
  const promptText =
    activeScenario === 'reschedule' && !hasCompletedRef.current
      ? displayedPrompt
      : displayedPrompt && displayedPrompt.trim().length > 0
      ? displayedPrompt
      : currentScenario.prompt;

  return (
    <MotionConfig reducedMotion="user">
      <LazyMotion features={domMax} strict>
        <section
          id="ai-copilot"
      className="relative w-full py-24 sm:py-28 px-6 sm:px-10 bg-[#000000] border-t border-white/[0.04] overflow-hidden scroll-mt-20"
    >
      <div className="max-w-7xl mx-auto w-full relative z-10">
        {/* Section Header */}
        <m.div
          initial={{ opacity: 0, y: 20 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true, margin: '-40px' }}
          transition={{ duration: 0.45, ease: [0.16, 1, 0.3, 1] }}
          className="max-w-2xl text-left mb-6"
        >
          <h2 className="text-3xl sm:text-4xl md:text-5xl font-extrabold text-white tracking-tight leading-[1.08] mb-3 text-balance font-jakarta">
            An assistant that doesn&apos;t just chat.{' '}
            <span className="font-serif italic font-normal text-[#facc15]">It executes.</span>
          </h2>
          <p className="text-sm sm:text-base text-zinc-300 max-w-xl leading-relaxed font-sans">
            Ask questions, create tasks, or schedule study sessions. Just send a message, and it operates your entire study workflow for you.
          </p>
        </m.div>

        {/* Master Workbench Container */}
        <div ref={workbenchRef}>
          <m.div
            initial={{ opacity: 0, y: 24 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true, margin: '-40px' }}
            transition={{ duration: 0.45, delay: 0.05, ease: [0.16, 1, 0.3, 1] }}
            className="rounded-3xl bg-[#060609] border border-white/[0.08] p-5 sm:p-7 shadow-[0_25px_50px_-12px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)] space-y-5 overflow-hidden"
          >
            {/* Scenario Tabstrip */}
            <div className="space-y-5">
              <div className="flex items-center justify-between border-b border-white/[0.06] pb-px">
                <div
                  role="tablist"
                  aria-label="AI Copilot execution scenarios"
                  className="flex items-center gap-6 sm:gap-8 overflow-x-auto no-scrollbar"
                >
                  {SCENARIO_ORDER.map((id, idx) => {
                    const isActive = activeScenario === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        role="tab"
                        aria-selected={isActive}
                        onClick={() => handleSelectScenario(id)}
                        onKeyDown={(e) => {
                          if (e.key === 'ArrowRight') {
                            e.preventDefault();
                            handleSelectScenario(SCENARIO_ORDER[(idx + 1) % SCENARIO_ORDER.length]);
                          } else if (e.key === 'ArrowLeft') {
                            e.preventDefault();
                            handleSelectScenario(
                              SCENARIO_ORDER[(idx + SCENARIO_ORDER.length - 1) % SCENARIO_ORDER.length]
                            );
                          }
                        }}
                        className={`pb-3 text-sm sm:text-base transition-colors duration-200 cursor-pointer relative font-jakarta whitespace-nowrap ${
                          isActive ? 'text-white font-bold' : 'text-zinc-400 hover:text-zinc-200 font-medium'
                        }`}
                      >
                        <span className="block relative">
                          <span
                            className="invisible font-bold block h-0 overflow-hidden select-none"
                            aria-hidden="true"
                          >
                            {SCENARIOS[id].label}
                          </span>
                          <span>{SCENARIOS[id].label}</span>
                        </span>

                        {isActive && (
                          <m.span
                            layoutId="copilot-scenario-underline"
                            data-copilot-underline="true"
                            transition={
                              prefersReducedMotion
                                ? { duration: 0 }
                                : { type: 'spring', stiffness: 460, damping: 36, mass: 0.8 }
                            }
                            className="absolute bottom-0 left-0 right-0 h-[2px] bg-white rounded-full shadow-[0_2px_12px_rgba(255,255,255,0.7)]"
                          />
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Execution Workspace */}
              <div className="space-y-5">
                {/* Student Prompt Card (Preserved original styling + smooth crossfade on tab switch) */}
                <div className="rounded-2xl bg-black border border-white/[0.06] p-4 sm:p-5 space-y-2.5 shadow-[inset_0_1px_0_0_rgba(255,255,255,0.06)] min-h-[96px] flex flex-col justify-between transition-colors overflow-hidden">
                  <div className="flex items-center justify-between text-xs font-jakarta">
                    <div className="flex items-center gap-2">
                      <div className="w-1.5 h-1.5 rounded-full bg-zinc-400" />
                      <span className="uppercase tracking-wider font-semibold text-zinc-400">
                        Student Message
                      </span>
                    </div>
                  </div>

                  <AnimatePresence mode="wait" initial={false}>
                    <m.div
                      key={activeScenario}
                      initial={
                        hasSwitchedTab && !prefersReducedMotion
                          ? { opacity: 0, y: 5, x: tabDirection * 8 }
                          : false
                      }
                      animate={{ opacity: 1, y: 0, x: 0 }}
                      exit={
                        prefersReducedMotion
                          ? { opacity: 0, transition: { duration: 0 } }
                          : {
                              opacity: 0,
                              y: -4,
                              x: tabDirection * -6,
                              transition: { duration: 0.11, ease: [0.4, 0, 1, 1] },
                            }
                      }
                      transition={{
                        duration: prefersReducedMotion ? 0 : 0.2,
                        ease: [0.16, 1, 0.3, 1],
                      }}
                      className="text-sm sm:text-base md:text-lg text-white font-medium font-sans leading-relaxed"
                    >
                      “{promptText}
                      {isTyping && (
                        <span className="inline-block w-[2px] h-[1em] bg-white ml-0.5 align-middle animate-pulse" />
                      )}”
                    </m.div>
                  </AnimatePresence>
                </div>

                <AnimatePresence mode="wait" initial={false}>
                  <m.div
                    key={activeScenario}
                    initial={
                      hasSwitchedTab && !prefersReducedMotion
                        ? { opacity: 0, x: tabDirection * 12 }
                        : false
                    }
                    animate={{ opacity: 1, x: 0 }}
                    exit={
                      prefersReducedMotion
                        ? { opacity: 0, transition: { duration: 0 } }
                        : {
                            opacity: 0,
                            x: tabDirection * -10,
                            transition: { duration: 0.12, ease: [0.4, 0, 1, 1] },
                          }
                    }
                    transition={{
                      duration: prefersReducedMotion ? 0 : 0.22,
                      ease: [0.16, 1, 0.3, 1],
                    }}
                    className="space-y-5"
                  >
                    {/* ========================================================= */}
                    {/* DIRECT EXECUTION BOXES                                    */}
                    {/* ========================================================= */}
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-4 sm:gap-5">
                  {/* ======================================================= */}
                  {/* TAB 1: WEEKEND RESCHEDULE (100% PRESERVED EXACTLY AS FOUND) */}
                  {/* ======================================================= */}
                  {activeScenario === 'reschedule' && (
                    <>
                      {/* 1. Calendar */}
                      <m.div
                        {...(hasSwitchedTab
                          ? getSwitchedCardMotion(0)
                          : {
                              initial: hasCompletedRef.current ? false : { opacity: 0, y: 20, scale: 0.98 },
                              animate:
                                executionStage >= 1
                                  ? { opacity: 1, y: 0, scale: 1 }
                                  : { opacity: 0, y: 20, scale: 0.98 },
                              transition: { duration: 0.35, ease: [0.16, 1, 0.3, 1] },
                            })}
                        className="rounded-2xl bg-black border border-white/[0.06] hover:border-white/[0.12] p-5 sm:p-6 space-y-4 shadow-[inset_0_1px_0_0_rgba(255,255,255,0.06),0_8px_24px_-6px_rgba(0,0,0,0.85)] flex flex-col transition-[background-color,border-color,box-shadow] duration-200"
                        style={{ pointerEvents: executionStage < 1 ? 'none' : 'auto' }}
                      >
                        <div className="flex items-center justify-between">
                          <div className="flex items-center gap-2 text-xs font-jakarta font-bold tracking-wider uppercase text-zinc-300">
                            <Calendar className="w-4 h-4 text-zinc-200" />
                            <span>Calendar</span>
                          </div>
                        </div>

                        <div className="space-y-4">
                          <div className="space-y-1.5 py-1">
                            <div className="text-xl sm:text-2xl font-extrabold text-white font-jakarta tracking-tight">
                              {currentScenario.calendar.title}
                            </div>
                            {currentScenario.calendar.detail && (
                              <div className="text-xs sm:text-sm text-zinc-300 font-medium">
                                {currentScenario.calendar.detail}
                              </div>
                            )}
                          </div>

                          <div className="space-y-0 pt-2 sm:pt-3">
                            {[
                              {
                                time: '10:00',
                                title: 'Problem Set 4: Derivative Rules',
                                duration: '45m',
                                active: true,
                              },
                              {
                                time: '10:45',
                                title: 'Practice Exam Question 2',
                                duration: '40m',
                                active: false,
                              },
                              {
                                time: '11:25',
                                title: 'Review Chain Rule & Formulas',
                                duration: '35m',
                                active: false,
                              },
                            ].map((step, idx, arr) => (
                              <div key={idx} className="flex items-stretch gap-3 sm:gap-3.5 group">
                                <div className="flex flex-col items-center w-14 shrink-0">
                                  <span
                                    className={`text-sm sm:text-base font-space font-bold tabular-nums tracking-tight transition-colors ${
                                      step.active ? 'text-white' : 'text-zinc-400 group-hover:text-zinc-200'
                                    }`}
                                  >
                                    {step.time}
                                  </span>
                                  {idx < arr.length - 1 && (
                                    <span className="w-[1px] flex-1 bg-white/[0.14] my-2.5" />
                                  )}
                                </div>
                                <div
                                  className={`flex-1 min-w-0 flex items-center justify-between gap-2.5 ${
                                    idx < arr.length - 1 ? 'pb-5 sm:pb-6' : 'pb-1'
                                  }`}
                                >
                                  <span className="text-sm sm:text-[15px] font-semibold text-zinc-100 font-jakarta truncate group-hover:text-white transition-colors">
                                    {step.title}
                                  </span>
                                  <span className="text-xs sm:text-sm font-space font-semibold text-zinc-400 tabular-nums shrink-0">
                                    {step.duration}
                                  </span>
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      </m.div>

                      {/* 2. Tasks */}
                      <m.div
                        {...(hasSwitchedTab
                          ? getSwitchedCardMotion(1)
                          : {
                              initial: hasCompletedRef.current ? false : { opacity: 0, y: 20, scale: 0.98 },
                              animate:
                                executionStage >= 2
                                  ? { opacity: 1, y: 0, scale: 1 }
                                  : { opacity: 0, y: 20, scale: 0.98 },
                              transition: { duration: 0.35, ease: [0.16, 1, 0.3, 1] },
                            })}
                        className="rounded-2xl bg-black border border-white/[0.06] hover:border-white/[0.12] p-5 sm:p-6 space-y-4 shadow-[inset_0_1px_0_0_rgba(255,255,255,0.06),0_8px_24px_-6px_rgba(0,0,0,0.85)] flex flex-col transition-[background-color,border-color,box-shadow] duration-200"
                        style={{ pointerEvents: executionStage < 2 ? 'none' : 'auto' }}
                      >
                        <div className="flex items-center justify-between">
                          <div className="flex items-center gap-2 text-xs font-jakarta font-bold tracking-wider uppercase text-zinc-300">
                            <CheckSquare className="w-4 h-4 text-zinc-200" />
                            <span>Tasks</span>
                          </div>
                        </div>

                        <div className="divide-y divide-white/[0.06]">
                          {currentScenario.tasks.items.map((task) => (
                            <button
                              key={task.id}
                              type="button"
                              role="checkbox"
                              aria-checked={!!checkedTasks[task.id]}
                              onClick={() => toggleTask(task.id)}
                              className="w-full text-left flex items-center py-2.5 sm:py-3 px-2 -mx-2 rounded-xl hover:bg-white/[0.04] transition-colors cursor-pointer group min-h-[42px]"
                            >
                              <div className="flex items-center gap-2.5 min-w-0 flex-1">
                                <span
                                  aria-hidden="true"
                                  className={`w-4 h-4 rounded-md border flex items-center justify-center transition-colors shrink-0 ${
                                    checkedTasks[task.id]
                                      ? 'bg-white border-white text-black'
                                      : 'border-white/30 group-hover:border-white/60'
                                  }`}
                                >
                                  {checkedTasks[task.id] && <Check className="w-3 h-3 stroke-[3]" />}
                                </span>
                                <span
                                  className={`text-xs sm:text-sm font-medium font-sans truncate transition-colors ${
                                    checkedTasks[task.id]
                                      ? 'line-through text-zinc-400'
                                      : 'text-zinc-100 group-hover:text-white'
                                  }`}
                                >
                                  {task.title}
                                </span>
                              </div>
                            </button>
                          ))}
                        </div>
                      </m.div>

                      {/* 3. Smart Summary */}
                      <m.div
                        {...(hasSwitchedTab
                          ? getSwitchedCardMotion(2)
                          : {
                              initial: hasCompletedRef.current ? false : { opacity: 0, y: 20, scale: 0.98 },
                              animate:
                                executionStage >= 3
                                  ? { opacity: 1, y: 0, scale: 1 }
                                  : { opacity: 0, y: 20, scale: 0.98 },
                              transition: { duration: 0.35, ease: [0.16, 1, 0.3, 1] },
                            })}
                        className="rounded-2xl bg-black border border-white/[0.06] hover:border-white/[0.12] p-5 sm:p-6 space-y-4 shadow-[inset_0_1px_0_0_rgba(255,255,255,0.06),0_8px_24px_-6px_rgba(0,0,0,0.85)] flex flex-col transition-[background-color,border-color,box-shadow] duration-200"
                        style={{ pointerEvents: executionStage < 3 ? 'none' : 'auto' }}
                      >
                        <div className="flex items-center justify-between">
                          <div className="flex items-center gap-2 text-xs font-jakarta font-bold tracking-wider uppercase text-zinc-300">
                            <BookOpen className="w-4 h-4 text-zinc-200" />
                            <span>Smart Summary</span>
                          </div>
                        </div>

                        <div className="space-y-3">
                          <div className="text-base sm:text-lg font-bold text-white font-jakarta">
                            {currentScenario.summary.title}
                          </div>

                          {currentScenario.summary.equation && (
                            <div className="py-2.5 px-3 rounded-xl bg-white/[0.03] border border-white/[0.07] flex items-center justify-center text-white overflow-x-auto no-scrollbar shadow-[inset_0_1px_0_0_rgba(255,255,255,0.03)]">
                              <LatexMath
                                math={currentScenario.summary.equation}
                                displayMode={true}
                                className="text-[15px] sm:text-base text-white tracking-wide"
                              />
                            </div>
                          )}

                          <p className="text-xs sm:text-sm font-sans text-zinc-300 leading-relaxed text-pretty">
                            {currentScenario.summary.snippet}
                          </p>
                        </div>
                      </m.div>
                    </>
                  )}

                  {/* ======================================================= */}
                  {/* TAB 2: EXAM SPRINT SETUP (CLEAN VARIANT 3)             */}
                  {/* ======================================================= */}
                  {activeScenario === 'sprint' && (
                    <>
                      {/* Card 1: Problem Queue */}
                      <m.div
                        {...getSwitchedCardMotion(0)}
                        className="rounded-2xl bg-black border border-white/[0.06] hover:border-white/[0.12] p-5 sm:p-6 space-y-4 shadow-[inset_0_1px_0_0_rgba(255,255,255,0.06),0_8px_24px_-6px_rgba(0,0,0,0.85)] flex flex-col transition-[background-color,border-color,box-shadow] duration-200"
                      >
                        <div className="flex items-center justify-between">
                          <div className="flex items-center gap-2 text-xs font-jakarta font-bold tracking-wider uppercase text-zinc-300">
                            <CheckSquare className="w-4 h-4 text-zinc-200" />
                            <span>Priority Queue</span>
                          </div>
                        </div>

                        <div className="space-y-1.5 py-1">
                          <div className="text-xl sm:text-2xl font-extrabold text-white font-jakarta tracking-tight">
                            High-Yield Problem Queue
                          </div>
                          <div className="text-xs sm:text-sm text-zinc-300 font-medium font-sans">
                            Ranked by likelihood on final exam
                          </div>
                        </div>

                        <div className="divide-y divide-white/[0.06] pt-1">
                          {[
                            { id: 'sprint-q1', title: 'Parametric 3×3 Diagonalization', time: '35m' },
                            { id: 'sprint-q2', title: 'Gram-Schmidt Orthogonal Proof', time: '25m' },
                            { id: 'sprint-q3', title: 'Nilpotent Operator Index', time: '30m' },
                          ].map((prob) => (
                            <button
                              key={prob.id}
                              type="button"
                              onClick={() => toggleTask(prob.id)}
                              className="w-full text-left py-2.5 sm:py-3 flex items-center justify-between gap-3 group cursor-pointer"
                            >
                              <div className="flex items-center gap-2.5 min-w-0">
                                <span
                                  className={`w-4 h-4 rounded-md border flex items-center justify-center shrink-0 transition-colors ${
                                    checkedTasks[prob.id]
                                      ? 'bg-white border-white text-black'
                                      : 'border-white/30 group-hover:border-white/60'
                                  }`}
                                >
                                  {checkedTasks[prob.id] && <Check className="w-3 h-3 stroke-[3]" />}
                                </span>
                                <span
                                  className={`text-xs sm:text-sm font-medium font-sans truncate transition-colors ${
                                    checkedTasks[prob.id] ? 'line-through text-zinc-500' : 'text-zinc-100 group-hover:text-white'
                                  }`}
                                >
                                  {prob.title}
                                </span>
                              </div>
                              <span className="text-xs font-mono text-zinc-400 tabular-nums shrink-0">
                                {prob.time}
                              </span>
                            </button>
                          ))}
                        </div>
                      </m.div>

                      {/* Card 2: Countdown Runway */}
                      <m.div
                        {...getSwitchedCardMotion(1)}
                        className="rounded-2xl bg-black border border-white/[0.06] hover:border-white/[0.12] p-5 sm:p-6 space-y-4 shadow-[inset_0_1px_0_0_rgba(255,255,255,0.06),0_8px_24px_-6px_rgba(0,0,0,0.85)] flex flex-col transition-[background-color,border-color,box-shadow] duration-200"
                      >
                        <div className="flex items-center justify-between">
                          <div className="flex items-center gap-2 text-xs font-jakarta font-bold tracking-wider uppercase text-zinc-300">
                            <TrendingUp className="w-4 h-4 text-zinc-200" />
                            <span>Countdown Runway</span>
                          </div>
                        </div>

                        <div className="space-y-1.5 py-1">
                          <div className="text-xl sm:text-2xl font-extrabold text-white font-jakarta tracking-tight">
                            Revision Trajectory
                          </div>
                          <div className="text-xs sm:text-sm text-zinc-300 font-medium font-sans">
                            Velocity &amp; consistency monitoring
                          </div>
                        </div>

                        <div className="divide-y divide-white/[0.06] pt-1">
                          <div className="flex justify-between items-center py-2.5 sm:py-3">
                            <span className="text-xs sm:text-sm font-medium text-zinc-300 font-sans">Daily Target Pace</span>
                            <span className="text-sm sm:text-base font-bold text-white font-mono">2.5h / day</span>
                          </div>
                          <div className="flex justify-between items-center py-2.5 sm:py-3">
                            <span className="text-xs sm:text-sm font-medium text-zinc-300 font-sans">Target Readiness</span>
                            <span className="text-sm sm:text-base font-bold text-white font-mono">92%</span>
                          </div>
                          <div className="flex justify-between items-center py-2.5 sm:py-3">
                            <span className="text-xs sm:text-sm font-medium text-zinc-300 font-sans">Past Papers Solved</span>
                            <span className="text-sm sm:text-base font-bold text-white font-mono">4 / 5 Exams</span>
                          </div>
                        </div>
                      </m.div>

                      {/* Card 3: Quick Self-Quiz */}
                      <m.div
                        {...getSwitchedCardMotion(2)}
                        className="rounded-2xl bg-black border border-white/[0.06] hover:border-white/[0.12] p-5 sm:p-6 space-y-4 shadow-[inset_0_1px_0_0_rgba(255,255,255,0.06),0_8px_24px_-6px_rgba(0,0,0,0.85)] flex flex-col transition-[background-color,border-color,box-shadow] duration-200"
                      >
                        <div className="flex items-center justify-between">
                          <div className="flex items-center gap-2 text-xs font-jakarta font-bold tracking-wider uppercase text-zinc-300">
                            <RotateCcw className="w-4 h-4 text-zinc-200" />
                            <span>Quick Self-Quiz</span>
                          </div>
                        </div>

                        <div className="space-y-3 py-1">
                          <div className="text-base sm:text-lg font-bold text-white font-jakarta">
                            Direct Sum Condition
                          </div>

                          <div className="py-2.5 px-3 rounded-xl bg-white/[0.03] border border-white/[0.07] flex items-center justify-center text-white overflow-x-auto no-scrollbar shadow-[inset_0_1px_0_0_rgba(255,255,255,0.03)]">
                            <LatexMath
                              math="\ker(f) \cap \text{im}(f) = \{0\}"
                              displayMode={true}
                              className="text-[15px] sm:text-base text-white tracking-wide"
                            />
                          </div>

                          <p className="text-xs sm:text-sm font-sans text-zinc-300 leading-relaxed text-pretty">
                            Direct sum condition for E = ker(f) ⊕ im(f) when dim E is finite.
                          </p>
                        </div>
                      </m.div>
                    </>
                  )}

                  {/* ======================================================= */}
                  {/* TAB 3: COURSEWORK CATCH-UP (CLEAN VARIANT 3)           */}
                  {/* ======================================================= */}
                  {activeScenario === 'catchup' && (
                    <>
                      {/* Card 1: 3-Step Action Plan */}
                      <m.div
                        {...getSwitchedCardMotion(0)}
                        className="rounded-2xl bg-black border border-white/[0.06] hover:border-white/[0.12] p-5 sm:p-6 space-y-4 shadow-[inset_0_1px_0_0_rgba(255,255,255,0.06),0_8px_24px_-6px_rgba(0,0,0,0.85)] flex flex-col transition-[background-color,border-color,box-shadow] duration-200"
                      >
                        <div className="flex items-center justify-between">
                          <div className="flex items-center gap-2 text-xs font-jakarta font-bold tracking-wider uppercase text-zinc-300">
                            <CheckSquare className="w-4 h-4 text-zinc-200" />
                            <span>Action Plan</span>
                          </div>
                        </div>

                        <div className="space-y-1.5 py-1">
                          <div className="text-xl sm:text-2xl font-extrabold text-white font-jakarta tracking-tight">
                            3-Step Recovery Sequence
                          </div>
                          <div className="text-xs sm:text-sm text-zinc-300 font-medium font-sans">
                            Triage sequence for Friday deadline
                          </div>
                        </div>

                        <div className="divide-y divide-white/[0.06] pt-1">
                          {[
                            { id: 'catchup-act-1', step: 'Step 1', title: 'Skim 2-page Lec 07 Handout', time: '30m' },
                            { id: 'catchup-act-2', step: 'Step 2', title: 'Solve PS4: Q1 & Q2', time: '45m' },
                            { id: 'catchup-act-3', step: 'Step 3', title: 'Improper Integral Proof Q3', time: '40m' },
                          ].map((item) => (
                            <button
                              key={item.id}
                              type="button"
                              onClick={() => toggleTask(item.id)}
                              className="w-full text-left py-2.5 sm:py-3 flex items-center justify-between gap-3 group cursor-pointer"
                            >
                              <div className="flex items-center gap-2.5 min-w-0">
                                <span
                                  className={`w-4 h-4 rounded-md border flex items-center justify-center shrink-0 transition-colors ${
                                    checkedTasks[item.id]
                                      ? 'bg-white border-white text-black'
                                      : 'border-white/30 group-hover:border-white/60'
                                  }`}
                                >
                                  {checkedTasks[item.id] && <Check className="w-3 h-3 stroke-[3]" />}
                                </span>
                                <div>
                                  <div className="text-[11px] font-bold text-zinc-400 font-jakarta uppercase tracking-wider">{item.step}</div>
                                  <div
                                    className={`text-xs sm:text-sm font-medium font-sans truncate transition-colors ${
                                      checkedTasks[item.id] ? 'line-through text-zinc-500' : 'text-zinc-100 group-hover:text-white'
                                    }`}
                                  >
                                    {item.title}
                                  </div>
                                </div>
                              </div>
                              <span className="text-xs font-mono text-zinc-400 tabular-nums shrink-0">
                                {item.time}
                              </span>
                            </button>
                          ))}
                        </div>
                      </m.div>

                      {/* Card 2: Allocated Timeline Slots */}
                      <m.div
                        {...getSwitchedCardMotion(1)}
                        className="rounded-2xl bg-black border border-white/[0.06] hover:border-white/[0.12] p-5 sm:p-6 space-y-4 shadow-[inset_0_1px_0_0_rgba(255,255,255,0.06),0_8px_24px_-6px_rgba(0,0,0,0.85)] flex flex-col transition-[background-color,border-color,box-shadow] duration-200"
                      >
                        <div className="flex items-center justify-between">
                          <div className="flex items-center gap-2 text-xs font-jakarta font-bold tracking-wider uppercase text-zinc-300">
                            <Calendar className="w-4 h-4 text-zinc-200" />
                            <span>Carved Study Slots</span>
                          </div>
                        </div>

                        <div className="space-y-1.5 py-1">
                          <div className="text-xl sm:text-2xl font-extrabold text-white font-jakarta tracking-tight">
                            Allocated Timeline Slots
                          </div>
                          <div className="text-xs sm:text-sm text-zinc-300 font-medium font-sans">
                            Conflict-free schedule insertion
                          </div>
                        </div>

                        <div className="divide-y divide-white/[0.06] pt-1">
                          <div className="py-2.5 sm:py-3 flex justify-between items-center">
                            <div>
                              <div className="text-sm font-semibold text-white font-jakarta">Wed 16:30 – 18:00</div>
                              <div className="text-xs text-zinc-400 font-sans">Between Math TD &amp; Free Evening</div>
                            </div>
                            <span className="text-xs font-semibold px-2 py-0.5 rounded bg-white/[0.06] text-zinc-200">Booked</span>
                          </div>
                          <div className="py-2.5 sm:py-3 flex justify-between items-center">
                            <div>
                              <div className="text-sm font-semibold text-white font-jakarta">Thu 17:00 – 18:30</div>
                              <div className="text-xs text-zinc-400 font-sans">Before Friday Midnight Deadline</div>
                            </div>
                            <span className="text-xs font-semibold px-2 py-0.5 rounded bg-white/[0.06] text-zinc-200">Booked</span>
                          </div>
                        </div>
                      </m.div>

                      {/* Card 3: Essential Identities */}
                      <m.div
                        {...getSwitchedCardMotion(2)}
                        className="rounded-2xl bg-black border border-white/[0.06] hover:border-white/[0.12] p-5 sm:p-6 space-y-4 shadow-[inset_0_1px_0_0_rgba(255,255,255,0.06),0_8px_24px_-6px_rgba(0,0,0,0.85)] flex flex-col transition-[background-color,border-color,box-shadow] duration-200"
                      >
                        <div className="flex items-center justify-between">
                          <div className="flex items-center gap-2 text-xs font-jakarta font-bold tracking-wider uppercase text-zinc-300">
                            <BookOpen className="w-4 h-4 text-zinc-200" />
                            <span>Essential Identities</span>
                          </div>
                        </div>

                        <div className="space-y-3 py-1">
                          <div className="text-base sm:text-lg font-bold text-white font-jakarta">
                            Riemann Integral Test at Singularity
                          </div>

                          <div className="py-2.5 px-3 rounded-xl bg-white/[0.03] border border-white/[0.07] flex items-center justify-center text-white overflow-x-auto no-scrollbar shadow-[inset_0_1px_0_0_rgba(255,255,255,0.03)]">
                            <LatexMath
                              math="\int_{1}^{\infty} \frac{1}{x^\alpha} \, dx < \infty \iff \alpha > 1"
                              displayMode={true}
                              className="text-[15px] sm:text-base text-white tracking-wide"
                            />
                          </div>

                          <p className="text-xs sm:text-sm font-sans text-zinc-300 leading-relaxed text-pretty">
                            Required criterion for Question 3 on Friday&apos;s calculus submission.
                          </p>
                        </div>
                      </m.div>
                    </>
                  )}
                    </div>
                  </m.div>
                </AnimatePresence>
              </div>
            </div>
          </m.div>
        </div>
      </div>
        </section>
      </LazyMotion>
    </MotionConfig>
  );
});

AlulaCopilot.displayName = 'AlulaCopilot';
export default AlulaCopilot;
