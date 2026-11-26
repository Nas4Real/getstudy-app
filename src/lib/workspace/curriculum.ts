import type { Database } from '@backend/database.types';
import { check, toChapter, type Client, type SubjectRow } from './data';

export interface CurriculumFilters {
  search: string;
  level: string;
  difficulty: string;
}

type SubjectSummary = Database['public']['Functions']['get_curriculum_subjects']['Returns'][number];
export const curriculumPageSize = 25;
const batchSize = 500;

export async function readWorkspaceSubjects(client: Client) {
  const subjects: SubjectRow[] = [];
  for (;;) {
    const query = client.from('subjects').select('*').order('name').order('id').limit(batchSize);
    const after = subjects.at(-1);
    if (after) {
      // PostgREST quotes filter values containing commas, quotes, parentheses or backslashes.
      const name = '"' + after.name.replace(/["\\]/g, '\\$&') + '"';
      query.or('name.gt.' + name + ',and(name.eq.' + name + ',id.gt.' + after.id + ')');
    }
    const page = check(await query) ?? [];
    subjects.push(...page);
    if (page.length < batchSize) return subjects;
  }
}

export async function readCurriculumSummaries(client: Client, subjectIds: string[], filters: CurriculumFilters) {
  const summaries = new Map<string, SubjectSummary>();
  for (let start = 0; start < subjectIds.length; start += batchSize) {
    const rows = check(await client.rpc('get_curriculum_subjects', {
      p_subject_ids: subjectIds.slice(start, start + batchSize),
      p_search: filters.search,
      p_level: filters.level,
      p_difficulty: filters.difficulty.toLowerCase(),
    })) ?? [];
    for (const row of rows) summaries.set(row.subject_id, row);
  }
  return summaries;
}

export async function readSubjectChapters(client: Client, subjectId: string, filters: CurriculumFilters, page: number) {
  const rows = check(await client.rpc('list_curriculum_chapters', {
    p_subject_id: subjectId,
    p_search: filters.search,
    p_level: filters.level,
    p_difficulty: filters.difficulty.toLowerCase(),
    p_offset: page * curriculumPageSize,
    p_limit: curriculumPageSize + 1,
  })) ?? [];
  return { chapters: rows.slice(0, curriculumPageSize).map(toChapter), hasNext: rows.length > curriculumPageSize };
}

export function masteryPercent(total: number, mastered: number, intermediate: number, beginner: number) {
  return total ? Math.round((100 * mastered + 70 * intermediate + 35 * beginner) / total) : 0;
}
