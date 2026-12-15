import type { AskInput, AskResult, Citation } from '@/lib/workspace/assistant';
import { browserSupabase } from '@/lib/supabase/client';
import { downloadDocument } from '@/lib/workspace/documents';
import type { Message, Source } from './ChatProvider';

const statusText = {
  needs_scope: 'I couldn’t match an indexed document automatically. Choose a document or chapter with the paperclip, or name one in quotes, e.g. dans «Algèbre».',
  not_found: 'I couldn’t find that source. Check the title or choose another document.',
  not_indexed: 'This document has not been indexed yet. Choose an indexed course document.',
  indexing: 'This document is still being indexed. Try again shortly.',
  index_failed: 'Indexing failed for this document. Check the file in Documents.',
  no_evidence: 'No matching passages found. Try a keyword from your course or an exercise number.',
};

export async function ask(
  question: string,
  source: Source | undefined,
  signal: AbortSignal,
  generate = false,
  idempotencyKey?: string,
): Promise<Pick<Message, 'text' | 'citations' | 'generation' | 'choices' | 'retry'>> {
  const reqId =
    idempotencyKey ??
    (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : undefined);
  const input: AskInput = { question, generate, ...(reqId ? { clientRequestId: reqId } : {}) };
  if (source?.kind === 'chapter') input.chapterId = source.id;
  if (source?.kind === 'document') input.documentId = source.id;
  const response = await fetch('/api/assistant/ask', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(reqId ? { 'Idempotency-Key': reqId } : {}),
    },
    body: JSON.stringify(input),
    signal,
    cache: 'no-store',
  });
  if (response.status === 401) return { text: 'Your session expired. Sign in again.' };
  if (response.status === 429) return { text: 'Too many questions. Wait a moment and try again.', retry: true };
  if (!response.ok) throw new Error('Search unavailable');
  const result: AskResult = await response.json();
  if (result.status === 'chat') {
    return { text: result.reply };
  }
  if (result.status === 'evidence') {
    const discovered = result.autoDiscovered && result.discoveredDocuments?.length === 1
      ? result.discoveredDocuments[0].title
      : null;
    return {
      text: discovered ? `Found matching passages in «${discovered}»` : 'Matching passages from your course',
      citations: result.citations,
      generation: result.generation,
    };
  }
  if (result.status === 'choose_document') return { text: 'Multiple documents matched — which one did you mean?', choices: result.documents };
  if (!Object.hasOwn(statusText, result.status)) throw new Error('Unknown search response');
  return { text: statusText[result.status], retry: result.status === 'indexing' || result.status === 'needs_scope' || result.status === 'not_indexed' };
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
