import type { Tables } from '@backend/database.types';
import type { FlashcardItem, FlashcardMastery, StudyFilterOptions } from '@/types';
import {
  mapDeckSummary,
  type FlashcardDeckSummaryResult,
} from '@/components/flashcards/summarizeDecks';
import { check, type Client, type SubjectRow } from './data';

export { mapDeckSummary, type FlashcardDeckSummaryResult };

export type FlashcardRow = Tables<'flashcards'>;

export const GENERAL_DECK_ID = 'general';
export const GENERAL_DECK_NAME = 'General';
export const GENERAL_DECK_COLOR = '#38bdf8';
export const FLASHCARD_PAGE_SIZE = 50;
export const STUDY_SESSION_LIMIT = 200;

export interface FlashcardCursor {
  readonly createdAt: string;
  readonly id: string;
}

export interface FlashcardPageFilters {
  readonly deckId?: string | null;
  readonly reviewFilter?: 'all' | 'due' | 'scheduled';
  readonly masteryFilter?: 'all' | FlashcardMastery;
  readonly hideMastered?: boolean;
  readonly search?: string;
}

export interface FlashcardPageResult {
  readonly rows: FlashcardRow[];
  readonly hasMore: boolean;
  readonly nextCursor: FlashcardCursor | null;
}

const batchSize = 500;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface FlashcardDraftInput {
  deckId: string;
  front: string;
  back: string;
  formula?: string;
  tags?: string[];
  chapterNumber?: number;
}

export function normalizeFlashcardTags(tags?: string[]): string[] {
  if (!Array.isArray(tags)) return ['Active Recall'];
  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const raw of tags) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    cleaned.push(trimmed.slice(0, 64));
    if (cleaned.length >= 12) break;
  }
  return cleaned.length > 0 ? cleaned : ['Active Recall'];
}

function toSubjectId(deckId: string): string | null {
  if (!deckId || deckId === GENERAL_DECK_ID) return null;
  if (!UUID_RE.test(deckId)) {
    throw new Error('Selected subject is invalid.');
  }
  return deckId;
}

function toMastery(value: string): FlashcardMastery {
  if (value === 'learning' || value === 'review' || value === 'mastered') return value;
  return 'new';
}

export function toFlashcardItem(
  row: FlashcardRow,
  subjects: ReadonlyMap<string, SubjectRow>,
  today: string,
): FlashcardItem {
  const subject = row.subject_id
    ? subjects.get(row.subject_id)
    : undefined;
  const due = row.next_review_date <= today;
  return {
    id: row.id,
    deckId: subject?.id ?? GENERAL_DECK_ID,
    subject: subject?.name ?? GENERAL_DECK_NAME,
    subjectColor: subject?.color ?? GENERAL_DECK_COLOR,
    chapterNumber: row.chapter_number ?? undefined,
    front: row.front,
    back: row.back,
    formula: row.formula ?? undefined,
    mastery: toMastery(row.mastery),
    nextReviewDate: due ? 'Today' : row.next_review_date,
    reviewCount: row.review_count,
    correctCount: row.correct_count,
    streak: row.streak,
    tags: row.tags.length > 0 ? row.tags : undefined,
    due,
    note: row.note,
  };
}

function splitDeckFilter(deckId?: string | null): { p_subject_id: string | undefined; p_general_only: boolean } {
  if (!deckId) return { p_subject_id: undefined, p_general_only: false };
  if (deckId === GENERAL_DECK_ID) return { p_subject_id: undefined, p_general_only: true };
  if (!UUID_RE.test(deckId)) {
    throw new Error('Selected deck is invalid.');
  }
  return { p_subject_id: deckId, p_general_only: false };
}

export async function readFlashcardDeckSummary(
  client: Client,
  today: string,
  subjectsById: ReadonlyMap<string, SubjectRow>,
): Promise<FlashcardDeckSummaryResult> {
  const data = check(await client.rpc('get_flashcard_deck_summary', { p_today: today }));
  return mapDeckSummary(data, subjectsById);
}

export async function readFlashcardsPage(
  client: Client,
  today: string,
  filters: FlashcardPageFilters = {},
  cursor: FlashcardCursor | null = null,
  limit: number = FLASHCARD_PAGE_SIZE,
): Promise<FlashcardPageResult> {
  const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
  const { p_subject_id, p_general_only } = splitDeckFilter(filters.deckId);
  const search = filters.search?.trim().slice(0, 200) || undefined;
  const raw =
    check(
      await client.rpc('list_flashcards_page', {
        p_today: today,
        p_subject_id,
        p_general_only,
        p_review_filter: filters.reviewFilter ?? 'all',
        p_mastery_filter: filters.masteryFilter ?? 'all',
        p_hide_mastered: Boolean(filters.hideMastered),
        p_search: search,
        p_cursor_created_at: cursor?.createdAt,
        p_cursor_id: cursor?.id,
        p_limit: safeLimit,
      }),
    ) ?? [];
  const hasMore = raw.length > safeLimit;
  const rows = hasMore ? raw.slice(0, safeLimit) : raw;
  const last = rows.at(-1);
  return {
    rows,
    hasMore,
    nextCursor: hasMore && last ? { createdAt: last.created_at, id: last.id } : null,
  };
}

export async function readStudyFlashcards(
  client: Client,
  today: string,
  deckId?: string,
  options?: StudyFilterOptions,
  limit: number = STUDY_SESSION_LIMIT,
): Promise<FlashcardRow[]> {
  const safeLimit = Math.max(1, Math.min(STUDY_SESSION_LIMIT, Math.trunc(limit)));
  const { p_subject_id, p_general_only } = splitDeckFilter(deckId);
  const dueOnly = options?.dueOnly ?? (!deckId && !options?.specificCardId);
  if (options?.specificCardId && !UUID_RE.test(options.specificCardId)) {
    return [];
  }
  const cardId = options?.specificCardId;
  return (
    check(
      await client.rpc('list_study_flashcards', {
        p_today: today,
        p_subject_id,
        p_general_only,
        p_due_only: dueOnly,
        p_formulas_only: Boolean(options?.formulasOnly),
        p_chapter_number: options?.chapterNumber,
        p_card_id: cardId,
        p_limit: safeLimit,
      }),
    ) ?? []
  );
}

export async function readWorkspaceFlashcards(client: Client): Promise<FlashcardRow[]> {
  const cards: FlashcardRow[] = [];
  for (;;) {
    const query = client
      .from('flashcards')
      .select('*')
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(batchSize);
    const after = cards.at(-1);
    if (after) {
      const ts = '"' + after.created_at.replace(/["\\]/g, '\\$&') + '"';
      query.or(`created_at.lt.${ts},and(created_at.eq.${ts},id.lt.${after.id})`);
    }
    const page = check(await query) ?? [];
    cards.push(...page);
    if (page.length < batchSize) return cards;
  }
}

export async function countDueFlashcards(client: Client, today: string): Promise<number> {
  const { count, error } = await client
    .from('flashcards')
    .select('id', { count: 'exact', head: true })
    .lte('next_review_date', today);
  if (error) throw new Error(error.message);
  return count ?? 0;
}

export async function createFlashcard(
  client: Client,
  input: FlashcardDraftInput,
  today: string,
): Promise<FlashcardRow> {
  const front = input.front.trim();
  const back = input.back.trim();
  if (!front || !back) throw new Error('Front and back are required.');
  const formula = input.formula?.trim() || null;
  const row = check(
    await client
      .from('flashcards')
      .insert({
        subject_id: toSubjectId(input.deckId),
        front,
        back,
        formula,
        tags: normalizeFlashcardTags(input.tags),
        chapter_number: input.chapterNumber ?? null,
        next_review_date: today,
      })
      .select('*')
      .single(),
  );
  if (!row) throw new Error('Flashcard could not be saved.');
  return row;
}

export async function updateFlashcard(
  client: Client,
  id: string,
  input: FlashcardDraftInput,
): Promise<FlashcardRow> {
  const front = input.front.trim();
  const back = input.back.trim();
  if (!front || !back) throw new Error('Front and back are required.');
  const formula = input.formula?.trim() || null;
  const row = check(
    await client
      .from('flashcards')
      .update({
        subject_id: toSubjectId(input.deckId),
        front,
        back,
        formula,
        tags: normalizeFlashcardTags(input.tags),
        chapter_number: input.chapterNumber ?? null,
      })
      .eq('id', id)
      .select('*')
      .single(),
  );
  if (!row) throw new Error('Flashcard could not be updated.');
  return row;
}

export async function deleteFlashcard(client: Client, id: string): Promise<void> {
  const row = check(
    await client.from('flashcards').delete().eq('id', id).select('id').maybeSingle(),
  );
  if (!row) throw new Error('Flashcard could not be deleted.');
}

export async function saveFlashcardNote(
  client: Client,
  id: string,
  note: string,
): Promise<FlashcardRow> {
  const row = check(
    await client
      .from('flashcards')
      .update({ note: note.slice(0, 4000) })
      .eq('id', id)
      .select('*')
      .single(),
  );
  if (!row) throw new Error('Study note could not be saved.');
  return row;
}

const reviewBatchLimit = 200;

export async function recordFlashcardReviews(
  client: Client,
  results: Record<string, 'correct' | 'incorrect'>,
  session: { id: string; date: string },
): Promise<FlashcardRow[]> {
  const entries = Object.entries(results);
  if (entries.length === 0) return [];
  const updated: FlashcardRow[] = [];
  for (let i = 0; i < entries.length; i += reviewBatchLimit) {
    const chunk = Object.fromEntries(entries.slice(i, i + reviewBatchLimit));
    const rows = check(
      await client.rpc('record_flashcard_session', {
        p_session_id: session.id,
        p_results: chunk,
        p_today: session.date,
      }),
    );
    if (rows) updated.push(...rows);
  }
  return updated;
}
