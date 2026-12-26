export const CHAPTER_SUMMARY_FAST_PATH_LIMIT = 500;

export interface ChapterSummaryInput {
  readonly subject_id: string;
  readonly level: string;
  readonly difficulty: string | null;
  readonly number: number;
}

export interface DefaultSubjectSummary {
  subject_id: string;
  chapter_count: number;
  mastered_count: number;
  intermediate_count: number;
  beginner_count: number;
  hard_unmastered_count: number;
  last_number: number;
  matching_count: number;
}

/**
 * Pure aggregation matching `public.get_curriculum_subjects` for unfiltered default views
 * (`p_search = ''`, `p_level = 'all'`, `p_difficulty = 'all'`).
 * Lets `/subjects` SSR fetch lightweight chapter rows in parallel with `getWorkspaceBootstrap()`
 * instead of blocking sequentially on subject IDs first.
 */
export function aggregateDefaultCurriculumSummaries(
  subjectIds: readonly string[],
  chapters: readonly ChapterSummaryInput[],
): Map<string, DefaultSubjectSummary> {
  const summaries = new Map<string, DefaultSubjectSummary>();
  for (const subjectId of subjectIds) {
    summaries.set(subjectId, {
      subject_id: subjectId,
      chapter_count: 0,
      mastered_count: 0,
      intermediate_count: 0,
      beginner_count: 0,
      hard_unmastered_count: 0,
      last_number: 0,
      matching_count: 0,
    });
  }
  for (const ch of chapters) {
    const row = summaries.get(ch.subject_id);
    if (!row) continue;
    row.chapter_count += 1;
    row.matching_count += 1;
    if (ch.level === 'mastered') row.mastered_count += 1;
    else if (ch.level === 'intermediate') row.intermediate_count += 1;
    else if (ch.level === 'beginner') row.beginner_count += 1;
    if (ch.difficulty === 'hard' && ch.level != null && ch.level !== 'mastered') {
      row.hard_unmastered_count += 1;
    }
    if (row.chapter_count === 1 || ch.number > row.last_number) {
      row.last_number = ch.number;
    }
  }
  return summaries;
}
