import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@backend/database.types';

type Client = SupabaseClient<Database>;
type Passage = Database['public']['Functions']['search_chapter_document_passages']['Returns'][number];

export type AskInput = {
  question: string;
  chapterId?: string;
  documentId?: string;
  documentName?: string;
  generate?: boolean;
};

type Scope = { documentId: string } | { chapterId: string };
type DocumentChoice = { documentId: string; title: string; fileName: string };
export type Citation = {
  documentId: string;
  title: string;
  page: number;
  passageNumber: number;
  excerpt: string;
  mimeType: string;
  extractionMethod: string;
};

export type AskResult =
  | { status: 'needs_scope' | 'not_found' | 'not_indexed' | 'indexing' | 'index_failed' | 'no_evidence' }
  | { status: 'choose_document'; documents: DocumentChoice[] }
  | { status: 'evidence'; citations: Citation[] };

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const namedReference = /\b(?:document|fichier|pdf|file|dans|in)\s+(?:(?:intitulée?|nommée?|called|named)\s+)?(?:«([^«»]+)»|“([^“”]+)”|"([^"]+)")/iu;
const exerciseReference = /\b(exercice|exercise)\s+(?:(?:n[°ºo]\.?|numéro|number)\s*|#\s*)?(\d{1,8}(?:\.\d{1,8}){0,2}\p{L}{0,3})(?![\p{L}\p{M}\p{N}]|\.\d)/iu;
const stopWords = new Set(('a à ai au aux avec ce ces cet cette comment dans de des du d elle est et il ils je l la le les leur lui ' +
  'me nous on où ou par pour qu que quel quelle quelles quels qui quoi s sa se ses son sur tu un une vos votre y ' +
  'about an and are as by can do does for from how in is it of on or that the this to was what when where which who with you').split(' '));

export function parseAskInput(value: unknown): AskInput | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  if (typeof body.question !== 'string') return null;
  const question = body.question.trim().normalize('NFC');
  if (!question || [...question].length > 300 || question.includes('\0')) return null;
  const { chapterId, documentId, documentName, generate } = body;
  if (chapterId !== undefined && (typeof chapterId !== 'string' || !uuid.test(chapterId))) return null;
  if (documentId !== undefined && (typeof documentId !== 'string' || !uuid.test(documentId))) return null;
  if (documentName !== undefined && typeof documentName !== 'string') return null;
  if (generate !== undefined && typeof generate !== 'boolean') return null;
  const name = documentName?.trim().normalize('NFC');
  if (name !== undefined && (!name || [...name].length > 255 || name.includes('\0'))) return null;
  return { question, chapterId, documentId, documentName: name, generate };
}

function searchTerms(question: string, exercise: RegExpExecArray | null) {
  if (exercise) {
    const [, word, label] = exercise;
    const markers = ['', ' n', ' no', ' numéro', ' number'];
    return markers.map((marker) => `"${word}${marker} ${label}"`).join(' OR ');
  }
  const words = new Set(question.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []);
  const terms = [...words].filter((word) => !stopWords.has(word) && word.length <= 24).slice(0, 10);
  return terms.map((term) => `"${term}"`).join(' OR ');
}

async function resolveScope(client: Client, { documentId, chapterId }: AskInput, name?: string): Promise<Scope | AskResult> {
  if (documentId) {
    if (chapterId) {
      const { data: link } = await client.from('chapter_documents').select('document_id')
        .eq('chapter_id', chapterId).eq('document_id', documentId).maybeSingle().throwOnError();
      if (!link) return { status: 'not_found' };
    }
    if (name) {
      const { data: matches } = await client.rpc('find_assistant_documents', { p_name: name, p_chapter_id: chapterId }).throwOnError();
      if (!matches.some(row => row.document_id === documentId.toLowerCase())) return { status: 'not_found' };
    }
    const { data } = await client.from('library_documents').select('id').eq('id', documentId).maybeSingle().throwOnError();
    return data ? { documentId } : { status: 'not_found' };
  }
  if (name) {
    const { data: matches } = await client.rpc('find_assistant_documents', { p_name: name, p_chapter_id: chapterId }).throwOnError();
    const choices = chapterId ? matches.filter((match) => match.in_chapter) : matches;
    if (!choices.length) return { status: 'not_found' };
    if (choices.length === 1) return { documentId: choices[0].document_id };
    return {
      status: 'choose_document',
      documents: choices.map(({ document_id, title, file_name }) => ({ documentId: document_id, title, fileName: file_name })),
    };
  }
  if (!chapterId) return { status: 'needs_scope' };
  const { data } = await client.from('chapters').select('id').eq('id', chapterId).maybeSingle().throwOnError();
  return data ? { chapterId } : { status: 'not_found' };
}

export async function retrieveAssistantEvidence(
  client: Client, input: AskInput, embed?: (question: string) => Promise<string | undefined>,
): Promise<AskResult> {
  const reference = namedReference.exec(input.question);
  const namedInQuestion = (reference?.[1] ?? reference?.[2] ?? reference?.[3])?.trim();
  const scope = await resolveScope(client, input, input.documentName ?? namedInQuestion);
  if ('status' in scope) return scope;

  const question = reference ? input.question.replace(reference[0], ' ') : input.question;
  const exercise = exerciseReference.exec(question);
  const terms = searchTerms(question, exercise);
  const embedding = !exercise && terms && embed ? await embed(question.trim()) : undefined;
  const query = { p_query: terms, p_limit: exercise ? 20 : 10 };
  let passages: Passage[];
  if ('documentId' in scope) {
    const params = { ...query, p_document_id: scope.documentId };
    const result = embedding
      ? await client.rpc('search_assistant_document_hybrid', { ...params, p_embedding: embedding }).throwOnError()
      : await client.rpc('search_assistant_document', params).throwOnError();
    passages = result.data;
  } else {
    const { data } = await client.rpc('search_chapter_document_passages', {
      ...query, p_chapter_id: scope.chapterId, p_embedding: embedding,
    }).throwOnError();
    passages = data;
  }
  if (exercise) {
    const label = exercise[2].toLowerCase();
    // Postgres can tokenize a compound label as its numeric prefix plus a suffix.
    const references = new RegExp(exerciseReference, 'giu');
    passages = passages.filter(({ passage }) => {
      for (const match of passage.matchAll(references)) {
        if (match[2].toLowerCase() === label) return true;
      }
      return false;
    }).slice(0, 10);
  }

  if (passages.length) {
    return {
      status: 'evidence',
      citations: passages.map((row) => ({
        documentId: row.document_id, title: row.title, page: row.page_number, passageNumber: row.passage_number,
        excerpt: row.passage, mimeType: row.mime_type, extractionMethod: row.extraction_method,
      })),
    };
  }
  if ('documentId' in scope) {
    const { data: status } = await client.rpc('get_assistant_index_status', { p_document_id: scope.documentId }).throwOnError();
    if (status !== 'ready') return { status };
  }
  return { status: 'no_evidence' };
}
