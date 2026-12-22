'use client';

import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';
import type { AskResult, Citation } from '@/lib/workspace/assistant';
import type { AskGenerationResult } from '@/lib/ai/tutor-types';

export type Source = { id: string; name: string; kind: 'chapter' | 'document' };
export type Message = {
  id: string;
  sender: 'user' | 'assistant';
  text: string;
  timestamp: string;
  attachments?: Source[];
  citations?: Citation[];
  generation?: AskGenerationResult;
  choices?: Extract<AskResult, { status: 'choose_document' }>['documents'];
  question?: string;
  retry?: boolean;
  requestIdempotencyKey?: string;
  source?: Source;
};

export type Chat = { id: string; title: string; timestamp: string; messages: Message[]; source?: Source };

function useChatState() {
  const [conversations, setConversations] = useState<Chat[]>([]);
  const [activeConvId, setActiveConvId] = useState('');
  return useMemo(
    () => ({ conversations, setConversations, activeConvId, setActiveConvId }),
    [conversations, activeConvId],
  );
}

const ChatContext = createContext<ReturnType<typeof useChatState> | null>(null);

// Lives inside the user-keyed workspace. No private text in browser storage or URL.
export function ChatProvider({ children }: { children: ReactNode }) {
  const state = useChatState();
  return <ChatContext.Provider value={state}>{children}</ChatContext.Provider>;
}

export function useChats() {
  const state = useContext(ChatContext);
  if (!state) throw new Error('Assistant requires a workspace session.');
  return state;
}
