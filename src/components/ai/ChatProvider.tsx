'use client';

import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';
import type {
  AskResult,
  Citation,
  InlineActionProposal,
  PracticeDrillQuestion,
  ProactiveCoachOffer,
  SuggestedMemoryChip,
  WorkspaceSnapshotItem,
  WorkspaceSnapshotKind,
} from '@/lib/workspace/assistant';
import type { AskGenerationResult, ServerRetryDisposition } from '@/lib/ai/tutor-types';
import type {
  AskFailureKind,
  ImmutableAskRetryPayload,
} from '@/lib/ai/ask-client-contract';

export type { InlineActionProposal, PracticeDrillQuestion };

export type Source = { id: string; name: string; kind: 'chapter' | 'document' };

export type InlineWorkspaceSnapshot = {
  kind: WorkspaceSnapshotKind;
  title: string;
  summary: string;
  items: WorkspaceSnapshotItem[];
};

export type InlinePracticeDrillData = {
  focusTopic: string;
  questions: PracticeDrillQuestion[];
};

export type ProposalOutcome = 'confirmed' | 'cancelled' | 'expired';

export type Message = {
  id: string;
  sender: 'user' | 'assistant';
  text: string;
  timestamp: string;
  attachments?: Source[];
  citations?: Citation[];
  pageCoverageIncomplete?: boolean;
  generation?: AskGenerationResult;
  groundingKind?: 'course_grounded' | 'general_no_evidence' | 'local';
  answeredLocally?: boolean;
  canAskGenerally?: boolean;
  choices?: Extract<AskResult, { status: 'choose_document' }>['documents'];
  workspaceSnapshot?: InlineWorkspaceSnapshot;
  actionProposal?: InlineActionProposal;
  actionProposals?: InlineActionProposal[];
  proposalWarnings?: string[];
  followUpPrompt?: string;
  proactiveOffer?: ProactiveCoachOffer | null;
  practiceDrill?: InlinePracticeDrillData;
  activeSkill?: string;
  detectedLanguage?: 'fr' | 'en' | 'ar';
  suggestedMemory?: SuggestedMemoryChip | null;
  autoSavedMemory?: SuggestedMemoryChip | null;
  question?: string;
  retry?: boolean;
  retryDisposition?: ServerRetryDisposition;
  errorKind?: AskFailureKind;
  retryPayload?: ImmutableAskRetryPayload;
  requestIdempotencyKey?: string;
  source?: Source;
};

export type Chat = {
  id: string;
  title: string;
  timestamp: string;
  createdAt?: number;
  messages: Message[];
  source?: Source;
  workingSetVersion?: number;
};

function useChatState() {
  const [conversations, setConversations] = useState<Chat[]>([]);
  const [activeConvId, setActiveConvId] = useState('');
  const [proposalOutcomeById, setProposalOutcomeById] = useState<Readonly<Record<string, ProposalOutcome>>>({});
  return useMemo(
    () => ({
      conversations,
      setConversations,
      activeConvId,
      setActiveConvId,
      proposalOutcomeById,
      setProposalOutcomeById,
    }),
    [conversations, activeConvId, proposalOutcomeById],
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
