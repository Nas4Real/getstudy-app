import type { AskResult, Citation } from '@/lib/workspace/assistant';
import type { ClientWorkingSetSummary } from '@/lib/ai/conversation-context-resolver';
import {
  classifyAskFailure,
  executeAskWireCall,
  type ImmutableAskRetryPayload,
} from '@/lib/ai/ask-client-contract';
import { browserSupabase } from '@/lib/supabase/client';
import { downloadDocument } from '@/lib/workspace/documents';
import type { Message } from './ChatProvider';

const statusText: Record<
  'needs_scope' | 'not_found' | 'not_indexed' | 'indexing' | 'index_failed' | 'no_evidence',
  string
> = {
  needs_scope: 'I couldn’t match an indexed document automatically. Choose a document or chapter with the paperclip, or name one in quotes, e.g. dans «Algèbre».',
  not_found: 'I couldn’t find that source. Check the title or choose another document.',
  not_indexed: 'This document has not been indexed yet. Choose an indexed course document.',
  indexing: 'This document is still being indexed. Try again shortly.',
  index_failed: 'Indexing failed for this document. Check the file in Documents.',
  no_evidence: 'No matching passages found. Try a keyword from your course or an exercise number.',
};

export interface AskOptions {
  readonly userAbortSignal?: AbortSignal;
  readonly timeoutSignal?: AbortSignal;
  readonly stream?: boolean;
  readonly onProgress?: (stage: string) => void;
  readonly onCitations?: (citations: readonly Citation[]) => void;
}

export type AskReplyPatch = Pick<
  Message,
  | 'text'
  | 'citations'
  | 'pageCoverageIncomplete'
  | 'generation'
  | 'groundingKind'
  | 'answeredLocally'
  | 'canAskGenerally'
  | 'choices'
  | 'workspaceSnapshot'
  | 'actionProposal'
  | 'actionProposals'
  | 'proposalWarnings'
  | 'followUpPrompt'
  | 'proactiveOffer'
  | 'practiceDrill'
  | 'activeSkill'
  | 'detectedLanguage'
  | 'suggestedMemory'
  | 'autoSavedMemory'
  | 'retry'
  | 'retryDisposition'
  | 'errorKind'
> & {
  workingSet?: ClientWorkingSetSummary;
};

export async function ask(
  snapshot: ImmutableAskRetryPayload,
  options: AskOptions = {},
): Promise<AskReplyPatch> {
  const outcome = await executeAskWireCall<AskResult, Citation>(snapshot, {
    userAbortSignal: options.userAbortSignal,
    timeoutSignal: options.timeoutSignal,
    stream: options.stream,
    onProgress: options.onProgress,
    onCitations: options.onCitations,
  });

  if (!outcome.ok) {
    // Only explicit pre-dispatch HTTP 429 rate_limited is proven unbilled without a ledger check (F10).
    // Network drops, 500/502/503, timeouts, aborts, and SSE errors are ALWAYS uncertain_replay so
    // byte-identical retryPayload + Idempotency-Key are replayed against the ledger first.
    const clientDisposition = !outcome.failure.retry
      ? ('not_retryable' as const)
      : outcome.failure.kind === 'rate_limited'
        ? ('proven_unbilled' as const)
        : ('uncertain_replay' as const);
    return {
      text: outcome.failure.text,
      retry: outcome.failure.retry,
      retryDisposition: clientDisposition,
      errorKind: outcome.failure.kind,
    };
  }

  const result = outcome.result;
  if (!result || typeof result !== 'object' || !('status' in result)) {
    const fallback = classifyAskFailure({});
    return { text: fallback.text, retry: fallback.retry, errorKind: fallback.kind };
  }

  if (result.status === 'chat') {
    return {
      text: result.reply,
      ...(result.answeredLocally ? { answeredLocally: true, groundingKind: 'local' as const } : {}),
      proactiveOffer: result.proactiveOffer ?? null,
      detectedLanguage: result.detectedLanguage,
      suggestedMemory: result.suggestedMemory,
      autoSavedMemory: result.autoSavedMemory,
      ...(result.workingSet ? { workingSet: result.workingSet } : {}),
    };
  }
  if (result.status === 'general_answer') {
    const disposition =
      result.generation.mode === 'fallback_excerpts_only'
        ? result.generation.retryDisposition ??
          (result.generation.reason === 'ai_disabled' || result.generation.reason === 'budget_limit'
            ? 'not_retryable'
            : result.generation.reason === 'output_format_fallback'
              ? 'billed_explicit_new_attempt'
              : 'uncertain_replay')
        : undefined;
    const retryableGeneralFailure =
      result.generation.mode === 'fallback_excerpts_only' && disposition !== 'not_retryable';
    return {
      text: '',
      generation: result.generation,
      groundingKind: 'general_no_evidence',
      activeSkill: result.activeSkill,
      detectedLanguage: result.detectedLanguage,
      suggestedMemory: result.suggestedMemory,
      autoSavedMemory: result.autoSavedMemory,
      ...(result.workspaceSnapshot ? { workspaceSnapshot: result.workspaceSnapshot } : {}),
      ...(result.workingSet ? { workingSet: result.workingSet } : {}),
      ...(retryableGeneralFailure ? { retry: true, retryDisposition: disposition } : {}),
    };
  }
  if (result.status === 'workspace_snapshot') {
    return {
      text: result.summary,
      workspaceSnapshot: {
        kind: result.kind,
        title: result.title,
        summary: result.summary,
        items: result.items,
      },
      detectedLanguage: result.detectedLanguage,
      suggestedMemory: result.suggestedMemory,
      autoSavedMemory: result.autoSavedMemory,
      ...(result.workingSet ? { workingSet: result.workingSet } : {}),
    };
  }
  if (result.status === 'action_proposal') {
    return {
      text: result.summary,
      actionProposal: result.proposal,
      followUpPrompt: result.followUpPrompt,
      detectedLanguage: result.detectedLanguage,
      suggestedMemory: result.suggestedMemory,
      autoSavedMemory: result.autoSavedMemory,
      ...(result.workingSet ? { workingSet: result.workingSet } : {}),
    };
  }
  if (result.status === 'action_proposals_batch') {
    return {
      text: result.summary,
      actionProposals: result.proposals,
      proposalWarnings: result.warnings,
      detectedLanguage: result.detectedLanguage,
      suggestedMemory: result.suggestedMemory,
      autoSavedMemory: result.autoSavedMemory,
      ...(result.workingSet ? { workingSet: result.workingSet } : {}),
    };
  }
  if (result.status === 'practice_drill') {
    return {
      text: `Practice drill ready for ${result.focusTopic}. Try answering before revealing the guides.`,
      practiceDrill: {
        focusTopic: result.focusTopic,
        questions: result.questions,
      },
      detectedLanguage: result.detectedLanguage,
      suggestedMemory: result.suggestedMemory,
      autoSavedMemory: result.autoSavedMemory,
      ...(result.workingSet ? { workingSet: result.workingSet } : {}),
    };
  }
  if (result.status === 'evidence') {
    const discovered = result.autoDiscovered && result.discoveredDocuments?.length === 1
      ? result.discoveredDocuments[0].title
      : null;
    const isGenerated =
      result.generation?.mode === 'generated' && result.generation.blocks.length > 0;
    const fallbackDisposition =
      result.generation?.mode === 'fallback_excerpts_only'
        ? result.generation.retryDisposition ??
          (result.generation.reason === 'ai_disabled' ||
          result.generation.reason === 'budget_limit' ||
          result.generation.reason === 'no_evidence'
            ? 'not_retryable'
            : result.generation.reason === 'output_format_fallback' ||
                result.generation.reason === 'verification_fallback'
              ? 'billed_explicit_new_attempt'
              : 'uncertain_replay')
        : undefined;
    const retryableFallback =
      result.generation?.mode === 'fallback_excerpts_only' &&
      fallbackDisposition !== undefined &&
      fallbackDisposition !== 'not_retryable';
    return {
      // Suppress stale "Matching passages from your course" header on generated AI answers (PR 1).
      text: isGenerated
        ? ''
        : discovered
          ? `Found matching passages in «${discovered}»`
          : 'Matching passages from your course',
      citations: result.citations,
      groundingKind: 'course_grounded',
      ...(result.pageCoverageIncomplete ? { pageCoverageIncomplete: true } : {}),
      generation: result.generation,
      activeSkill: result.activeSkill,
      detectedLanguage: result.detectedLanguage,
      suggestedMemory: result.suggestedMemory,
      autoSavedMemory: result.autoSavedMemory,
      ...(result.workspaceSnapshot ? { workspaceSnapshot: result.workspaceSnapshot } : {}),
      ...(result.workingSet ? { workingSet: result.workingSet } : {}),
      ...(retryableFallback ? { retry: true, retryDisposition: fallbackDisposition } : {}),
    };
  }
  if (result.status === 'choose_document') {
    return {
      text: 'Multiple documents matched — which one did you mean?',
      choices: result.documents,
      canAskGenerally: true,
      detectedLanguage: result.detectedLanguage,
      ...(result.workspaceSnapshot ? { workspaceSnapshot: result.workspaceSnapshot } : {}),
      ...(result.workingSet ? { workingSet: result.workingSet } : {}),
    };
  }
  if (
    result.status === 'no_evidence' &&
    'reason' in result &&
    (result as { reason?: unknown }).reason === 'authorization_revoked'
  ) {
    const revoked = classifyAskFailure({ errorCode: 'authorization_revoked' });
    return {
      text: revoked.text,
      retry: revoked.retry,
      errorKind: revoked.kind,
    };
  }
  if (result.status === 'no_evidence') {
    const wsPatch = {
      ...(result.workingSet ? { workingSet: result.workingSet } : {}),
      ...(result.workspaceSnapshot ? { workspaceSnapshot: result.workspaceSnapshot } : {}),
    };
    if (result.invalidPageReference) {
      return {
        text: 'Please specify a valid physical PDF page number (between 1 and 500).',
        detectedLanguage: result.detectedLanguage,
        suggestedMemory: result.suggestedMemory,
        autoSavedMemory: result.autoSavedMemory,
        ...wsPatch,
      };
    }
    if (result.pageRangeTooWide) {
      return {
        text: `You asked for ${result.pageRangeTooWide.requestedCount} pages at once. Please narrow it to at most ${result.pageRangeTooWide.maxAllowed} pages (for example, pages 1–3).`,
        detectedLanguage: result.detectedLanguage,
        suggestedMemory: result.suggestedMemory,
        autoSavedMemory: result.autoSavedMemory,
        ...wsPatch,
      };
    }
    if (result.pageOutOfRange) {
      const requested = result.pageOutOfRange.requestedPages.join(', ');
      const maxPage = result.pageOutOfRange.maxPhysicalPage;
      return {
        text: `Page ${requested} was not found in this PDF (it has ${maxPage} physical viewer page${maxPage > 1 ? 's' : ''}). Try a page between 1 and ${maxPage}, or ask about the topic directly if you meant printed textbook numbering.`,
        detectedLanguage: result.detectedLanguage,
        suggestedMemory: result.suggestedMemory,
        autoSavedMemory: result.autoSavedMemory,
        ...wsPatch,
      };
    }
  }
  if (!Object.hasOwn(statusText, result.status)) {
    const fallback = classifyAskFailure({});
    return { text: fallback.text, retry: fallback.retry, errorKind: fallback.kind };
  }
  return {
    text: statusText[result.status],
    ...(result.status === 'no_evidence' ? { canAskGenerally: true } : {}),
    detectedLanguage: result.detectedLanguage,
    suggestedMemory: result.suggestedMemory,
    autoSavedMemory: result.autoSavedMemory,
    ...(result.workspaceSnapshot ? { workspaceSnapshot: result.workspaceSnapshot } : {}),
    ...(result.workingSet ? { workingSet: result.workingSet } : {}),
    retry: result.status === 'indexing' || result.status === 'needs_scope' || result.status === 'not_indexed',
  };
}

export async function openCitation(citation: Citation) {
  const client = browserSupabase();
  const { data } = await client.from('library_documents').select('storage_path,file_name,mime_type')
    .eq('id', citation.documentId).single().throwOnError();
  if (!data.storage_path || !data.file_name) throw new Error('Source missing');
  const mime = data.mime_type;
  if (mime !== 'application/pdf' && mime !== 'image/jpeg' && mime !== 'image/png') {
    return downloadDocument(client, data.storage_path, data.file_name);
  }
  const file = await client.storage.from('study-documents').download(data.storage_path);
  if (!file.data) throw new Error('Source unavailable');
  const url = URL.createObjectURL(file.data.slice(0, file.data.size, mime));
  const link = document.createElement('a');
  link.href = url + '#page=' + citation.page;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 60000);
}
