'use client';

// Presentation imported from Desktop/web/src/components/ai/AiAssistantView.tsx.
// Only live workspace actions are connected. No showcase chats or simulated replies.
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { formatScopedVerificationLabel } from '@/lib/ai/tutor-types';
import { Dialog } from '../common/Dialog';
import { LatexMath, RichMathText } from '../common/LatexMath';
import { useWorkspace } from '../workspace/WorkspaceContext';
import { useChats, type Message, type Source } from './ChatProvider';
import { ask, openCitation } from './ask';

const SourcePicker = lazy(() => import('./SourcePicker').then(m => ({ default: m.SourcePicker })));
const TutorMemoryDrawer = lazy(() => import('./TutorMemoryDrawer').then(m => ({ default: m.TutorMemoryDrawer })));
const ActionProposalDrawer = lazy(() => import('./ActionProposalDrawer').then(m => ({ default: m.ActionProposalDrawer })));
const quickActions = [
  { title: 'Search Documents', icon: 'lucide:file-text', color: 'text-amber-400', kind: 'document' },
  { title: 'Browse Chapters', icon: 'lucide:graduation-cap', color: 'text-sky-400', kind: 'chapter' },
  { title: 'Upload to Documents', icon: 'lucide:upload', color: 'text-pink-400', kind: 'upload' },
] as const;

function time() {
  return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function AiAssistantView() {
  const { notify } = useWorkspace();
  const { conversations, setConversations, activeConvId, setActiveConvId } = useChats();
  const [isHistorySidebarOpen, setIsHistorySidebarOpen] = useState(false);
  const [isMemoryDrawerOpen, setIsMemoryDrawerOpen] = useState(false);
  const [isActionDrawerOpen, setIsActionDrawerOpen] = useState(false);
  const [generateAnswers, setGenerateAnswers] = useState(false);
  const [searchHistory, setSearchHistory] = useState('');
  const [inputText, setInputText] = useState('');
  const [picker, setPicker] = useState<Source['kind'] | 'upload'>();
  const [draftSource, setDraftSource] = useState<Source>();
  const [copiedMessageId, setCopiedMessageId] = useState('');
  const [isThinking, setIsThinking] = useState(false);
  const request = useRef<AbortController | null>(null);
  const composerInputRef = useRef<HTMLTextAreaElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const active = conversations.find(item => item.id === activeConvId);
  const visibleMessages = active?.messages ?? [];
  const isStarterState = !active;
  const source = active ? active.source : draftSource;
  const attachedFiles = source ? [source] : [];
  const filter = searchHistory.trim().toLowerCase();
  const filteredConversations = !filter ? conversations : conversations.filter(chat =>
    chat.messages.some(m => m.text.toLowerCase().includes(filter)));

  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ block: 'nearest' });
  }, [activeConvId, visibleMessages.length, isThinking]);

  function selectSource(next?: Source) {
    if (!active) setDraftSource(next);
    else setConversations(list => list.map(c => c.id === active.id ? { ...c, source: next } : c));
  }

  function selectChat(id: string) {
    request.current?.abort();
    request.current = null;
    setIsThinking(false);
    setInputText('');
    setDraftSource(undefined);
    setSearchHistory('');
    setActiveConvId(id);
    setIsHistorySidebarOpen(false);
  }

  function handleCreateNewChat() { selectChat(''); }

  function handleDeleteConversation(id: string) {
    if (id === activeConvId) selectChat('');
    setConversations(list => list.filter(chat => chat.id !== id));
  }

  async function handleCopyMessage(msg: Message) {
    try {
      const generatedLines = msg.generation?.mode === 'generated'
        ? msg.generation.blocks.length > 0
          ? msg.generation.blocks.map((block) => {
              if (block.type === 'text_block') return block.text;
              if (block.type === 'formula_block') return block.units ? `${block.latex} (${block.units})` : block.latex;
              if (block.type === 'steps_block') return block.steps.map((s, i) => `${i + 1}. ${s}`).join('\n');
              return `${block.title}: ${block.text}`;
            })
          : msg.generation.abstentionReason
            ? [msg.generation.abstentionReason]
            : []
        : [];
      const excerpts = msg.citations?.map(c => {
        const before = c.continuations?.filter(k => k.position === 'before').map(k => k.excerpt) ?? [];
        const after = c.continuations?.filter(k => k.position === 'after').map(k => k.excerpt) ?? [];
        return c.title + ' · p. ' + c.page + '\n' + [...before, c.excerpt, ...after].join('\n');
      }) ?? [];
      await navigator.clipboard.writeText([msg.text, ...generatedLines, ...excerpts].filter(Boolean).join('\n\n'));
      setCopiedMessageId(msg.id);
      window.setTimeout(() => setCopiedMessageId(id => id === msg.id ? '' : id), 2000);
    } catch { notify('Copy unavailable. Select the passage to copy it manually.'); }
  }

  async function handleSend(previous?: string, scope = source, retryIdempotencyKey?: string) {
    const question = (previous ?? inputText).trim();
    if (!question || request.current) return;
    const attemptIdempotencyKey = retryIdempotencyKey ?? crypto.randomUUID();
    const controller = new AbortController();
    request.current = controller;
    const id = active?.id ?? crypto.randomUUID();
    const message: Message = { id: crypto.randomUUID(), sender: 'user', text: question,
      timestamp: time(), attachments: scope ? [scope] : undefined };
    const chat = { id, title: active?.title ?? question.slice(0, 80), timestamp: time(),
      messages: [...visibleMessages, message], source: scope };
    setConversations(list => [chat, ...list.filter(c => c.id !== id)]);
    setActiveConvId(id);
    setDraftSource(undefined);
    if (!previous) setInputText('');
    setIsThinking(true);

    let result: Awaited<ReturnType<typeof ask>>;
    try {
      const timeoutMs = generateAnswers ? 16000 : 12000;
      result = await ask(
        question,
        scope,
        AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]),
        generateAnswers,
        attemptIdempotencyKey,
      );
    } catch {
      result = { text: 'Search unavailable. Please try again.', retry: true };
    }
    if (controller.signal.aborted) {
      result = { text: 'Search stopped.', retry: true };
    } else {
      request.current = null;
      setIsThinking(false);
    }
    const reply: Message = { id: crypto.randomUUID(), sender: 'assistant', timestamp: time(), question,
      source: scope, requestIdempotencyKey: result.retry ? attemptIdempotencyKey : undefined, ...result };
    setConversations(list => list.map(c => c.id === id ? { ...c, messages: [...c.messages, reply] } : c));
  }

  function stopSearch() {
    request.current?.abort();
    request.current = null;
    setIsThinking(false);
    composerInputRef.current?.focus();
  }

  const renderComposer = (maxWidthClass: string, placeholderText: string) => {
    const canSend = !!inputText.trim() && !isThinking;

    return (
      <div className={`w-full ${maxWidthClass} mx-auto`}>
        <div className="bg-[#050507] border border-white/[0.09] focus-within:border-white/[0.22] rounded-2xl p-3.5 sm:p-4 shadow-[0_24px_60px_-15px_rgba(0,0,0,0.95),inset_0_1px_0_0_rgba(255,255,255,0.06)] transition-colors">
          {attachedFiles.length > 0 && (
            <div className="flex flex-wrap gap-2 px-2 pb-3">
              {attachedFiles.map((file) => (
                <div
                  key={file.id}
                  className="flex items-center gap-2 px-3 py-1.5 rounded-xl bg-white/[0.04] border border-white/[0.08] text-[13px] text-zinc-100"
                >
                  <iconify-icon icon="lucide:file-text" width="15" className="text-zinc-300" />
                  <span className="font-semibold max-w-[200px] truncate">{file.name}</span>
                  <span className="text-zinc-400 text-xs tabular-nums">{file.kind}</span>
                  <button
                    type="button"
                    onClick={() => selectSource()}
                    aria-label="Remove attachment"
                    className="text-zinc-400 hover:text-red-400 transition-colors ml-0.5 cursor-pointer"
                  >
                    <iconify-icon icon="lucide:x" width="14" />
                  </button>
                </div>
              ))}
            </div>
          )}

          <textarea
            ref={composerInputRef}
            aria-label="Ask about your course"
            maxLength={300}
            rows={inputText.length > 110 ? 3 : 2}
            value={inputText}
            onChange={(e) => setInputText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                handleSend();
              }
            }}
            placeholder={placeholderText}
            className="w-full bg-transparent text-white font-geist text-[15.5px] sm:text-[16px] placeholder:text-zinc-400 focus:outline-none resize-none px-2 py-1 leading-relaxed"
          />

          <div className="flex items-center justify-between pt-3 mt-1.5 border-t border-white/[0.06] px-1 gap-2">
            <div className="flex items-center gap-2.5">
              {/* Bigger Circular Voice Input Button (Left) with Custom Acoustic Waveform Logo */}
              <button
                type="button"
                disabled
                className="group relative w-11 h-11 rounded-full bg-[#08080c] hover:bg-white/[0.06] border border-white/[0.12] hover:border-[#facc15]/50 shadow-[inset_0_1px_0_0_rgba(255,255,255,0.08)] flex items-center justify-center transition-all cursor-not-allowed opacity-50 active:scale-95"
                aria-label="Voice input"
                title="Voice input is unavailable"
              >
                <svg
                  width="21"
                  height="21"
                  viewBox="0 0 24 24"
                  fill="none"
                  xmlns="http://www.w3.org/2000/svg"
                  aria-hidden="true"
                  className="transition-transform duration-200 group-hover:scale-110"
                >
                  <rect x="2.5" y="9.5" width="2.4" height="5" rx="1.2" fill="currentColor" className="text-zinc-400 group-hover:text-zinc-200 transition-colors" />
                  <rect x="6.7" y="6" width="2.4" height="12" rx="1.2" fill="currentColor" className="text-white/85 group-hover:text-white transition-colors" />
                  <rect x="10.8" y="3" width="2.4" height="18" rx="1.2" fill="#facc15" />
                  <rect x="14.9" y="6" width="2.4" height="12" rx="1.2" fill="currentColor" className="text-white/85 group-hover:text-white transition-colors" />
                  <rect x="19.1" y="9.5" width="2.4" height="5" rx="1.2" fill="currentColor" className="text-zinc-400 group-hover:text-zinc-200 transition-colors" />
                </svg>
              </button>

              <button
                type="button"
                onClick={() => setPicker('document')}
                className="h-11 inline-flex items-center gap-2 px-4 rounded-full bg-white/[0.03] hover:bg-white/[0.08] border border-white/[0.08] hover:border-white/[0.16] text-zinc-200 hover:text-white text-[14px] font-semibold transition-all cursor-pointer"
                title="Attach file" aria-label="Attach file"
              >
                <iconify-icon icon="lucide:paperclip" width="16" />
                <span>Attach</span>
                {attachedFiles.length > 0 && (
                  <span className="text-xs font-space font-bold text-white tabular-nums">({attachedFiles.length})</span>
                )}
              </button>
            </div>

            <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => setGenerateAnswers((prev) => !prev)}
              aria-pressed={generateAnswers}
              className={`h-9 inline-flex items-center gap-1.5 px-3 rounded-full border text-[12.5px] font-space font-semibold transition-colors cursor-pointer ${
                generateAnswers
                  ? 'bg-emerald-500/12 border-emerald-400/35 text-emerald-200 hover:bg-emerald-500/20'
                  : 'bg-white/[0.03] border-white/[0.10] text-zinc-300 hover:border-white/[0.20]'
              }`}
              title={
                generateAnswers
                  ? 'AI Tutor draft mode: generates course-cited drafts from your passages when enabled in AI Studio.'
                  : 'Search only mode: returns verbatim course passages without calling any AI model.'
              }
            >
              <span className={`w-1.5 h-1.5 rounded-full ${generateAnswers ? 'bg-emerald-400' : 'bg-zinc-500'}`} />
              <span>{generateAnswers ? 'AI Tutor' : 'Search only'}</span>
            </button>
            {isThinking ? <button onClick={stopSearch} aria-label="Stop search" className="rounded-full bg-white text-black p-3">
              <iconify-icon icon="lucide:square" width="20" />
            </button> : (
              <button
                type="button"
                onClick={() => handleSend()}
                disabled={!canSend}
                className={`w-11 h-11 rounded-full flex items-center justify-center transition-all active:scale-95 ${
                  canSend
                    ? 'bg-white hover:bg-zinc-200 text-black shadow-[0_4px_20px_rgba(255,255,255,0.2)] cursor-pointer'
                    : 'bg-white/[0.04] border border-white/[0.08] text-zinc-500 cursor-not-allowed'
                }`}
                aria-label="Send message"
                title="Send message"
              >
                <iconify-icon icon="lucide:arrow-up" width="20" />
              </button>
            )}
            </div>
          </div>
        </div>
      </div>
    );
  };
  return (
    <div
      style={{ fontFamily: '"Plus Jakarta Sans", sans-serif' }}
      className="flex h-full w-full overflow-hidden relative bg-black font-jakarta"
    >
      {/* Subtle Background Architectural Blueprint Grid (Exact Match to Landing Page) */}
      <div className="absolute inset-0 pointer-events-none overflow-hidden z-0">
        <div
          className="absolute inset-0 opacity-[0.04]"
          style={{
            backgroundImage: `
              linear-gradient(to right, rgba(255, 255, 255, 0.08) 1px, transparent 1px),
              linear-gradient(to bottom, rgba(255, 255, 255, 0.08) 1px, transparent 1px)
            `,
            backgroundSize: '72px 72px',
          }}
        />
        <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_center,transparent_0%,black_80%)] opacity-75" />
      </div>
      {/* FOCUS WORKSPACE */}
      <div className="flex-1 flex flex-col h-full min-w-0 overflow-hidden relative z-10">
        {/* Clean Obsidian Header with Responsive Feature Page Switcher */}
        <header className="px-5 sm:px-8 py-3.5 shrink-0 flex items-center justify-between gap-x-4 gap-y-2.5 border-b border-white/[0.06] bg-black/90 backdrop-blur-md flex-wrap 2xl:flex-nowrap">
          <div className="order-1 flex items-center gap-3 min-w-0 shrink-0">
            <h1 className="text-2xl sm:text-[26px] font-bold font-space text-white tracking-tight whitespace-nowrap leading-none">
              AI Assistant
            </h1>
          </div>

          <div className="order-2 2xl:order-3 flex items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={() => setIsMemoryDrawerOpen(true)}
              className="h-10 flex items-center gap-2 px-3.5 rounded-full border bg-[#050507] hover:bg-white/[0.06] text-zinc-200 hover:text-white border-white/[0.08] hover:border-white/[0.16] text-sm font-semibold transition-all cursor-pointer"
              aria-label="Open tutor memory and preferences"
            >
              <iconify-icon icon="lucide:sliders-horizontal" width="15" />
              <span>Memory</span>
            </button>

            <button
              type="button"
              onClick={() => setIsActionDrawerOpen(true)}
              className="h-10 flex items-center gap-2 px-3.5 rounded-full border bg-[#050507] hover:bg-white/[0.06] text-zinc-200 hover:text-white border-white/[0.08] hover:border-white/[0.16] text-sm font-semibold transition-all cursor-pointer"
              aria-label="Draft account action"
            >
              <iconify-icon icon="lucide:check-square" width="15" />
              <span>Actions</span>
            </button>

            <button
              type="button"
              onClick={() => setIsHistorySidebarOpen((prev) => !prev)}
              className={`h-10 flex items-center gap-2 px-4 rounded-full border text-sm font-semibold transition-all cursor-pointer ${
                isHistorySidebarOpen
                  ? 'bg-white/[0.09] text-white border-white/20'
                  : 'bg-[#050507] hover:bg-white/[0.06] text-zinc-200 hover:text-white border-white/[0.08] hover:border-white/[0.16]'
              }`}
              aria-label={isHistorySidebarOpen ? 'Hide conversation history' : 'Open conversation history'}
              aria-expanded={isHistorySidebarOpen}
            >
              <iconify-icon icon="lucide:history" width="16" />
              <span>History</span>
              <span className="text-xs font-space font-bold text-zinc-200 bg-white/[0.06] px-2 py-0.5 rounded-full tabular-nums">
                {conversations.length}
              </span>
            </button>

            <button
              type="button"
              onClick={handleCreateNewChat}
              className="h-10 bg-white hover:bg-zinc-100 text-zinc-950 px-5 sm:px-6 rounded-full text-sm font-bold flex items-center gap-2 transition-all active:scale-95 cursor-pointer shadow-[0_4px_20px_rgba(255,255,255,0.14)]"
            >
              <iconify-icon icon="lucide:plus" width="16" />
              <span>New Chat</span>
            </button>
          </div>
        </header>

        {isStarterState ? (
          /* Vertically Centered Focus Starter */
          <div className="flex-1 flex flex-col items-center justify-center px-5 sm:px-8 pb-12">
            <div className="w-full max-w-[780px] flex flex-col items-center">
              <h2 className="text-3xl sm:text-[42px] font-extrabold font-space text-white tracking-[-0.03em] text-center mb-8 leading-tight">
                What are we working{' '}
                <span className="font-serif italic font-normal text-[#facc15]">on?</span>
              </h2>

              {renderComposer('max-w-[780px]', 'Ask about your course, e.g. Trouve l’exercice 3 dans «Algèbre»…')}

              {/* Minimal Action Chips */}
              <div className="flex flex-wrap items-center justify-center gap-2.5 mt-6">
                {quickActions.map((qa, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => setPicker(qa.kind)}
                    className="inline-flex items-center gap-2.5 px-4 py-2.5 rounded-full bg-[#050507] hover:bg-white/[0.06] border border-white/[0.08] hover:border-white/[0.18] text-[13.5px] sm:text-sm font-semibold text-zinc-200 hover:text-white transition-all cursor-pointer shadow-[inset_0_1px_0_0_rgba(255,255,255,0.04)]"
                  >
                    <iconify-icon icon={qa.icon} width="15" className={qa.color} />
                    <span>{qa.title}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>
        ) : (
          /* Editorial Thread Stream */
          <>
            <div className="flex-1 overflow-y-auto px-5 sm:px-8 py-6 sm:py-8 scrollbar-hide">
              <div className="w-full max-w-[820px] mx-auto flex flex-col gap-8">
                {visibleMessages.map((msg) => (
                  <div
                    key={msg.id}
                    className={`flex flex-col w-full ${msg.sender === 'user' ? 'items-end' : 'items-start'}`}
                  >
                    {msg.sender === 'user' ? (
                      <div className="max-w-[84%] bg-[#08080b] border border-white/[0.09] text-white rounded-2xl px-5 py-3.5 font-jakarta shadow-[inset_0_1px_0_0_rgba(255,255,255,0.05)]">
                        {msg.attachments && msg.attachments.length > 0 && (
                          <div className="flex flex-wrap gap-2 mb-2.5">
                            {msg.attachments.map((f) => (
                              <span
                                key={f.id}
                                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white/[0.05] border border-white/[0.08] text-xs font-space text-zinc-200"
                              >
                                <iconify-icon icon="lucide:file-text" width="13" />
                                {f.name}
                              </span>
                            ))}
                          </div>
                        )}
                        <p className="text-[15.5px] sm:text-[16.5px] leading-relaxed font-normal text-white/95 whitespace-pre-wrap break-words">{msg.text}</p>
                      </div>
                    ) : (
                      <div className="w-full group" aria-live="polite">
                        <div className="flex items-center justify-between mb-2.5">
                          <div className="flex items-center gap-2.5">
                            <span className="text-[#facc15] text-lg leading-none">✦</span>
                            <span className="text-[17.5px] sm:text-[18.5px] text-white font-space font-bold tracking-tight">
                              GetStudy AI
                            </span>
                            <span className="text-[13.5px] text-zinc-500 font-space font-semibold tabular-nums tracking-[-0.01em]">
                              {msg.timestamp}
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={() => handleCopyMessage(msg)}
                            className="opacity-70 group-hover:opacity-100 text-zinc-400 hover:text-white text-[13px] font-medium inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg hover:bg-white/[0.06] transition-all cursor-pointer"
                          >
                            <iconify-icon
                              icon={copiedMessageId === msg.id ? 'lucide:check' : 'lucide:copy'}
                              width="14"
                              className={copiedMessageId === msg.id ? 'text-emerald-400' : ''}
                            />
                            <span>{copiedMessageId === msg.id ? 'Copied' : 'Copy'}</span>
                          </button>
                        </div>

                        <p className="text-[15.5px] sm:text-[16.5px] font-jakarta font-normal leading-[1.72] tracking-[-0.004em] text-zinc-200 whitespace-pre-line">
                          {msg.text}
                        </p>
                        {msg.generation?.mode === 'generated' && (
                          (msg.generation.status === 'no_evidence' ||
                            msg.generation.status === 'insufficient_evidence' ||
                            msg.generation.blocks.length === 0) ? (
                            <div className="mt-3.5 rounded-2xl border border-amber-400/30 bg-amber-400/[0.06] p-4 space-y-1.5">
                              <div className="text-xs font-space font-semibold text-amber-200">
                                {msg.generation.modelRevision} · Insufficient course evidence
                              </div>
                              <p className="text-sm text-zinc-200 leading-relaxed">
                                {msg.generation.abstentionReason ||
                                  'The matched course passages do not contain enough information to answer completely. Review the original excerpts below.'}
                              </p>
                            </div>
                          ) : (
                            <div className="mt-3.5 space-y-3 rounded-2xl border border-white/[0.14] bg-[#060809] p-4">
                              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                                <span className="inline-flex items-center gap-1.5 font-space font-semibold text-sky-300">
                                  <span className="w-1.5 h-1.5 rounded-full bg-sky-400" />
                                  <span>
                                    {msg.generation.modelRevision}
                                    {msg.generation.usedBackup ? ' (backup)' : ''}
                                  </span>
                                </span>
                                <span className="text-zinc-400 font-space">
                                  {formatScopedVerificationLabel(msg.generation.verification)}
                                </span>
                              </div>
                              {msg.generation.blocks.map((block, idx) => {
                                if (block.type === 'text_block') {
                                  return (
                                    <div key={idx} dir="auto" className="text-[15.5px] leading-[1.72] text-zinc-100 whitespace-pre-line">
                                      <RichMathText text={block.text} />
                                    </div>
                                  );
                                }
                                if (block.type === 'formula_block') {
                                  return (
                                    <div key={idx} className="rounded-xl border border-white/[0.10] bg-black px-4 py-3 overflow-x-auto">
                                      <LatexMath math={block.latex} displayMode />
                                      {block.units && (
                                        <p className="mt-1.5 text-xs text-zinc-400 font-mono">Units: {block.units}</p>
                                      )}
                                    </div>
                                  );
                                }
                                if (block.type === 'steps_block') {
                                  return (
                                    <ol key={idx} className="list-decimal list-inside space-y-1.5 text-[15px] text-zinc-100">
                                      {block.steps.map((step, sIdx) => (
                                        <li key={sIdx} className="leading-relaxed">
                                          <RichMathText text={step} />
                                        </li>
                                      ))}
                                    </ol>
                                  );
                                }
                                return (
                                  <div
                                    key={idx}
                                    className={`rounded-xl border px-3.5 py-2.5 text-sm ${
                                      block.variant === 'warning'
                                        ? 'border-amber-400/35 bg-amber-400/[0.07] text-amber-100'
                                        : block.variant === 'tip'
                                          ? 'border-emerald-400/30 bg-emerald-500/[0.07] text-emerald-100'
                                          : 'border-white/[0.12] bg-white/[0.03] text-zinc-200'
                                    }`}
                                  >
                                    <strong className="block font-semibold mb-0.5">{block.title}</strong>
                                    <RichMathText text={block.text} />
                                  </div>
                                );
                              })}
                            </div>
                          )
                        )}
                        {msg.generation?.mode === 'fallback_excerpts_only' && (
                          <p className="mt-2 text-xs text-zinc-400 font-space">
                            {msg.generation.reason === 'ai_disabled'
                              ? 'Excerpts only · Live AI answers are currently disabled.'
                              : msg.generation.reason === 'budget_limit'
                                ? 'Excerpts only · AI usage limit reached for this period.'
                                : msg.generation.reason === 'verification_fallback'
                                  ? 'Excerpts only · Showing verified course passages.'
                                  : msg.generation.reason === 'no_evidence'
                                    ? 'Excerpts only · Not enough course evidence for a generated answer.'
                                    : 'Excerpts only · Live AI answers are temporarily unavailable.'}
                          </p>
                        )}
                        {msg.citations?.map(citation => (
                          <article className="mt-4 rounded-2xl border border-white/10 bg-[#08080b] p-4" key={citation.documentId + ':' + citation.page + ':' + citation.passageNumber}>
                            <button className="text-amber-300 font-semibold text-left hover:underline break-words"
                              onClick={() => void openCitation(citation).catch(() => notify('Could not open this source. Check Documents.'))}>
                              {citation.title} · p. {citation.page} ↗
                            </button>
                            {citation.continuations?.filter(c => c.position === 'before').map(cont => (
                              <p key={`before:${cont.page}:${cont.passageNumber}`} className="mt-2 text-xs text-zinc-400 border-l-2 border-white/10 pl-3 whitespace-pre-wrap break-words">
                                {cont.excerpt}
                              </p>
                            ))}
                            <blockquote className="mt-2 text-zinc-200 whitespace-pre-wrap break-words">{citation.excerpt}</blockquote>
                            {citation.continuations?.filter(c => c.position === 'after').map(cont => (
                              <p key={`after:${cont.page}:${cont.passageNumber}`} className="mt-2 text-sm text-zinc-300 border-l-2 border-amber-400/30 pl-3 whitespace-pre-wrap break-words">
                                <span className="block text-[11px] uppercase tracking-wider text-zinc-500 mb-0.5">
                                  Continued · p. {cont.page}
                                </span>
                                {cont.excerpt}
                              </p>
                            ))}
                          </article>
                        ))}
                        {msg.choices?.map(doc => (
                          <button key={doc.documentId} className="mt-2 block rounded-xl border border-white/10 p-3 text-left hover:bg-white/5"
                            disabled={isThinking} onClick={() => handleSend(msg.question, { id: doc.documentId, kind: 'document', name: doc.title })}>
                            {doc.title} · {doc.fileName}{doc.subjectName ? ` · ${doc.subjectName}` : ''}
                          </button>
                        ))}
                        {msg.retry && <button disabled={isThinking} className="mt-2 underline" onClick={() => handleSend(msg.question, msg.source ?? source, msg.requestIdempotencyKey)}>Retry</button>}
                      </div>
                    )}
                  </div>
                ))}

                {isThinking && <p role="status">Searching course material…</p>}
                <div ref={messagesEndRef} />
              </div>
            </div>

            <div className="px-5 sm:px-8 pb-6 pt-2 shrink-0 bg-gradient-to-t from-black via-black to-transparent">
              {renderComposer('max-w-[820px]', 'Search for another passage…')}
            </div>
          </>
        )}
      </div>
      {picker && <Suspense fallback={<p role="status">Loading sources…</p>}>
        <SourcePicker initial={picker} onPick={selectSource} close={() => setPicker(undefined)} />
      </Suspense>}
      {isMemoryDrawerOpen && <Suspense fallback={<p role="status">Loading preferences…</p>}>
        <TutorMemoryDrawer onClose={() => setIsMemoryDrawerOpen(false)} />
      </Suspense>}
      {isActionDrawerOpen && <Suspense fallback={<p role="status">Loading actions…</p>}>
        <ActionProposalDrawer onClose={() => setIsActionDrawerOpen(false)} />
      </Suspense>}
      {/* ===================================================================== */}
      {/* HISTORY DRAWER (Closed by default — opens cleanly on click)           */}
      {/* ===================================================================== */}
      {isHistorySidebarOpen && (
        <Dialog modal label="Conversation history" onClose={() => setIsHistorySidebarOpen(false)}>
          <div
            className="fixed inset-0 bg-black/75 backdrop-blur-sm z-[120] flex justify-end animate-in fade-in duration-150 font-jakarta"
            onClick={() => setIsHistorySidebarOpen(false)}
          >
            <aside
              aria-label="Conversation history"
              onClick={(e) => e.stopPropagation()}
              className="w-[88vw] max-w-[380px] h-[calc(100vh-24px)] m-3 rounded-2xl border border-white/[0.09] bg-[#050507] shadow-[-24px_0_64px_rgba(0,0,0,0.95),inset_0_1px_0_0_rgba(255,255,255,0.06)] flex flex-col overflow-hidden animate-in slide-in-from-right duration-200"
            >
              {/* Drawer Header */}
              <div className="px-5 py-4 border-b border-white/[0.06] flex items-center justify-between">
                <div className="flex items-center gap-2.5">
                  <h2 className="text-base font-bold font-space text-white tracking-tight">History</h2>
                  <span className="text-[13px] font-space font-semibold text-zinc-300 tabular-nums">{conversations.length}</span>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      handleCreateNewChat();
                      setIsHistorySidebarOpen(false);
                    }}
                    className="px-3 py-1.5 rounded-full bg-white/[0.04] hover:bg-white/[0.09] border border-white/[0.08] text-zinc-100 hover:text-white text-xs font-bold transition-colors cursor-pointer"
                  >
                    + New
                  </button>
                  <button
                    type="button"
                    onClick={() => setIsHistorySidebarOpen(false)}
                    aria-label="Close conversation history"
                    className="w-8 h-8 rounded-lg hover:bg-white/[0.07] text-zinc-400 hover:text-white flex items-center justify-center transition-colors cursor-pointer"
                  >
                    <iconify-icon icon="lucide:x" width="16" />
                  </button>
                </div>
              </div>

              {/* Search */}
              <div className="p-4 border-b border-white/[0.06]">
                <div className="flex items-center bg-black border border-white/[0.08] rounded-xl px-3.5 py-2.5 focus-within:border-white/25 transition-colors">
                  <iconify-icon icon="lucide:search" width="15" className="text-zinc-400 mr-2.5 shrink-0" />
                  <input
                    type="text"
                    placeholder="Search history..."
                    value={searchHistory}
                    onChange={(e) => setSearchHistory(e.target.value)}
                    className="w-full bg-transparent text-sm text-white placeholder:text-zinc-400 focus:outline-none"
                  />
                  {searchHistory && (
                    <button
                      type="button"
                      onClick={() => setSearchHistory('')}
                      aria-label="Clear search"
                      className="text-zinc-400 hover:text-white ml-1 cursor-pointer"
                    >
                      <iconify-icon icon="lucide:x" width="14" />
                    </button>
                  )}
                </div>
              </div>

              {/* Conversations List */}
              <div className="flex-1 overflow-y-auto p-3.5 space-y-5 scrollbar-hide">
                {filteredConversations.length === 0 ? (
                  <div className="py-14 text-center text-sm text-zinc-400">
                    {conversations.length === 0 ? 'No conversations yet.' : `No matches for "${searchHistory}".`}
                  </div>
                ) : (
                    <div className="space-y-1.5">
                      <p className="px-3 pb-2 text-xs text-zinc-400">This workspace session only. Reloading clears history.</p>
                      {filteredConversations.map((conv) => {
                          const isActive = conv.id === activeConvId;
                          return (
                            <div
                              key={conv.id}
                              className={`px-3.5 py-3 rounded-xl border transition-colors cursor-pointer group flex items-start justify-between gap-2 ${
                                isActive
                                  ? 'bg-white/[0.06] border-white/[0.14]'
                                  : 'border-transparent hover:bg-white/[0.03]'
                              }`}
                            >
                            <button type="button" className="min-w-0 flex-1 text-left" onClick={() => selectChat(conv.id)}>
                                <div className={`text-[14.5px] font-bold truncate ${isActive ? 'text-white' : 'text-zinc-100 group-hover:text-white'}`}>
                                  {conv.title}
                                </div>
                                <div className="flex items-center gap-2 mt-1 text-xs text-zinc-400">
                                  <span className="truncate">{conv.source?.name ?? 'Document search'}</span>
                                  <span>·</span>
                                  <span className="font-space font-medium tabular-nums shrink-0">{conv.timestamp}</span>
                                </div>
                            </button>
                              <button
                                type="button"
                                onClick={() => handleDeleteConversation(conv.id)}
                                aria-label={`Delete ${conv.title}`}
                                className="opacity-60 group-hover:opacity-100 focus:opacity-100 w-7 h-7 rounded-md hover:bg-red-500/10 text-zinc-400 hover:text-red-400 flex items-center justify-center transition-all shrink-0 cursor-pointer"
                              >
                                <iconify-icon icon="lucide:trash-2" width="14" />
                              </button>
                            </div>
                          );
                        })}
                      </div>
                )}
              </div>
            </aside>
          </div>
        </Dialog>
      )}
    </div>
  );
};
