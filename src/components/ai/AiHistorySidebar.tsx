'use client';

import { useEffect, useMemo, useState } from 'react';
import { PanelRightClose, Plus, Search, Trash2, X } from 'lucide-react';
import type { SubjectRow } from '@/lib/workspace/data';
import {
  CLOSE_ICON_BUTTON,
  FOCUS_RING,
  NUMERAL_STYLE,
  PRIMARY_PILL,
  SANS_STYLE,
} from '../common/uiTokens';
import type { Chat } from './ChatProvider';
import { resolveSafeHexColor } from './proposalDisplay';

type HistoryGroup = 'Today' | 'Yesterday' | 'Earlier';
const HISTORY_GROUPS: readonly HistoryGroup[] = ['Today', 'Yesterday', 'Earlier'];

function resolveHistoryGroup(createdAt?: number): HistoryGroup {
  if (!createdAt) return 'Today';
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (createdAt >= startOfToday) return 'Today';
  const startOfYesterday = startOfToday - 86_400_000;
  if (createdAt >= startOfYesterday) return 'Yesterday';
  return 'Earlier';
}

function matchConversationSubject(
  conv: Chat,
  subjects: readonly SubjectRow[],
): { readonly name: string; readonly color: string | null } | null {
  if (subjects.length === 0) return null;
  const haystack = [
    conv.source?.name ?? '',
    conv.title,
    conv.messages[0]?.text ?? '',
  ]
    .join(' ')
    .toLowerCase();
  if (!haystack.trim()) return null;

  for (const subject of subjects) {
    const name = subject.name.trim();
    if (name.length >= 2 && haystack.includes(name.toLowerCase())) {
      return { name, color: resolveSafeHexColor(subject.color) };
    }
  }
  return null;
}

export function AiHistorySidebar({
  isOpen,
  conversations,
  activeConvId,
  subjects,
  onSelect,
  onDelete,
  onCreateNew,
  onMinimize,
}: {
  readonly isOpen: boolean;
  readonly conversations: readonly Chat[];
  readonly activeConvId: string;
  readonly subjects: readonly SubjectRow[];
  readonly onSelect: (id: string) => void;
  readonly onDelete: (id: string) => void;
  readonly onCreateNew: () => void;
  readonly onMinimize: () => void;
}) {
  const [query, setQuery] = useState('');

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (event.defaultPrevented || document.querySelector('dialog[open]')) return;
      onMinimize();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onMinimize]);

  const enriched = useMemo(() => {
    const term = query.trim().toLowerCase();
    return conversations
      .map((conv) => ({
        conv,
        group: resolveHistoryGroup(conv.createdAt),
        subject: matchConversationSubject(conv, subjects),
      }))
      .filter(({ conv, subject }) => {
        if (!term) return true;
        return (
          conv.title.toLowerCase().includes(term) ||
          (subject?.name.toLowerCase().includes(term) ?? false) ||
          (conv.source?.name.toLowerCase().includes(term) ?? false) ||
          conv.messages.some((m) => m.text.toLowerCase().includes(term))
        );
      });
  }, [conversations, query, subjects]);

  const renderPanelContent = () => (
    <div
      style={SANS_STYLE}
      className="flex h-full w-full flex-col overflow-hidden bg-[#050507] text-white"
    >
      {/* Solid #000000 framed header with minimize-to-right button */}
      <div className="flex shrink-0 items-center justify-between gap-2.5 border-b border-white/[0.1] bg-[#000000] px-5 py-4">
        <div className="flex items-center gap-2.5 min-w-0">
          <h2 className="text-[21px] font-extrabold leading-none tracking-[-0.025em] text-white">
            History
          </h2>
          <span
            style={NUMERAL_STYLE}
            className="rounded-full border border-white/[0.14] bg-white/[0.06] px-2.5 py-0.5 text-[13.5px] font-bold tabular-nums text-zinc-200"
          >
            {conversations.length}
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={onCreateNew}
            className={`${PRIMARY_PILL} h-9 px-4 text-[14px]`}
          >
            <Plus className="h-4 w-4 stroke-[2.5]" aria-hidden="true" />
            <span>New</span>
          </button>
          <button
            type="button"
            onClick={onMinimize}
            aria-label="Minimize conversation history"
            title="Minimize history"
            className={CLOSE_ICON_BUTTON}
          >
            <PanelRightClose className="h-[18px] w-[18px]" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Full-width 50px search bar */}
      <div className="shrink-0 border-b border-white/[0.08] bg-[#050507] px-4 py-3.5">
        <div className="flex h-[50px] w-full items-center rounded-xl border border-white/[0.16] bg-[#000000] px-4 transition-colors focus-within:border-white/45">
          <Search className="mr-3 h-5 w-5 shrink-0 text-zinc-300" aria-hidden="true" />
          <input
            type="text"
            aria-label="Search conversations"
            placeholder="Search conversations…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="w-full bg-transparent text-[16px] font-medium text-white placeholder:text-zinc-400 focus:outline-none caret-white"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label="Clear search"
              className={`ml-1 cursor-pointer rounded text-zinc-300 hover:text-white ${FOCUS_RING}`}
            >
              <X className="h-[18px] w-[18px]" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {/* Grouped conversation list */}
      <div className="flex-1 overflow-y-auto scrollbar-hide">
        {enriched.length === 0 ? (
          <div className="px-6 py-16 text-center text-[16px] font-medium text-zinc-300">
            {conversations.length === 0 ? 'No conversations yet.' : `No matches for "${query}".`}
          </div>
        ) : (
          <div>
            {HISTORY_GROUPS.map((group) => {
              const items = enriched.filter((entry) => entry.group === group);
              if (items.length === 0) return null;
              return (
                <div key={group}>
                  <div className="sticky top-0 z-10 border-y border-white/[0.08] first:border-t-0 bg-[#000000]/95 px-5 py-2.5 text-[13.5px] font-extrabold uppercase tracking-[0.09em] text-zinc-200">
                    {group}
                  </div>
                  <div className="divide-y divide-white/[0.08]">
                    {items.map(({ conv, subject }) => {
                      const isActive = conv.id === activeConvId;
                      return (
                        <div
                          key={conv.id}
                          className={`group flex items-start justify-between gap-2.5 px-5 py-4 transition-colors ${
                            isActive ? 'bg-white/[0.08]' : 'hover:bg-white/[0.035]'
                          }`}
                        >
                          <button
                            type="button"
                            className={`min-w-0 flex-1 cursor-pointer rounded text-left ${FOCUS_RING}`}
                            onClick={() => onSelect(conv.id)}
                          >
                            <div className="truncate text-[16.5px] font-bold leading-snug text-white">
                              {conv.title}
                            </div>
                            <div className="mt-1.5 flex items-center gap-2 text-[14.5px]">
                              {subject ? (
                                <span
                                  className="truncate font-bold"
                                  style={subject.color ? { color: subject.color } : undefined}
                                >
                                  {subject.name}
                                </span>
                              ) : (
                                <span className="truncate font-bold text-zinc-300">General</span>
                              )}
                              <span className="text-zinc-500" aria-hidden="true">·</span>
                              <span
                                style={NUMERAL_STYLE}
                                className="shrink-0 font-semibold tabular-nums text-zinc-200"
                              >
                                {conv.timestamp}
                              </span>
                            </div>
                          </button>
                          <button
                            type="button"
                            onClick={() => onDelete(conv.id)}
                            aria-label={`Delete ${conv.title}`}
                            className={`mt-0.5 flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-lg text-zinc-400 opacity-70 transition-all hover:bg-red-500/15 hover:text-red-400 group-hover:opacity-100 focus:opacity-100 ${FOCUS_RING}`}
                          >
                            <Trash2 className="h-[18px] w-[18px]" aria-hidden="true" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop docked right sidebar: smoothly slides right to minimize, slides left to open */}
      <aside
        aria-label="Conversation history"
        aria-hidden={!isOpen}
        inert={!isOpen}
        className={`hidden lg:flex h-full shrink-0 overflow-hidden transition-[width,border-color] duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] ${
          isOpen ? 'w-[372px] border-l border-white/[0.10]' : 'w-0 border-l-0 border-transparent'
        }`}
      >
        <div
          className={`h-full w-[372px] shrink-0 transition-all duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] ${
            isOpen
              ? 'translate-x-0 opacity-100 pointer-events-auto'
              : 'translate-x-10 opacity-0 pointer-events-none'
          }`}
        >
          {renderPanelContent()}
        </div>
      </aside>

      {/* Mobile / tablet slide-over from right edge */}
      <div
        aria-hidden={!isOpen}
        inert={!isOpen}
        className={`fixed inset-0 z-[120] lg:hidden transition-opacity duration-250 ${
          isOpen ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'
        }`}
      >
        <div
          className="absolute inset-0 bg-black/80"
          onClick={onMinimize}
        />
        <aside
          aria-label="Conversation history"
          className={`absolute right-0 top-0 bottom-0 w-[90vw] max-w-[390px] border-l border-white/[0.14] shadow-2xl transition-transform duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] ${
            isOpen ? 'translate-x-0' : 'translate-x-full'
          }`}
        >
          {renderPanelContent()}
        </aside>
      </div>
    </>
  );
}
