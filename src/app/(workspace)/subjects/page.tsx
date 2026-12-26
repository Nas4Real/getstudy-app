import { SubjectsPanel } from '@/components/workspace/SubjectsPanel';
import type { InitialCurriculumOverview } from '@/components/subjects/SubjectsView';
import {
  aggregateDefaultCurriculumSummaries,
  CHAPTER_SUMMARY_FAST_PATH_LIMIT,
  readChapterSummaryRowsFast,
  readCurriculumSummaries,
} from '@/lib/workspace/curriculum';
import {
  getAuthenticatedWorkspaceContext,
  getWorkspaceBootstrap,
} from '@/lib/workspace/requireWorkspaceUser';
import { readWorkspaceQuery, type WorkspaceRouteProps } from '@/lib/workspace/routeQuery';

const DEFAULT_FILTERS = { search: '', level: 'all', difficulty: 'all' };
const DEFAULT_FILTER_KEY = JSON.stringify(DEFAULT_FILTERS);

export default async function SubjectsPage({ searchParams }: WorkspaceRouteProps) {
  const [{ client }, param] = await Promise.all([
    getAuthenticatedWorkspaceContext(),
    readWorkspaceQuery(searchParams),
  ]);
  const startNewSubject = param('new') === '1';
  const hasUrlFilters = Boolean(
    param('q') || param('search') || param('level') || param('difficulty') || param('diff'),
  );

  // Run workspace bootstrap and lightweight chapter summary rows in parallel (eliminates sequential RTT).
  const [{ subjects }, fastChapterRows] = await Promise.all([
    getWorkspaceBootstrap(),
    hasUrlFilters ? Promise.resolve(null) : readChapterSummaryRowsFast(client).catch(() => null),
  ]);

  let initialOverview: InitialCurriculumOverview | undefined;
  if (!hasUrlFilters && subjects) {
    try {
      const ids = subjects.map((s) => s.id);
      let summaries;
      if (ids.length === 0) {
        summaries = new Map();
      } else if (fastChapterRows !== null && fastChapterRows.length < CHAPTER_SUMMARY_FAST_PATH_LIMIT) {
        summaries = aggregateDefaultCurriculumSummaries(ids, fastChapterRows);
      } else {
        // Power-user scale fallback (>= CHAPTER_SUMMARY_FAST_PATH_LIMIT chapters): delegate aggregation to Postgres RPC.
        summaries = await readCurriculumSummaries(client, ids, DEFAULT_FILTERS);
      }
      initialOverview = {
        filterKey: DEFAULT_FILTER_KEY,
        subjectIdsKey: ids.join(','),
        entries: [...summaries.entries()],
      };
    } catch {
      initialOverview = undefined;
    }
  }

  return (
    <SubjectsPanel
      key={startNewSubject ? 'new-subject' : 'subjects'}
      startNewSubject={startNewSubject}
      initialOverview={initialOverview}
    />
  );
}
