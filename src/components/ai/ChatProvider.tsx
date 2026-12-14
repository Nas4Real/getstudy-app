'use client';

import { createContext, useContext, useState, type ReactNode } from 'react';
import type { AskResult, Citation } from '@/lib/workspace/assistant';

export type Source = { id: string; name: string; kind: 'chapter' | 'document' };
export type Message = {
  id: string;
  sender: 'user' | 'assistant';
  text: string;
  timestamp: string;
  attachments?: Source[];
  citations?: Citation[];
  choices?: Extract<AskResult, { status: 'choose_document' }>['documents'];
  question?: string;
  retry?: boolean;
  source?: Source;
};

export type Chat = { id: string; title: string; timestamp: string; messages: Message[]; source?: Source };

function useChatState() {
  const [conversations, setConversations] = useState<Chat[]>([]);
  const [activeConvId, setActiveConvId] = useState('');
  return { conversations, setConversations, activeConvId, setActiveConvId };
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
