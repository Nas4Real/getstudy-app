import type {
  AskHistoryTurn,
  AskInput,
  AskResult,
  AskSkillOverride,
  Citation,
} from '@/lib/workspace/assistant';
import { browserSupabase } from '@/lib/supabase/client';
import { downloadDocument } from '@/lib/workspace/documents';
import type { Message, Source } from './ChatProvider';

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
  readonly skillOverride?: AskSkillOverride;
  readonly history?: readonly AskHistoryTurn[];
  readonly idempotencyKey?: string;
  readonly timeZone?: string;
  readonly stream?: boolean;
  readonly onProgress?: (stage: string) => void;
  readonly onCitations?: (citations: Citation[]) => void;
}

async function readAskSseResult(
  body: ReadableStream<Uint8Array>,
  options: AskOptions,
): Promise<AskResult> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let currentEvent = 'message';
  let dataLines: string[] = [];
  let finalAnswer: AskResult | null = null;
  let streamError: string | null = null;

  const flush = () => {
    if (dataLines.length === 0) {
      currentEvent = 'message';
      return;
    }
    const raw = dataLines.join('\n').trim();
    const ev = currentEvent;
    currentEvent = 'message';
    dataLines = [];
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (ev === 'stage' && typeof parsed.stage === 'string') {
        options.onProgress?.(parsed.stage);
      } else if (ev === 'citations' && Array.isArray(parsed.citations)) {
        options.onCitations?.(parsed.citations as Citation[]);
      } else if (ev === 'answer') {
        finalAnswer = parsed as unknown as AskResult;
      } else if (ev === 'error' && typeof parsed.code === 'string') {
        streamError = parsed.code;
      }
    } catch {
      // ignore malformed frame
    }
  };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf('\n');
      while (nl !== -1) {
        const line = buffer.slice(0, nl).replace(/\r$/, '');
        buffer = buffer.slice(nl + 1);
        if (line === '') {
          flush();
        } else if (line.startsWith('event:')) {
          currentEvent = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).replace(/^ /, ''));
        }
        nl = buffer.indexOf('\n');
      }
    }
    const tail = decoder.decode();
    if (tail) buffer += tail;
    if (buffer.trim()) {
      for (const line of buffer.split('\n')) {
        const clean = line.replace(/\r$/, '');
        if (clean.startsWith('event:')) currentEvent = clean.slice(6).trim();
        else if (clean.startsWith('data:')) dataLines.push(clean.slice(5).replace(/^ /, ''));
      }
    }
    flush();
  } finally {
    reader.releaseLock();
  }

  if (streamError) {
    throw new Error(streamError);
  }
  if (!finalAnswer) {
    throw new Error('Assistant stream ended without final answer');
  }
  return finalAnswer;
}

export async function ask(
  question: string,
  source: Source | undefined,
  signal: AbortSignal,
  options: AskOptions = {},
): Promise<
  Pick<
    Message,
    | 'text'
    | 'citations'
    | 'generation'
    | 'choices'
    | 'workspaceSnapshot'
    | 'actionProposal'
    | 'actionProposals'
    | 'proposalWarnings'
    | 'followUpPrompt'
    | 'practiceDrill'
    | 'activeSkill'
    | 'detectedLanguage'
    | 'suggestedMemory'
    | 'autoSavedMemory'
    | 'retry'
  >
> {
  const reqId =
    options.idempotencyKey ??
    (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : undefined);
  const timeZone =
    options.timeZone?.trim() ||
    (typeof Intl !== 'undefined'
      ? Intl.DateTimeFormat().resolvedOptions().timeZone
      : undefined);

  const input: AskInput = {
    question,
    mode: 'auto',
    ...(options.skillOverride && options.skillOverride !== 'auto'
      ? { skillOverride: options.skillOverride }
      : {}),
    ...(options.history && options.history.length > 0 ? { history: [...options.history] } : {}),
    ...(timeZone ? { timeZone } : {}),
    ...(reqId ? { clientRequestId: reqId } : {}),
  };
  if (source?.kind === 'chapter') input.chapterId = source.id;
  if (source?.kind === 'document') input.documentId = source.id;

  const response = await fetch('/api/assistant/ask', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(options.stream ? { Accept: 'text/event-stream' } : {}),
      ...(reqId ? { 'Idempotency-Key': reqId } : {}),
    },
    body: JSON.stringify(input),
    signal,
    cache: 'no-store',
  });
  if (response.status === 401) return { text: 'Your session expired. Sign in again.' };
  if (response.status === 429) return { text: 'Too many questions. Wait a moment and try again.', retry: true };
  if (!response.ok) throw new Error('Assistant unavailable');
  const contentType = response.headers.get('content-type') ?? '';
  const result: AskResult =
    contentType.includes('text/event-stream') && response.body
      ? await readAskSseResult(response.body, options)
      : await response.json();

  if (result.status === 'chat') {
    return {
      text: result.reply,
      detectedLanguage: result.detectedLanguage,
      suggestedMemory: result.suggestedMemory,
      autoSavedMemory: result.autoSavedMemory,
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
    };
  }
  if (result.status === 'evidence') {
    const discovered = result.autoDiscovered && result.discoveredDocuments?.length === 1
      ? result.discoveredDocuments[0].title
      : null;
    return {
      text: discovered ? `Found matching passages in «${discovered}»` : 'Matching passages from your course',
      citations: result.citations,
      generation: result.generation,
      activeSkill: result.activeSkill,
      detectedLanguage: result.detectedLanguage,
      suggestedMemory: result.suggestedMemory,
      autoSavedMemory: result.autoSavedMemory,
    };
  }
  if (result.status === 'choose_document') {
    return {
      text: 'Multiple documents matched — which one did you mean?',
      choices: result.documents,
      detectedLanguage: result.detectedLanguage,
    };
  }
  if (!Object.hasOwn(statusText, result.status)) throw new Error('Unknown assistant response');
  return {
    text: statusText[result.status],
    detectedLanguage: result.detectedLanguage,
    suggestedMemory: result.suggestedMemory,
    autoSavedMemory: result.autoSavedMemory,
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
