'use client';

// Presentation imported from Desktop/web/src/components/ai/AiAssistantView.tsx.
// Only live workspace actions are connected. No showcase chats or simulated replies.
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import {
  ArrowUp,
  ArrowUpRight,
  Check,
  CheckSquare,
  Copy,
  FileText,
  Flag,
  GraduationCap,
  History,
  MicOff,
  Paperclip,
  Plus,
  Search,
  SlidersHorizontal,
  Square,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { formatScopedVerificationLabel } from '@/lib/ai/tutor-types';
import { Dialog } from '../common/Dialog';
import { FOCUS_RING } from '../common/uiTokens';
import { LatexMath, RichMathText } from '../common/LatexMath';
import { useWorkspace } from '../workspace/WorkspaceContext';
import { useChats, type Message, type Source } from './ChatProvider';
import { ask, openCitation } from './ask';

const SourcePicker = lazy(() => import('./SourcePicker').then(m => ({ default: m.SourcePicker })));
const TutorMemoryDrawer = lazy(() => import('./TutorMemoryDrawer').then(m => ({ default: m.TutorMemoryDrawer })));
const ActionProposalDrawer = lazy(() => import('./ActionProposalDrawer').then(m => ({ default: m.ActionProposalDrawer })));

const quickActions = [
  { title: 'Search Documents', Icon: FileText, kind: 'document' },
  { title: 'Browse Chapters', Icon: GraduationCap, kind: 'chapter' },
  { title: 'Upload to Documents', Icon: Upload, kind: 'upload' },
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
  const [reportingMessageId, setReportingMessageId] = useState<string | null>(null);
  const [reportText, setReportText] = useState('');
  const [reportedIds, setReportedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [submittingReport, setSubmittingReport] = useState(false);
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

  async function handleSubmitFeedback(msg: Message) {
    if (submittingReport) return;
    const summary = reportText.trim() || `Issue reported on AI reply (${msg.question?.slice(0, 80) ?? 'response'})`;
    setSubmittingReport(true);
    try {
      const res = await fetch('/api/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({
          kind: 'thumbs_down',
          summary: summary.slice(0, 240),
          detail: msg.question ? `Question: ${msg.question.slice(0, 300)}` : '',
        }),
      });
      if (res.ok) {
        setReportedIds((prev) => new Set(prev).add(msg.id));
        setReportingMessageId(null);
        setReportText('');
        notify('Feedback sent to review queue.');
      } else {
        notify('Could not send feedback right now.');
      }
    } catch {
      notify('Could not send feedback right now.');
    } finally {
      setSubmittingReport(false);
    }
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
        <div className="bg-[#050507] border border-white/[0.12] focus-within:border-white/35 rounded-2xl p-3.5 sm:p-4 transition-colors">
          {attachedFiles.length > 0 && (
            <div className="flex flex-wrap gap-2 px-1 pb-3">
              {attachedFiles.map((file) => (
                <div
                  key={file.id}
                  className="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl bg-black border border-white/[0.12] text-[13px] text-zinc-100"
                >
                  <FileText className="w-3.5 h-3.5 text-zinc-400 shrink-0" aria-hidden="true" />
                  <span className="font-semibold max-w-[200px] truncate">{file.name}</span>
                  <span className="text-zinc-500 text-xs capitalize">{file.kind}</span>
                  <button
                    type="button"
                    onClick={() => selectSource()}
                    aria-label="Remove attachment"
                    className={`text-zinc-400 hover:text-red-400 transition-colors ml-0.5 cursor-pointer rounded ${FOCUS_RING}`}
                  >
                    <X className="w-3.5 h-3.5" aria-hidden="true" />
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
            className="w-full bg-transparent text-white text-[15px] sm:text-[15.5px] placeholder:text-zinc-500 focus:outline-none resize-none px-1.5 py-1 leading-relaxed caret-white"
          />

          <div className="flex items-center justify-between pt-3 mt-1.5 border-t border-white/[0.08] px-0.5 gap-2">
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled
                className="w-10 h-10 rounded-full bg-black border border-white/[0.10] text-zinc-500 flex items-center justify-center cursor-not-allowed opacity-50"
                aria-label="Voice input"
                title="Voice input is unavailable"
              >
                <MicOff className="w-4 h-4" aria-hidden="true" />
              </button>

              <button
                type="button"
                onClick={() => setPicker('document')}
                className={`h-10 inline-flex items-center gap-2 px-4 rounded-full bg-black hover:bg-white/[0.06] border border-white/[0.12] hover:border-white/25 text-zinc-200 hover:text-white text-sm font-semibold transition-colors cursor-pointer ${FOCUS_RING}`}
                title="Attach file"
                aria-label="Attach file"
              >
                <Paperclip className="w-[15px] h-[15px]" aria-hidden="true" />
                <span>Attach</span>
                {attachedFiles.length > 0 && (
                  <span className="text-xs font-space font-bold text-white tabular-nums">({attachedFiles.length})</span>
                )}
              </button>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setGenerateAnswers((prev) => !prev)}
                aria-pressed={generateAnswers}
                className={`h-10 inline-flex items-center gap-2 px-3.5 rounded-full border text-xs font-semibold transition-colors cursor-pointer ${FOCUS_RING} ${
                  generateAnswers
                    ? 'bg-emerald-500/[0.10] border-emerald-500/35 text-emerald-300 hover:bg-emerald-500/[0.16]'
                    : 'bg-black border-white/[0.12] text-zinc-300 hover:border-white/25 hover:text-white'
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
              {isThinking ? (
                <button
                  type="button"
                  onClick={stopSearch}
                  aria-label="Stop search"
                  className={`w-10 h-10 rounded-full bg-white hover:bg-zinc-200 text-black flex items-center justify-center transition-colors cursor-pointer ${FOCUS_RING}`}
                >
                  <Square className="w-4 h-4" aria-hidden="true" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => handleSend()}
                  disabled={!canSend}
                  className={`w-10 h-10 rounded-full flex items-center justify-center transition-colors ${FOCUS_RING} ${
                    canSend
                      ? 'bg-white hover:bg-zinc-200 text-black active:scale-95 cursor-pointer'
                      : 'bg-black border border-white/[0.10] text-zinc-600 cursor-not-allowed'
                  }`}
                  aria-label="Send message"
                  title="Send message"
                >
                  <ArrowUp className="w-[18px] h-[18px]" aria-hidden="true" />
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
      className="flex h-full w-full overflow-hidden relative bg-black text-white font-jakarta"
    >
      <div className="flex-1 flex flex-col h-full min-w-0 overflow-hidden">
        <header className="px-4 sm:px-8 pt-5 sm:pt-8 pb-4 sm:pb-5 shrink-0 flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/[0.08] bg-black/95 sticky top-0 z-10">
          <div>
            <h1 className="text-[30px] sm:text-[34px] font-extrabold tracking-[-0.025em] text-white leading-none mb-2">
              AI Assistant
            </h1>
            <p className="text-[15.5px] font-medium text-zinc-200 leading-snug">
              Search your uploaded courses, chapters, and study drafts.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={() => setIsMemoryDrawerOpen(true)}
              className={`h-10 inline-flex items-center gap-2 px-4 rounded-full border bg-[#050507] hover:bg-white/[0.06] text-zinc-200 hover:text-white border-white/[0.12] hover:border-white/25 text-sm font-semibold transition-colors cursor-pointer ${FOCUS_RING}`}
              aria-label="Open tutor memory and preferences"
            >
              <SlidersHorizontal className="w-[15px] h-[15px]" aria-hidden="true" />
              <span>Memory</span>
            </button>

            <button
              type="button"
              onClick={() => setIsActionDrawerOpen(true)}
              className={`h-10 inline-flex items-center gap-2 px-4 rounded-full border bg-[#050507] hover:bg-white/[0.06] text-zinc-200 hover:text-white border-white/[0.12] hover:border-white/25 text-sm font-semibold transition-colors cursor-pointer ${FOCUS_RING}`}
              aria-label="Draft account action"
            >
              <CheckSquare className="w-[15px] h-[15px]" aria-hidden="true" />
              <span>Actions</span>
            </button>

            <button
              type="button"
              onClick={() => setIsHistorySidebarOpen((prev) => !prev)}
              className={`h-10 inline-flex items-center gap-2 px-4 rounded-full border text-sm font-semibold transition-colors cursor-pointer ${FOCUS_RING} ${
                isHistorySidebarOpen
                  ? 'bg-white/[0.08] text-white border-white/25'
                  : 'bg-[#050507] hover:bg-white/[0.06] text-zinc-200 hover:text-white border-white/[0.12] hover:border-white/25'
              }`}
              aria-label={isHistorySidebarOpen ? 'Hide conversation history' : 'Open conversation history'}
              aria-expanded={isHistorySidebarOpen}
            >
              <History className="w-[15px] h-[15px]" aria-hidden="true" />
              <span>History</span>
              <span className="text-xs font-space font-bold text-zinc-300 bg-white/[0.06] px-2 py-0.5 rounded-full tabular-nums">
                {conversations.length}
              </span>
            </button>

            <button
              type="button"
              onClick={handleCreateNewChat}
              className={`h-10 bg-white hover:bg-zinc-200 text-black px-5 rounded-full text-sm font-bold inline-flex items-center gap-2 transition-colors active:scale-95 cursor-pointer ${FOCUS_RING}`}
            >
              <Plus className="w-4 h-4" aria-hidden="true" />
              <span>New Chat</span>
            </button>
          </div>
        </header>

        {isStarterState ? (
          <div className="flex-1 flex flex-col items-center justify-center px-4 sm:px-8 pb-12">
            <div className="w-full max-w-[760px] flex flex-col items-center">
              <h2 className="text-2xl sm:text-3xl font-bold text-white tracking-tight text-center mb-6 leading-tight">
                Ask about your courses
              </h2>

              {renderComposer('max-w-[760px]', 'Ask about your course, e.g. Trouve l’exercice 3 dans «Algèbre»…')}

              <div className="flex flex-wrap items-center justify-center gap-2.5 mt-5">
                {quickActions.map((qa) => (
                  <button
                    key={qa.kind}
                    type="button"
                    onClick={() => setPicker(qa.kind)}
                    className={`inline-flex items-center gap-2 px-4 py-2 rounded-full bg-[#050507] hover:bg-white/[0.06] border border-white/[0.12] hover:border-white/25 text-sm font-semibold text-zinc-200 hover:text-white transition-colors cursor-pointer ${FOCUS_RING}`}
                  >
                    <qa.Icon className="w-[15px] h-[15px] text-white/60 shrink-0" aria-hidden="true" />
                    <span>{qa.title}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>
        ) : (
          <>
            <div className="flex-1 overflow-y-auto px-4 sm:px-8 py-6 sm:py-8 scrollbar-hide">
              <div className="w-full max-w-[800px] mx-auto flex flex-col gap-7">
                {visibleMessages.map((msg) => (
                  <div
                    key={msg.id}
                    className={`flex flex-col w-full ${msg.sender === 'user' ? 'items-end' : 'items-start'}`}
                  >
                    {msg.sender === 'user' ? (
                      <div className="max-w-[84%] bg-[#050507] border border-white/[0.12] text-white rounded-2xl px-5 py-3.5">
                        {msg.attachments && msg.attachments.length > 0 && (
                          <div className="flex flex-wrap gap-2 mb-2.5">
                            {msg.attachments.map((f) => (
                              <span
                                key={f.id}
                                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-black border border-white/[0.10] text-xs font-medium text-zinc-200"
                              >
                                <FileText className="w-[13px] h-[13px] text-zinc-400 shrink-0" aria-hidden="true" />
                                {f.name}
                              </span>
                            ))}
                          </div>
                        )}
                        <p className="text-[15px] sm:text-[15.5px] leading-relaxed font-normal text-white/95 whitespace-pre-wrap break-words">{msg.text}</p>
                      </div>
                    ) : (
                      <div className="w-full group" aria-live="polite">
                        <div className="flex items-center justify-between mb-2">
                          <div className="flex items-center gap-2.5">
                            <span className="text-sm font-bold text-white tracking-tight">
                              GetStudy AI
                            </span>
                            <span className="text-xs text-zinc-500 font-space font-semibold tabular-nums">
                              {msg.timestamp}
                            </span>
                          </div>
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => handleCopyMessage(msg)}
                              className={`opacity-70 group-hover:opacity-100 text-zinc-400 hover:text-white text-xs font-semibold inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg hover:bg-white/[0.06] transition-colors cursor-pointer ${FOCUS_RING}`}
                            >
                              {copiedMessageId === msg.id ? (
                                <Check className="w-3.5 h-3.5 text-emerald-400" aria-hidden="true" />
                              ) : (
                                <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                              )}
                              <span>{copiedMessageId === msg.id ? 'Copied' : 'Copy'}</span>
                            </button>
                            {reportedIds.has(msg.id) ? (
                              <span className="text-xs font-semibold text-emerald-400 px-2 py-1">
                                Reported
                              </span>
                            ) : (
                              <button
                                type="button"
                                onClick={() => {
                                  setReportingMessageId((cur) => (cur === msg.id ? null : msg.id));
                                  setReportText('');
                                }}
                                className={`opacity-70 group-hover:opacity-100 text-zinc-400 hover:text-white text-xs font-semibold inline-flex items-center gap-1 px-2.5 py-1 rounded-lg hover:bg-white/[0.06] transition-colors cursor-pointer ${FOCUS_RING}`}
                                title="Report an issue with this answer"
                              >
                                <Flag className="w-[13px] h-[13px]" aria-hidden="true" />
                                <span>Report</span>
                              </button>
                            )}
                          </div>
                        </div>

                        {reportingMessageId === msg.id && (
                          <form
                            onSubmit={(e) => {
                              e.preventDefault();
                              void handleSubmitFeedback(msg);
                            }}
                            className="mb-3 flex flex-wrap items-center gap-2 rounded-xl border border-white/[0.12] bg-[#050507] px-3 py-2"
                          >
                            <input
                              type="text"
                              maxLength={220}
                              value={reportText}
                              onChange={(e) => setReportText(e.target.value)}
                              placeholder="What was wrong or missing? (optional)"
                              aria-label="Report reason"
                              className="flex-1 min-w-[180px] bg-transparent text-xs text-white placeholder:text-zinc-500 focus:outline-none"
                            />
                            <button
                              type="submit"
                              disabled={submittingReport}
                              className="px-3 py-1 rounded-lg bg-white text-black text-xs font-bold hover:bg-zinc-200 disabled:opacity-50 cursor-pointer"
                            >
                              {submittingReport ? 'Sending…' : 'Send'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setReportingMessageId(null)}
                              className="px-2 py-1 text-xs font-semibold text-zinc-400 hover:text-white cursor-pointer"
                            >
                              Cancel
                            </button>
                          </form>
                        )}

                        <p className="text-[15px] sm:text-[15.5px] font-normal leading-[1.7] text-zinc-200 whitespace-pre-line">
                          {msg.text}
                        </p>
                        {msg.generation?.mode === 'generated' && (
                          (msg.generation.status === 'no_evidence' ||
                            msg.generation.status === 'insufficient_evidence' ||
                            msg.generation.blocks.length === 0) ? (
                            <div className="mt-3.5 rounded-2xl border border-amber-400/30 bg-[#050507] p-4 space-y-1.5">
                              <div className="text-xs font-semibold text-amber-300">
                                {msg.generation.modelRevision} · Insufficient course evidence
                              </div>
                              <p className="text-sm text-zinc-200 leading-relaxed">
                                {msg.generation.abstentionReason ||
                                  'The matched course passages do not contain enough information to answer completely. Review the original excerpts below.'}
                              </p>
                            </div>
                          ) : (
                            <div className="mt-3.5 space-y-3.5 rounded-2xl border border-white/[0.12] bg-[#050507] p-5">
                              <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-white/[0.08] text-xs text-zinc-400">
                                <span className="font-mono text-zinc-300">
                                  {msg.generation.modelRevision}
                                  {msg.generation.usedBackup ? ' (backup)' : ''}
                                </span>
                                <span>
                                  {formatScopedVerificationLabel(msg.generation.verification)}
                                </span>
                              </div>
                              {msg.generation.blocks.map((block, idx) => {
                                if (block.type === 'text_block') {
                                  return (
                                    <div key={idx} dir="auto" className="text-[15px] leading-[1.7] text-zinc-100 whitespace-pre-line">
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
                                        ? 'border-amber-400/30 bg-black text-amber-200'
                                        : block.variant === 'tip'
                                          ? 'border-emerald-500/30 bg-black text-emerald-200'
                                          : 'border-white/[0.10] bg-black text-zinc-200'
                                    }`}
                                  >
                                    <strong className="block font-semibold text-white mb-0.5">{block.title}</strong>
                                    <RichMathText text={block.text} />
                                  </div>
                                );
                              })}
                            </div>
                          )
                        )}
                        {msg.generation?.mode === 'fallback_excerpts_only' && (
                          <p className="mt-2.5 text-xs text-zinc-400">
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
                          <article className="mt-3.5 rounded-2xl border border-white/[0.12] bg-[#050507] p-4" key={citation.documentId + ':' + citation.page + ':' + citation.passageNumber}>
                            <button
                              type="button"
                              className={`inline-flex items-center gap-1.5 text-sm font-semibold text-white hover:text-zinc-300 text-left transition-colors break-words cursor-pointer ${FOCUS_RING}`}
                              onClick={() => void openCitation(citation).catch(() => notify('Could not open this source. Check Documents.'))}
                            >
                              <span>{citation.title} · p. {citation.page}</span>
                              <ArrowUpRight className="w-3.5 h-3.5 text-zinc-400 shrink-0" aria-hidden="true" />
                            </button>
                            {citation.continuations?.filter(c => c.position === 'before').map(cont => (
                              <p key={`before:${cont.page}:${cont.passageNumber}`} className="mt-2 text-xs text-zinc-400 border-l border-white/[0.12] pl-3 whitespace-pre-wrap break-words">
                                {cont.excerpt}
                              </p>
                            ))}
                            <blockquote className="mt-2 text-sm leading-relaxed text-zinc-200 whitespace-pre-wrap break-words">{citation.excerpt}</blockquote>
                            {citation.continuations?.filter(c => c.position === 'after').map(cont => (
                              <p key={`after:${cont.page}:${cont.passageNumber}`} className="mt-2 text-sm text-zinc-300 border-l border-white/[0.16] pl-3 whitespace-pre-wrap break-words">
                                <span className="block text-[11px] font-semibold uppercase tracking-wider text-zinc-500 mb-0.5">
                                  Continued · p. {cont.page}
                                </span>
                                {cont.excerpt}
                              </p>
                            ))}
                          </article>
                        ))}
                        {msg.choices?.map(doc => (
                          <button
                            key={doc.documentId}
                            type="button"
                            className={`mt-2 w-full rounded-xl border border-white/[0.12] bg-[#050507] hover:bg-white/[0.04] hover:border-white/25 px-4 py-3 text-left text-sm text-zinc-100 transition-colors cursor-pointer disabled:opacity-50 ${FOCUS_RING}`}
                            disabled={isThinking}
                            onClick={() => handleSend(msg.question, { id: doc.documentId, kind: 'document', name: doc.title })}
                          >
                            <span className="font-semibold text-white">{doc.title}</span>
                            <span className="text-zinc-400"> · {doc.fileName}{doc.subjectName ? ` · ${doc.subjectName}` : ''}</span>
                          </button>
                        ))}
                        {msg.retry && (
                          <button
                            type="button"
                            disabled={isThinking}
                            className={`mt-3 inline-flex items-center gap-1.5 rounded-full border border-white/[0.14] bg-[#050507] hover:bg-white/[0.06] px-4 py-1.5 text-xs font-semibold text-white transition-colors cursor-pointer disabled:opacity-50 ${FOCUS_RING}`}
                            onClick={() => handleSend(msg.question, msg.source ?? source, msg.requestIdempotencyKey)}
                          >
                            Retry
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                ))}

                {isThinking && (
                  <p role="status" className="text-sm font-medium text-zinc-400">
                    Searching course material…
                  </p>
                )}
                <div ref={messagesEndRef} />
              </div>
            </div>

            <div className="px-4 sm:px-8 pb-6 pt-3 shrink-0 border-t border-white/[0.06] bg-black">
              {renderComposer('max-w-[800px]', 'Search for another passage…')}
            </div>
          </>
        )}
      </div>
      {picker && <Suspense fallback={<p role="status" className="sr-only">Loading sources…</p>}>
        <SourcePicker initial={picker} onPick={selectSource} close={() => setPicker(undefined)} />
      </Suspense>}
      {isMemoryDrawerOpen && <Suspense fallback={<p role="status" className="sr-only">Loading preferences…</p>}>
        <TutorMemoryDrawer onClose={() => setIsMemoryDrawerOpen(false)} />
      </Suspense>}
      {isActionDrawerOpen && <Suspense fallback={<p role="status" className="sr-only">Loading actions…</p>}>
        <ActionProposalDrawer onClose={() => setIsActionDrawerOpen(false)} />
      </Suspense>}
      {isHistorySidebarOpen && (
        <Dialog modal label="Conversation history" onClose={() => setIsHistorySidebarOpen(false)}>
          <div
            className="fixed inset-0 bg-black/85 z-[120] flex justify-end font-jakarta"
            onClick={() => setIsHistorySidebarOpen(false)}
          >
            <aside
              aria-label="Conversation history"
              onClick={(e) => e.stopPropagation()}
              className="w-[88vw] max-w-[380px] h-[calc(100vh-24px)] m-3 rounded-2xl border border-white/[0.14] bg-[#050507] flex flex-col overflow-hidden"
            >
              <div className="px-6 py-4 bg-[#000000] border-b border-white/[0.10] flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <h2 className="text-base font-bold text-white tracking-tight">History</h2>
                  <span className="text-xs font-space font-bold text-zinc-400 tabular-nums">{conversations.length}</span>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      handleCreateNewChat();
                      setIsHistorySidebarOpen(false);
                    }}
                    className={`px-3.5 py-1.5 rounded-full bg-white hover:bg-zinc-200 text-black text-xs font-bold transition-colors cursor-pointer ${FOCUS_RING}`}
                  >
                    + New
                  </button>
                  <button
                    type="button"
                    onClick={() => setIsHistorySidebarOpen(false)}
                    aria-label="Close conversation history"
                    className={`w-9 h-9 rounded-full bg-[#050507] border border-white/[0.16] text-white/85 hover:text-white hover:bg-white/[0.1] hover:border-white/30 flex items-center justify-center transition-colors cursor-pointer ${FOCUS_RING}`}
                  >
                    <X className="w-4 h-4" aria-hidden="true" />
                  </button>
                </div>
              </div>

              <div className="p-4 border-b border-white/[0.08]">
                <div className="flex items-center bg-black border border-white/[0.12] focus-within:border-white/35 rounded-xl px-3.5 h-11 transition-colors">
                  <Search className="w-[15px] h-[15px] text-zinc-500 mr-2.5 shrink-0" aria-hidden="true" />
                  <input
                    type="text"
                    aria-label="Search conversations"
                    placeholder="Search history..."
                    value={searchHistory}
                    onChange={(e) => setSearchHistory(e.target.value)}
                    className="w-full bg-transparent text-sm text-white placeholder:text-zinc-500 focus:outline-none caret-white"
                  />
                  {searchHistory && (
                    <button
                      type="button"
                      onClick={() => setSearchHistory('')}
                      aria-label="Clear search"
                      className={`text-zinc-400 hover:text-white ml-1 cursor-pointer rounded ${FOCUS_RING}`}
                    >
                      <X className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  )}
                </div>
              </div>

              <div className="flex-1 overflow-y-auto p-3.5 scrollbar-hide">
                {filteredConversations.length === 0 ? (
                  <div className="py-14 text-center text-sm text-zinc-400">
                    {conversations.length === 0 ? 'No conversations yet.' : `No matches for "${searchHistory}".`}
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    <p className="px-3 pb-2 text-xs text-zinc-500">Session history only. Reloading clears it.</p>
                    {filteredConversations.map((conv) => {
                      const isActive = conv.id === activeConvId;
                      return (
                        <div
                          key={conv.id}
                          className={`px-3.5 py-3 rounded-xl border transition-colors group flex items-start justify-between gap-2 ${
                            isActive
                              ? 'bg-white/[0.06] border-white/[0.14]'
                              : 'border-transparent hover:bg-white/[0.03]'
                          }`}
                        >
                          <button
                            type="button"
                            className={`min-w-0 flex-1 text-left cursor-pointer rounded ${FOCUS_RING}`}
                            onClick={() => selectChat(conv.id)}
                          >
                            <div className={`text-sm font-semibold truncate ${isActive ? 'text-white' : 'text-zinc-200 group-hover:text-white'}`}>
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
                            className={`opacity-60 group-hover:opacity-100 focus:opacity-100 w-7 h-7 rounded-lg hover:bg-red-500/10 text-zinc-400 hover:text-red-400 flex items-center justify-center transition-colors shrink-0 cursor-pointer ${FOCUS_RING}`}
                          >
                            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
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
