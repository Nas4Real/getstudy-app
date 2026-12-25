'use client';

import { useState } from 'react';
import Link from 'next/link';
import {
  ArrowLeft,
  ArrowUp,
  ArrowUpRight,
  Bell,
  ChevronLeft,
  ChevronRight,
  FileText,
  GraduationCap,
  History,
  Paperclip,
  Plus,
  Search,
  SlidersHorizontal,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { FOCUS_RING } from '../common/uiTokens';

type SectionId = 'history' | 'starter' | 'header' | 'composer';
type VariantKey = 'a' | 'b' | 'c' | 'd' | 'e';

interface VariantMeta {
  readonly key: VariantKey;
  readonly label: string;
  readonly hint: string;
}

interface SectionSpec {
  readonly id: SectionId;
  readonly label: string;
  readonly variants: readonly VariantMeta[];
}

const GOLD = '#FACC15';
const MATH_COLOR = '#38BDF8';

const SECTIONS: readonly SectionSpec[] = [
  {
    id: 'history',
    label: 'History',
    variants: [
      { key: 'a', label: 'Floating Sheet', hint: 'Right-side floating obsidian drawer with day groups and subtle gold active accent.' },
      { key: 'b', label: 'Docked Left Rail', hint: 'Toggleable left sidebar right beside the chat — no modal overlay blocking your screen.' },
      { key: 'c', label: 'Command Palette', hint: 'Centered search-first obsidian modal (⌘K feel) for instant thread switching.' },
      { key: 'd', label: 'Minimal Index', hint: 'Clean full-height hairline-divided list with right-aligned timestamps and gold active title.' },
      { key: 'e', label: 'Preview Cards', hint: 'Right obsidian panel showing 1-line last message previews and colored source tags.' },
    ],
  },
  {
    id: 'starter',
    label: 'Starter & Hero',
    variants: [
      { key: 'a', label: 'Gold Serif', hint: 'Editorial serif italic "courses" in restrained brand gold + structured obsidian source tiles.' },
      { key: 'b', label: 'Hairline Accent', hint: 'Short crisp gold hairline rule above pure white typography + ultra-clean minimal source row.' },
      { key: 'c', label: 'Warm Obsidian', hint: 'Subtle warm gold ambient top light + elevated composer + gold-accented hover tiles.' },
      { key: 'd', label: 'Compact Studio', hint: 'Tighter left-aligned hero paired directly with composer and slim 3-column source strip.' },
    ],
  },
  {
    id: 'header',
    label: 'Top Header',
    variants: [
      { key: 'a', label: 'Segmented Dock', hint: 'Memory & History grouped in one obsidian capsule, crisp white New Chat with gold plus.' },
      { key: 'b', label: 'Slim Single-Line', hint: 'Ultra-clean 56px bar without subtitle clutter so maximum height stays for chat.' },
      { key: 'c', label: 'Minimal Ghost', hint: 'Borderless quiet text controls for Memory & History + refined white New Chat pill.' },
      { key: 'd', label: 'Obsidian Bar', hint: 'Compact title + muted subtitle + balanced 40px pills with subtle gold History count.' },
    ],
  },
  {
    id: 'composer',
    label: 'Composer',
    variants: [
      { key: 'a', label: 'Two-Tier Dock', hint: 'Obsidian textarea top + pure-black bottom toolbar (matches Framed Obsidian answers) + gold focus edge.' },
      { key: 'b', label: 'Gold Send', hint: 'Elevated obsidian composer with restrained brand gold Send button when ready to submit.' },
      { key: 'c', label: 'Compact Command', hint: 'Sleek lower-profile composer with ghost controls and subtle gold focus rim.' },
      { key: 'd', label: 'Floating Capsule', hint: 'Soft rounded-3xl hardware bar with whisper-quiet controls and gold active style tag.' },
    ],
  },
];

interface DemoThread {
  readonly id: string;
  readonly group: 'Today' | 'Yesterday' | 'Earlier';
  readonly title: string;
  readonly preview: string;
  readonly source?: string;
  readonly timestamp: string;
  readonly messageCount: number;
}

const DEMO_THREADS: readonly DemoThread[] = [
  {
    id: 't1',
    group: 'Today',
    title: 'Fourier transform time-scaling & units',
    preview: 'Compressing a signal in time by |a| > 1 stretches its spectrum and scales amplitude by 1/|a|.',
    source: 'Ch3_Fourier_Transform.pdf',
    timestamp: '14:20',
    messageCount: 6,
  },
  {
    id: 't2',
    group: 'Today',
    title: 'Schedule exam & revision blocks for Dec 24',
    preview: 'Added Fourier Series & Transform Exam (08:00–10:00, Room B12) and evening revision.',
    timestamp: '11:05',
    messageCount: 4,
  },
  {
    id: 't3',
    group: 'Yesterday',
    title: 'Maxwell equations boundary conditions TD',
    preview: 'Tangential E is continuous across the interface; normal D jumps by surface charge σ.',
    source: 'Electromagnetism_TD2.pdf',
    timestamp: 'Yesterday',
    messageCount: 8,
  },
  {
    id: 't4',
    group: 'Earlier',
    title: 'Laplace transform convergence region notes',
    preview: 'For causal exponentials e^(at)u(t), ROC is Re(s) > Re(a).',
    source: 'Ch4_Laplace.pdf',
    timestamp: 'Dec 19',
    messageCount: 5,
  },
];

const SOURCE_TILES = [
  { title: 'Search Documents', description: 'Query your indexed PDFs and lecture notes', Icon: FileText },
  { title: 'Browse Chapters', description: 'Scope answers directly to a course chapter', Icon: GraduationCap },
  { title: 'Upload PDF', description: 'Index a new course file into your library', Icon: Upload },
] as const;

const PROMPTS = [
  "What's on my schedule this week?",
  'Summarize key formulas from my latest chapter',
  'Schedule a 90-minute revision session tonight',
] as const;

export function AiPageVariantShowcase() {
  const [sectionId, setSectionId] = useState<SectionId>('history');
  const [selectedBySection, setSelectedBySection] = useState<Record<SectionId, VariantKey>>({
    history: 'a',
    starter: 'a',
    header: 'a',
    composer: 'a',
  });
  const [activeThreadId, setActiveThreadId] = useState('t1');
  const [historyQuery, setHistoryQuery] = useState('');
  const [composerText, setComposerText] = useState('Explain Parseval identity with an engineering example');

  const sectionIndex = SECTIONS.findIndex((s) => s.id === sectionId);
  const activeSection = SECTIONS[sectionIndex] ?? SECTIONS[0]!;
  const variant = selectedBySection[sectionId];
  const activeVariantMeta =
    activeSection.variants.find((v) => v.key === variant) ?? activeSection.variants[0]!;

  const filteredThreads = DEMO_THREADS.filter((t) => {
    const q = historyQuery.trim().toLowerCase();
    if (!q) return true;
    return (
      t.title.toLowerCase().includes(q) ||
      t.preview.toLowerCase().includes(q) ||
      (t.source?.toLowerCase().includes(q) ?? false)
    );
  });

  function goRelative(delta: number) {
    const nextIdx = (sectionIndex + delta + SECTIONS.length) % SECTIONS.length;
    setSectionId(SECTIONS[nextIdx]!.id);
  }

  // ── 01. HISTORY VARIANTS (5) ────────────────────────────────────────────
  const renderHistory = () => {
    const groups = (['Today', 'Yesterday', 'Earlier'] as const).filter((g) =>
      filteredThreads.some((t) => t.group === g),
    );

    const searchBox = (compact = false) => (
      <div
        className={`flex items-center bg-black border border-white/[0.13] focus-within:border-[#FACC15]/45 rounded-xl px-3.5 transition-colors ${
          compact ? 'h-10' : 'h-11'
        }`}
      >
        <Search className="w-4 h-4 text-zinc-400 mr-2.5 shrink-0" aria-hidden="true" />
        <input
          type="text"
          value={historyQuery}
          onChange={(e) => setHistoryQuery(e.target.value)}
          placeholder="Search conversations…"
          aria-label="Search conversations"
          className="w-full bg-transparent text-[14.5px] text-white placeholder:text-zinc-500 focus:outline-none caret-white"
        />
        {historyQuery && (
          <button
            type="button"
            onClick={() => setHistoryQuery('')}
            aria-label="Clear search"
            className="text-zinc-400 hover:text-white ml-1 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        )}
      </div>
    );

    // a: Floating Sheet (Right Obsidian Drawer)
    if (variant === 'a') {
      return (
        <div className="rounded-2xl border border-white/[0.10] bg-[#020204] p-4 sm:p-6 min-h-[540px] flex justify-end relative overflow-hidden">
          <div className="hidden md:flex flex-1 flex-col justify-center pr-8 opacity-35 pointer-events-none select-none">
            <div className="max-w-[360px] space-y-3">
              <div className="h-4 w-48 rounded bg-white/15" />
              <div className="h-24 w-full rounded-2xl bg-white/[0.06] border border-white/10" />
              <div className="h-32 w-full rounded-2xl bg-white/[0.04] border border-white/10" />
            </div>
          </div>

          <aside className="w-full max-w-[400px] rounded-2xl border border-white/[0.14] bg-[#060609] shadow-[0_24px_80px_rgba(0,0,0,0.9),inset_0_1px_0_0_rgba(255,255,255,0.06)] flex flex-col overflow-hidden">
            <div className="px-5 py-4 bg-black border-b border-white/[0.08] flex items-center justify-between gap-3">
              <div className="flex items-baseline gap-2.5">
                <h3 className="text-[19px] font-extrabold text-white tracking-[-0.02em]">History</h3>
                <span className="text-[13.5px] font-space font-bold tabular-nums" style={{ color: GOLD }}>
                  {DEMO_THREADS.length}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  className={`h-9 px-3.5 rounded-full bg-white hover:bg-zinc-200 text-black text-[13.5px] font-bold inline-flex items-center gap-1 cursor-pointer ${FOCUS_RING}`}
                >
                  <Plus className="w-3.5 h-3.5 stroke-[2.5]" />
                  <span>New</span>
                </button>
                <button
                  type="button"
                  aria-label="Close"
                  className={`w-9 h-9 rounded-full border border-white/[0.14] bg-[#060609] text-zinc-300 hover:text-white flex items-center justify-center cursor-pointer ${FOCUS_RING}`}
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="p-4 border-b border-white/[0.07]">{searchBox()}</div>

            <div className="flex-1 overflow-y-auto p-3 space-y-5">
              {groups.map((grp) => (
                <div key={grp} className="space-y-1">
                  <div className="px-3 pb-1 text-[12px] font-space font-bold uppercase tracking-[0.09em] text-zinc-500">
                    {grp}
                  </div>
                  {filteredThreads
                    .filter((t) => t.group === grp)
                    .map((t) => {
                      const active = t.id === activeThreadId;
                      return (
                        <div
                          key={t.id}
                          onClick={() => setActiveThreadId(t.id)}
                          role="button"
                          tabIndex={0}
                          onKeyDown={(e) => e.key === 'Enter' && setActiveThreadId(t.id)}
                          className={`group px-3.5 py-3 rounded-xl transition-colors cursor-pointer flex items-start justify-between gap-2.5 ${
                            active
                              ? 'bg-white/[0.08] border border-[#FACC15]/30'
                              : 'border border-transparent hover:bg-white/[0.04]'
                          }`}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="text-[15px] font-bold text-white truncate">
                              {t.title}
                            </div>
                            <div className="flex items-center gap-2 mt-1 text-[13px]">
                              {t.source && (
                                <span className="font-semibold truncate" style={{ color: MATH_COLOR }}>
                                  {t.source}
                                </span>
                              )}
                              {t.source && <span className="text-zinc-600">·</span>}
                              <span className="font-space text-zinc-400 tabular-nums shrink-0">{t.timestamp}</span>
                            </div>
                          </div>
                          <button
                            type="button"
                            aria-label={`Delete ${t.title}`}
                            onClick={(e) => e.stopPropagation()}
                            className="opacity-0 group-hover:opacity-100 w-7 h-7 rounded-lg hover:bg-red-500/15 text-zinc-400 hover:text-red-400 flex items-center justify-center shrink-0 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      );
                    })}
                </div>
              ))}
            </div>
          </aside>
        </div>
      );
    }

    // b: Docked Left Rail (Persistent Toggleable Sidebar)
    if (variant === 'b') {
      return (
        <div className="rounded-2xl border border-white/[0.14] bg-black min-h-[540px] flex flex-col md:flex-row overflow-hidden">
          <aside className="w-full md:w-[300px] shrink-0 border-b md:border-b-0 md:border-r border-white/[0.09] bg-[#040407] flex flex-col">
            <div className="p-4 border-b border-white/[0.08] space-y-3">
              <button
                type="button"
                className={`w-full h-10 rounded-xl bg-white hover:bg-zinc-200 text-black text-[14px] font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer ${FOCUS_RING}`}
              >
                <Plus className="w-4 h-4 stroke-[2.5]" />
                <span>New Chat</span>
              </button>
              {searchBox(true)}
            </div>
            <div className="flex-1 overflow-y-auto p-3 space-y-4">
              {groups.map((grp) => (
                <div key={grp} className="space-y-0.5">
                  <div className="px-2.5 pb-1 text-[11.5px] font-space font-bold uppercase tracking-[0.09em] text-zinc-500">
                    {grp}
                  </div>
                  {filteredThreads
                    .filter((t) => t.group === grp)
                    .map((t) => {
                      const active = t.id === activeThreadId;
                      return (
                        <button
                          key={t.id}
                          type="button"
                          onClick={() => setActiveThreadId(t.id)}
                          className={`w-full text-left px-3 py-2.5 rounded-xl transition-colors cursor-pointer flex items-center justify-between gap-2 ${
                            active
                              ? 'bg-white/[0.09] text-white'
                              : 'text-zinc-300 hover:bg-white/[0.04] hover:text-white'
                          }`}
                        >
                          <div className="min-w-0">
                            <div
                              className="text-[14.5px] font-bold truncate"
                              style={active ? { color: GOLD } : undefined}
                            >
                              {t.title}
                            </div>
                            <div className="text-[12.5px] text-zinc-500 font-space mt-0.5">
                              {t.timestamp} · {t.messageCount} msgs
                            </div>
                          </div>
                        </button>
                      );
                    })}
                </div>
              ))}
            </div>
          </aside>

          <div className="flex-1 p-6 sm:p-8 flex flex-col justify-between bg-black">
            <div className="space-y-4">
              <span className="text-[12.5px] font-space font-bold uppercase tracking-[0.09em]" style={{ color: GOLD }}>
                Active Conversation
              </span>
              <h3 className="text-[22px] font-extrabold text-white tracking-[-0.02em]">
                {DEMO_THREADS.find((t) => t.id === activeThreadId)?.title}
              </h3>
              <p className="text-[16px] text-zinc-300 leading-relaxed max-w-[460px]">
                {DEMO_THREADS.find((t) => t.id === activeThreadId)?.preview}
              </p>
            </div>
            <div className="rounded-2xl border border-white/[0.12] bg-[#07070A] px-4 py-3 text-[14.5px] text-zinc-500">
              Continue this conversation…
            </div>
          </div>
        </div>
      );
    }

    // c: Command Palette (⌘K Centered Modal)
    if (variant === 'c') {
      return (
        <div className="rounded-2xl border border-white/[0.10] bg-[#020204] p-5 sm:p-10 min-h-[540px] flex items-center justify-center">
          <div className="w-full max-w-[640px] rounded-2xl border border-white/[0.16] bg-[#060609] shadow-[0_32px_90px_rgba(0,0,0,0.95),inset_0_1px_0_0_rgba(255,255,255,0.08)] overflow-hidden">
            <div className="px-5 py-4 bg-black border-b border-white/[0.09] flex items-center gap-3">
              <Search className="w-5 h-5 shrink-0" style={{ color: GOLD }} aria-hidden="true" />
              <input
                type="text"
                value={historyQuery}
                onChange={(e) => setHistoryQuery(e.target.value)}
                placeholder="Jump to a conversation or search course topics…"
                aria-label="Jump to conversation"
                className="flex-1 bg-transparent text-[16.5px] font-medium text-white placeholder:text-zinc-500 focus:outline-none caret-white"
              />
              <span className="text-[12px] font-space font-bold text-zinc-400 border border-white/[0.14] rounded-md px-2 py-0.5">
                ESC
              </span>
            </div>

            <div className="divide-y divide-white/[0.07] max-h-[360px] overflow-y-auto">
              {filteredThreads.map((t) => {
                const active = t.id === activeThreadId;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setActiveThreadId(t.id)}
                    className={`w-full text-left px-5 py-4 flex items-center justify-between gap-4 transition-colors cursor-pointer ${
                      active ? 'bg-white/[0.07]' : 'hover:bg-white/[0.04]'
                    }`}
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-2.5">
                        <span className="text-[16px] font-bold text-white truncate">{t.title}</span>
                        {active && (
                          <span className="text-[11.5px] font-space font-bold uppercase tracking-[0.07em] shrink-0" style={{ color: GOLD }}>
                            Open
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2 text-[13.5px]">
                        {t.source && <span className="font-semibold" style={{ color: MATH_COLOR }}>{t.source}</span>}
                        {t.source && <span className="text-zinc-600">·</span>}
                        <span className="text-zinc-400 truncate">{t.preview}</span>
                      </div>
                    </div>
                    <span className="text-[13.5px] font-space text-zinc-400 tabular-nums shrink-0">
                      {t.timestamp}
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="px-5 py-3 bg-black border-t border-white/[0.08] flex items-center justify-between text-[13px] text-zinc-400">
              <span>{filteredThreads.length} conversations</span>
              <button
                type="button"
                className="font-bold text-white hover:underline inline-flex items-center gap-1 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" style={{ color: GOLD }} />
                <span>Start New Chat</span>
              </button>
            </div>
          </div>
        </div>
      );
    }

    // d: Minimal Index (Hairline-Divided Editorial Drawer)
    if (variant === 'd') {
      return (
        <div className="rounded-2xl border border-white/[0.10] bg-[#020204] min-h-[540px] flex justify-end overflow-hidden">
          <aside className="w-full max-w-[430px] border-l border-white/[0.12] bg-black flex flex-col">
            <div className="px-6 py-5 border-b border-white/[0.09] flex items-center justify-between">
              <h3 className="text-[20px] font-extrabold text-white tracking-[-0.02em]">History</h3>
              <button
                type="button"
                className="text-[14px] font-bold inline-flex items-center gap-1.5 cursor-pointer"
                style={{ color: GOLD }}
              >
                <Plus className="w-4 h-4" />
                <span>New Chat</span>
              </button>
            </div>
            <div className="px-6 py-3.5 border-b border-white/[0.08]">{searchBox(true)}</div>
            <div className="flex-1 overflow-y-auto divide-y divide-white/[0.08]">
              {filteredThreads.map((t) => {
                const active = t.id === activeThreadId;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setActiveThreadId(t.id)}
                    className={`w-full text-left px-6 py-4 transition-colors cursor-pointer flex items-baseline justify-between gap-4 ${
                      active ? 'bg-white/[0.05]' : 'hover:bg-white/[0.03]'
                    }`}
                  >
                    <div className="min-w-0">
                      <div
                        className="text-[16px] font-bold truncate"
                        style={{ color: active ? GOLD : '#FFFFFF' }}
                      >
                        {t.title}
                      </div>
                      {t.source && (
                        <div className="text-[13.5px] font-semibold mt-1" style={{ color: MATH_COLOR }}>
                          {t.source}
                        </div>
                      )}
                    </div>
                    <span className="text-[13.5px] font-space text-zinc-400 tabular-nums shrink-0">
                      {t.timestamp}
                    </span>
                  </button>
                );
              })}
            </div>
          </aside>
        </div>
      );
    }

    // e: Rich Preview Cards (Right Panel with Message Snippets)
    return (
      <div className="rounded-2xl border border-white/[0.10] bg-[#020204] p-4 sm:p-6 min-h-[540px] flex justify-end">
        <aside className="w-full max-w-[430px] rounded-2xl border border-white/[0.14] bg-[#050507] flex flex-col overflow-hidden">
          <div className="px-5 py-4 bg-black border-b border-white/[0.08] flex items-center justify-between">
            <span className="text-[18px] font-extrabold text-white">Conversations</span>
            <button
              type="button"
              className="h-9 px-4 rounded-full bg-white text-black text-[13.5px] font-bold cursor-pointer"
            >
              + New
            </button>
          </div>
          <div className="p-4 border-b border-white/[0.08]">{searchBox(true)}</div>
          <div className="flex-1 overflow-y-auto p-4 space-y-3">
            {filteredThreads.map((t) => {
              const active = t.id === activeThreadId;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setActiveThreadId(t.id)}
                  className={`w-full text-left rounded-2xl p-4 border transition-colors cursor-pointer space-y-2 ${
                    active
                      ? 'bg-[#0B0B10] border-[#FACC15]/45'
                      : 'bg-black border-white/[0.10] hover:border-white/[0.22]'
                  }`}
                >
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-[15.5px] font-bold text-white truncate">{t.title}</span>
                    <span className="text-[12.5px] font-space text-zinc-400 tabular-nums shrink-0">
                      {t.timestamp}
                    </span>
                  </div>
                  <p className="text-[13.5px] text-zinc-400 line-clamp-2 leading-relaxed">{t.preview}</p>
                  <div className="flex items-center justify-between text-[12.5px] pt-1">
                    {t.source ? (
                      <span className="font-semibold truncate" style={{ color: MATH_COLOR }}>
                        {t.source}
                      </span>
                    ) : (
                      <span className="text-zinc-500">Workspace chat</span>
                    )}
                    <span
                      className="font-space font-bold tabular-nums shrink-0"
                      style={{ color: active ? GOLD : '#71717A' }}
                    >
                      {t.messageCount} turns
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        </aside>
      </div>
    );
  };

  // ── 02. STARTER & HERO VARIANTS (4, with restrained gold) ───────────────
  const renderStarter = () => {
    const miniComposer = (goldTopRim: boolean) => (
      <div
        className="w-full rounded-[24px] bg-[#08080B] border border-white/[0.14] p-4 sm:p-5 space-y-3"
        style={{
          boxShadow: goldTopRim
            ? '0 24px 70px -28px rgba(0,0,0,0.95), inset 0 1px 0 0 rgba(250,204,21,0.28)'
            : '0 24px 70px -28px rgba(0,0,0,0.95), inset 0 1px 0 0 rgba(255,255,255,0.08)',
        }}
      >
        <div className="text-[16.5px] text-zinc-500 px-1 py-2">
          Ask a course question, add an exam or task, or plan your revision…
        </div>
        <div className="flex items-center justify-between pt-3 border-t border-white/[0.08]">
          <span className="h-9 px-3.5 rounded-xl bg-white/[0.04] border border-white/[0.10] text-[13.5px] font-semibold text-zinc-200 inline-flex items-center gap-2">
            <Paperclip className="w-4 h-4 text-zinc-400" /> Attach
          </span>
          <div className="flex items-center gap-2">
            <span className="h-9 px-3.5 rounded-xl bg-white/[0.04] border border-white/[0.10] text-[13.5px] font-semibold text-zinc-200 inline-flex items-center">
              Style: Auto
            </span>
            <span className="w-9 h-9 rounded-full bg-white text-black inline-flex items-center justify-center">
              <ArrowUp className="w-4 h-4 stroke-[2.5]" />
            </span>
          </div>
        </div>
      </div>
    );

    if (variant === 'a') {
      return (
        <div className="rounded-2xl border border-white/[0.12] bg-black px-6 sm:px-10 py-12 bg-[radial-gradient(ellipse_65%_40%_at_50%_0%,rgba(250,204,21,0.055),transparent_72%)]">
          <div className="max-w-[740px] mx-auto flex flex-col items-center">
            <div className="text-center mb-8 space-y-2.5">
              <h2 className="text-[38px] sm:text-[46px] font-extrabold text-white tracking-[-0.035em] leading-[1.08]">
                Ask about your{' '}
                <span className="font-serif italic font-normal" style={{ color: GOLD }}>
                  courses
                </span>
              </h2>
              <p className="text-[15.5px] text-zinc-400 font-medium">
                Grounded in your uploaded PDFs, synced with your calendar and tasks.
              </p>
            </div>
            {miniComposer(true)}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 w-full mt-5">
              {SOURCE_TILES.map((t) => (
                <div
                  key={t.title}
                  className="group rounded-2xl border border-white/[0.10] hover:border-[#FACC15]/35 bg-[#060609] p-4 transition-colors cursor-pointer"
                >
                  <div className="flex items-center justify-between mb-2.5">
                    <t.Icon className="w-[18px] h-[18px] text-zinc-300 group-hover:text-[#FACC15] transition-colors" />
                    <ArrowUpRight className="w-4 h-4 text-zinc-600 group-hover:text-[#FACC15] transition-colors" />
                  </div>
                  <div className="text-[15px] font-bold text-white">{t.title}</div>
                  <div className="text-[13.5px] text-zinc-400 mt-1">{t.description}</div>
                </div>
              ))}
            </div>
          </div>
        </div>
      );
    }

    if (variant === 'b') {
      return (
        <div className="rounded-2xl border border-white/[0.12] bg-black px-6 sm:px-10 py-12">
          <div className="max-w-[740px] mx-auto flex flex-col items-center">
            <div className="w-10 h-[2px] mb-5" style={{ backgroundColor: GOLD }} aria-hidden="true" />
            <h2 className="text-[36px] sm:text-[42px] font-extrabold text-white tracking-[-0.03em] text-center mb-7">
              Ask about your courses
            </h2>
            {miniComposer(false)}
            <div className="w-full mt-5 border-t border-b border-white/[0.10] divide-y sm:divide-y-0 sm:divide-x divide-white/[0.08] grid grid-cols-1 sm:grid-cols-3">
              {SOURCE_TILES.map((t) => (
                <div key={t.title} className="py-3.5 sm:px-4 flex items-center justify-between gap-2 hover:bg-white/[0.03] cursor-pointer">
                  <span className="inline-flex items-center gap-2 text-[14.5px] font-semibold text-zinc-200">
                    <t.Icon className="w-4 h-4 text-zinc-400" />
                    {t.title}
                  </span>
                  <ArrowUpRight className="w-4 h-4 text-zinc-500" />
                </div>
              ))}
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2 mt-5">
              {PROMPTS.map((p) => (
                <span key={p} className="h-9 px-3.5 rounded-full border border-white/[0.09] text-[13.5px] text-zinc-400 inline-flex items-center">
                  {p}
                </span>
              ))}
            </div>
          </div>
        </div>
      );
    }

    if (variant === 'c') {
      return (
        <div className="rounded-2xl border border-white/[0.12] bg-black px-6 sm:px-10 py-12 bg-[radial-gradient(ellipse_70%_45%_at_50%_0%,rgba(250,204,21,0.07),transparent_72%)]">
          <div className="max-w-[740px] mx-auto flex flex-col items-center">
            <h2 className="text-[38px] sm:text-[46px] font-extrabold text-white tracking-[-0.035em] text-center mb-2">
              Study with{' '}
              <span className="font-serif italic font-normal" style={{ color: GOLD }}>
                precision
              </span>
            </h2>
            <p className="text-[15.5px] text-zinc-400 mb-8 text-center">
              Every answer cites your PDFs. Every schedule change asks before writing.
            </p>
            {miniComposer(true)}
            <div className="flex flex-wrap items-center justify-center gap-2.5 mt-6">
              {SOURCE_TILES.map((t) => (
                <span
                  key={t.title}
                  className="h-10 px-4 rounded-full border border-white/[0.12] hover:border-[#FACC15]/40 bg-[#07070A] text-[14px] font-semibold text-zinc-100 inline-flex items-center gap-2 cursor-pointer"
                >
                  <t.Icon className="w-4 h-4" style={{ color: GOLD }} />
                  {t.title}
                </span>
              ))}
            </div>
          </div>
        </div>
      );
    }

    // d: Compact Studio (left-aligned editorial header)
    return (
      <div className="rounded-2xl border border-white/[0.12] bg-black px-6 sm:px-10 py-12">
        <div className="max-w-[740px] mx-auto space-y-6">
          <div className="space-y-1.5">
            <span className="text-[12.5px] font-space font-bold uppercase tracking-[0.12em]" style={{ color: GOLD }}>
              Course Workspace
            </span>
            <h2 className="text-[34px] sm:text-[40px] font-extrabold text-white tracking-[-0.03em] leading-tight">
              What are we studying today?
            </h2>
          </div>
          {miniComposer(false)}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            {SOURCE_TILES.map((t) => (
              <div key={t.title} className="rounded-xl border border-white/[0.10] bg-[#060609] px-4 py-3.5">
                <div className="text-[14.5px] font-bold text-white flex items-center justify-between">
                  <span>{t.title}</span>
                  <t.Icon className="w-4 h-4 text-zinc-400" />
                </div>
                <div className="text-[13px] text-zinc-400 mt-1">{t.description}</div>
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  };

  // ── 03. TOP HEADER VARIANTS (4) ─────────────────────────────────────────
  const renderHeader = () => {
    if (variant === 'a') {
      return (
        <div className="rounded-2xl border border-white/[0.14] bg-black px-6 py-4 flex flex-wrap items-center justify-between gap-4">
          <div>
            <h3 className="text-[24px] font-extrabold text-white tracking-[-0.03em] leading-tight">AI Assistant</h3>
            <p className="text-[14px] text-zinc-400 mt-0.5">Course tutor, workspace lookup, and study actions.</p>
          </div>
          <div className="flex items-center gap-2.5">
            <span className="w-10 h-10 rounded-full border border-white/[0.12] bg-[#07070A] inline-flex items-center justify-center text-zinc-300">
              <Bell className="w-4 h-4" />
            </span>
            <div className="inline-flex items-center p-1 rounded-full border border-white/[0.12] bg-[#07070A]">
              <span className="h-8 px-3.5 rounded-full hover:bg-white/[0.06] text-[13.5px] font-semibold text-zinc-200 inline-flex items-center gap-1.5 cursor-pointer">
                <SlidersHorizontal className="w-3.5 h-3.5 text-zinc-400" /> Memory
              </span>
              <span className="h-8 px-3.5 rounded-full hover:bg-white/[0.06] text-[13.5px] font-semibold text-zinc-200 inline-flex items-center gap-1.5 cursor-pointer">
                <History className="w-3.5 h-3.5 text-zinc-400" /> History{' '}
                <span className="font-space font-bold" style={{ color: GOLD }}>4</span>
              </span>
            </div>
            <span className="h-10 px-5 rounded-full bg-white text-black text-[14px] font-bold inline-flex items-center gap-1.5 cursor-pointer">
              <Plus className="w-4 h-4 stroke-[2.5]" /> New Chat
            </span>
          </div>
        </div>
      );
    }

    if (variant === 'b') {
      return (
        <div className="rounded-2xl border border-white/[0.14] bg-black px-6 h-16 flex items-center justify-between gap-4">
          <div className="flex items-baseline gap-3">
            <h3 className="text-[20px] font-extrabold text-white tracking-[-0.025em]">AI Assistant</h3>
            <span className="hidden sm:inline text-[13px] font-space font-bold uppercase tracking-[0.08em]" style={{ color: GOLD }}>
              Course Grounded
            </span>
          </div>
          <div className="flex items-center gap-2">
            <span className="w-9 h-9 rounded-full hover:bg-white/[0.06] inline-flex items-center justify-center text-zinc-300 cursor-pointer">
              <Bell className="w-4 h-4" />
            </span>
            <span className="h-9 px-3 rounded-lg hover:bg-white/[0.06] text-[14px] font-semibold text-zinc-200 inline-flex items-center gap-1.5 cursor-pointer">
              <SlidersHorizontal className="w-4 h-4 text-zinc-400" /> Memory
            </span>
            <span className="h-9 px-3 rounded-lg hover:bg-white/[0.06] text-[14px] font-semibold text-zinc-200 inline-flex items-center gap-1.5 cursor-pointer">
              <History className="w-4 h-4 text-zinc-400" /> History <span className="text-zinc-500 font-space">4</span>
            </span>
            <span className="h-9 px-4 rounded-full bg-white text-black text-[13.5px] font-bold inline-flex items-center gap-1.5 cursor-pointer">
              <Plus className="w-4 h-4 stroke-[2.5]" /> New Chat
            </span>
          </div>
        </div>
      );
    }

    if (variant === 'c') {
      return (
        <div className="rounded-2xl border border-white/[0.14] bg-black px-6 py-4 flex flex-wrap items-center justify-between gap-4">
          <h3 className="text-[26px] font-extrabold text-white tracking-[-0.03em]">AI Assistant</h3>
          <div className="flex items-center gap-4">
            <span className="text-[14.5px] font-semibold text-zinc-300 hover:text-white inline-flex items-center gap-1.5 cursor-pointer">
              <SlidersHorizontal className="w-4 h-4 text-zinc-400" /> Memory
            </span>
            <span className="text-[14.5px] font-semibold text-zinc-300 hover:text-white inline-flex items-center gap-1.5 cursor-pointer">
              <History className="w-4 h-4 text-zinc-400" /> History
              <span className="font-space font-bold text-[13px]" style={{ color: GOLD }}>4</span>
            </span>
            <span className="w-9 h-9 rounded-full border border-white/[0.12] inline-flex items-center justify-center text-zinc-300">
              <Bell className="w-4 h-4" />
            </span>
            <span className="h-10 px-5 rounded-full bg-white text-black text-[14px] font-bold inline-flex items-center gap-1.5 cursor-pointer">
              <Plus className="w-4 h-4 stroke-[2.5]" /> New Chat
            </span>
          </div>
        </div>
      );
    }

    return (
      <div className="rounded-2xl border border-white/[0.14] bg-black px-6 py-4 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h3 className="text-[26px] font-extrabold text-white tracking-[-0.03em] leading-tight">AI Assistant</h3>
          <p className="text-[14px] text-zinc-400 mt-0.5">Course tutor, workspace lookup, and study actions.</p>
        </div>
        <div className="flex items-center gap-2">
          <span className="w-10 h-10 rounded-full border border-white/[0.12] bg-[#07070A] inline-flex items-center justify-center text-zinc-300">
            <Bell className="w-4 h-4" />
          </span>
          <span className="h-10 px-4 rounded-full border border-white/[0.12] bg-[#07070A] text-[14px] font-semibold text-zinc-200 inline-flex items-center gap-2">
            <SlidersHorizontal className="w-4 h-4 text-zinc-400" /> Memory
          </span>
          <span className="h-10 px-4 rounded-full border border-white/[0.12] bg-[#07070A] text-[14px] font-semibold text-zinc-200 inline-flex items-center gap-2">
            <History className="w-4 h-4 text-zinc-400" /> History
            <span className="font-space font-bold" style={{ color: GOLD }}>4</span>
          </span>
          <span className="h-10 px-5 rounded-full bg-white text-black text-[14px] font-bold inline-flex items-center gap-1.5">
            <Plus className="w-4 h-4 stroke-[2.5]" /> New Chat
          </span>
        </div>
      </div>
    );
  };

  // ── 04. COMPOSER VARIANTS (4) ───────────────────────────────────────────
  const renderComposer = () => {
    if (variant === 'a') {
      return (
        <div className="rounded-2xl border border-white/[0.15] focus-within:border-[#FACC15]/45 bg-[#060609] overflow-hidden shadow-[0_24px_70px_-28px_rgba(0,0,0,0.95)] transition-colors">
          <div className="p-5">
            <textarea
              rows={2}
              value={composerText}
              onChange={(e) => setComposerText(e.target.value)}
              aria-label="Message input"
              className="w-full bg-transparent text-[17px] text-white placeholder:text-zinc-500 focus:outline-none resize-none leading-relaxed"
            />
          </div>
          <div className="px-5 py-3 bg-black border-t border-white/[0.08] flex items-center justify-between gap-3">
            <span className="h-9 px-3.5 rounded-xl bg-[#07070A] border border-white/[0.12] text-[13.5px] font-semibold text-zinc-200 inline-flex items-center gap-2 cursor-pointer">
              <Paperclip className="w-4 h-4 text-zinc-400" /> Attach
            </span>
            <div className="flex items-center gap-2.5">
              <span className="h-9 px-3.5 rounded-xl bg-[#07070A] border border-white/[0.12] text-[13.5px] font-semibold text-zinc-200 inline-flex items-center cursor-pointer">
                Style: Auto
              </span>
              <span className="w-9 h-9 rounded-full bg-white text-black inline-flex items-center justify-center cursor-pointer">
                <ArrowUp className="w-4 h-4 stroke-[2.5]" />
              </span>
            </div>
          </div>
        </div>
      );
    }

    if (variant === 'b') {
      return (
        <div className="rounded-[24px] border border-white/[0.14] focus-within:border-[#FACC15]/45 bg-[#08080B] p-5 shadow-[0_24px_70px_-28px_rgba(0,0,0,0.95),inset_0_1px_0_0_rgba(255,255,255,0.08)]">
          <textarea
            rows={2}
            value={composerText}
            onChange={(e) => setComposerText(e.target.value)}
            aria-label="Message input"
            className="w-full bg-transparent text-[17px] text-white placeholder:text-zinc-500 focus:outline-none resize-none leading-relaxed"
          />
          <div className="pt-3 mt-2 border-t border-white/[0.08] flex items-center justify-between gap-3">
            <span className="h-9 px-3 rounded-xl hover:bg-white/[0.06] text-[14px] font-semibold text-zinc-300 inline-flex items-center gap-2 cursor-pointer">
              <Paperclip className="w-4 h-4 text-zinc-400" /> Attach
            </span>
            <div className="flex items-center gap-2.5">
              <span className="h-9 px-3.5 rounded-xl bg-white/[0.04] border border-white/[0.10] text-[13.5px] font-semibold text-zinc-200 inline-flex items-center cursor-pointer">
                Style: Auto
              </span>
              <span
                className="w-10 h-10 rounded-full text-black inline-flex items-center justify-center cursor-pointer"
                style={{ backgroundColor: GOLD }}
              >
                <ArrowUp className="w-5 h-5 stroke-[2.5]" />
              </span>
            </div>
          </div>
        </div>
      );
    }

    if (variant === 'c') {
      return (
        <div className="rounded-2xl border border-white/[0.14] focus-within:border-[#FACC15]/40 bg-[#07070A] px-4 py-3 flex items-center gap-3">
          <span className="w-9 h-9 rounded-xl hover:bg-white/[0.07] text-zinc-400 hover:text-white inline-flex items-center justify-center shrink-0 cursor-pointer">
            <Paperclip className="w-4 h-4" />
          </span>
          <input
            type="text"
            value={composerText}
            onChange={(e) => setComposerText(e.target.value)}
            aria-label="Message input"
            className="flex-1 bg-transparent text-[16.5px] text-white placeholder:text-zinc-500 focus:outline-none"
          />
          <span className="h-9 px-3 rounded-lg hover:bg-white/[0.06] text-[13.5px] font-semibold text-zinc-300 inline-flex items-center shrink-0 cursor-pointer">
            Auto
          </span>
          <span className="w-9 h-9 rounded-full bg-white text-black inline-flex items-center justify-center shrink-0 cursor-pointer">
            <ArrowUp className="w-4 h-4 stroke-[2.5]" />
          </span>
        </div>
      );
    }

    return (
      <div className="rounded-[28px] border border-white/[0.15] bg-[#0A0A0E] px-5 py-4 space-y-3 shadow-[inset_0_1px_0_0_rgba(255,255,255,0.08)]">
        <textarea
          rows={2}
          value={composerText}
          onChange={(e) => setComposerText(e.target.value)}
          aria-label="Message input"
          className="w-full bg-transparent text-[17px] text-white placeholder:text-zinc-500 focus:outline-none resize-none leading-relaxed"
        />
        <div className="flex items-center justify-between">
          <span className="text-[14px] font-semibold text-zinc-300 hover:text-white inline-flex items-center gap-1.5 cursor-pointer">
            <Paperclip className="w-4 h-4 text-zinc-400" /> Attach source
          </span>
          <div className="flex items-center gap-2.5">
            <span className="text-[13.5px] font-bold" style={{ color: GOLD }}>
              Exam Rigor
            </span>
            <span className="w-10 h-10 rounded-full bg-white text-black inline-flex items-center justify-center cursor-pointer">
              <ArrowUp className="w-5 h-5 stroke-[2.5]" />
            </span>
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="flex flex-col h-full w-full bg-black text-white font-jakarta overflow-hidden">
      <header className="px-4 sm:px-8 py-4 border-b border-white/[0.08] bg-black flex flex-wrap items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-3.5">
          <Link
            href="/ai-assistant"
            className={`h-10 px-4 rounded-full border border-white/[0.15] bg-[#050507] hover:bg-white/[0.06] text-zinc-100 hover:text-white text-[14px] font-bold inline-flex items-center gap-1.5 transition-colors ${FOCUS_RING}`}
          >
            <ArrowLeft className="w-4 h-4" aria-hidden="true" />
            <span>Back</span>
          </Link>
          <h1 className="text-[20px] font-extrabold text-white tracking-[-0.02em]">
            AI Page &amp; History Variants
          </h1>
        </div>

        <div className="flex items-center gap-2.5">
          <span className="text-[14px] font-space font-bold text-zinc-400 tabular-nums px-1">
            {String(sectionIndex + 1).padStart(2, '0')} / {String(SECTIONS.length).padStart(2, '0')}
          </span>
          <button
            type="button"
            onClick={() => goRelative(-1)}
            aria-label="Previous section"
            className={`w-10 h-10 rounded-full border border-white/[0.15] bg-[#050507] hover:bg-white/[0.06] text-zinc-100 flex items-center justify-center cursor-pointer ${FOCUS_RING}`}
          >
            <ChevronLeft className="w-4 h-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => goRelative(1)}
            aria-label="Next section"
            className={`w-10 h-10 rounded-full border border-white/[0.15] bg-[#050507] hover:bg-white/[0.06] text-zinc-100 flex items-center justify-center cursor-pointer ${FOCUS_RING}`}
          >
            <ChevronRight className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      </header>

      <div className="flex-1 flex flex-col lg:flex-row min-h-0 overflow-hidden">
        <aside className="lg:w-[250px] shrink-0 border-b lg:border-b-0 lg:border-r border-white/[0.08] bg-[#030305] overflow-x-auto lg:overflow-y-auto p-3 lg:p-4">
          <div className="flex lg:flex-col gap-1.5 min-w-max lg:min-w-0">
            <span className="hidden lg:block px-3 pb-1 text-[12px] font-bold uppercase tracking-[0.08em] text-zinc-500">
              Page Sections
            </span>
            {SECTIONS.map((sec) => {
              const selected = sec.id === sectionId;
              const pickedLabel = sec.variants.find((v) => v.key === selectedBySection[sec.id])?.label;
              return (
                <button
                  key={sec.id}
                  type="button"
                  onClick={() => setSectionId(sec.id)}
                  className={`h-11 px-3.5 rounded-xl text-[15px] text-left transition-colors whitespace-nowrap flex items-center justify-between gap-2 cursor-pointer ${FOCUS_RING} ${
                    selected
                      ? 'bg-white text-black font-bold'
                      : 'text-zinc-200 hover:text-white hover:bg-white/[0.06] font-semibold'
                  }`}
                >
                  <span>{sec.label}</span>
                  <span className={`hidden lg:inline text-[12px] ${selected ? 'text-black/70 font-bold' : 'text-zinc-500'}`}>
                    {pickedLabel}
                  </span>
                </button>
              );
            })}
          </div>
        </aside>

        <main className="flex-1 overflow-y-auto px-5 sm:px-10 py-8">
          <div className="max-w-[920px] mx-auto space-y-6">
            <div className="space-y-3 pb-5 border-b border-white/[0.08]">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h2 className="text-[26px] font-extrabold text-white tracking-[-0.02em]">
                  {activeSection.label}
                </h2>
                <div
                  role="radiogroup"
                  aria-label={`Variants for ${activeSection.label}`}
                  className="inline-flex flex-wrap items-center p-1 rounded-full border border-white/[0.15] bg-[#050507]"
                >
                  {activeSection.variants.map((v) => {
                    const isSelected = variant === v.key;
                    return (
                      <button
                        key={v.key}
                        type="button"
                        role="radio"
                        aria-checked={isSelected}
                        onClick={() =>
                          setSelectedBySection((prev) => ({ ...prev, [sectionId]: v.key }))
                        }
                        className={`h-9 px-4 rounded-full text-[14px] font-bold transition-colors cursor-pointer ${FOCUS_RING} ${
                          isSelected ? 'bg-white text-black' : 'text-zinc-300 hover:text-white'
                        }`}
                      >
                        {v.label}
                      </button>
                    );
                  })}
                </div>
              </div>
              <p className="text-[15.5px] text-zinc-400">{activeVariantMeta.hint}</p>
            </div>

            <div>
              {sectionId === 'history' && renderHistory()}
              {sectionId === 'starter' && renderStarter()}
              {sectionId === 'header' && renderHeader()}
              {sectionId === 'composer' && renderComposer()}
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}
