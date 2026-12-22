import { SubjectsPanel } from '@/components/workspace/SubjectsPanel';
import type { InitialCurriculumOverview } from '@/components/subjects/SubjectsView';
import { readCurriculumSummaries } from '@/lib/workspace/curriculum';
import { getWorkspaceBootstrap } from '@/lib/workspace/requireWorkspaceUser';
import { readWorkspaceQuery, type WorkspaceRouteProps } from '@/lib/workspace/routeQuery';

const DEFAULT_FILTERS = { search: '', level: 'all', difficulty: 'all' };
const DEFAULT_FILTER_KEY = JSON.stringify(DEFAULT_FILTERS);

export default async function SubjectsPage({ searchParams }: WorkspaceRouteProps) {
  const [{ client, subjects }, param] = await Promise.all([
    getWorkspaceBootstrap(),
    readWorkspaceQuery(searchParams),
  ]);
  const startNewSubject = param('new') === '1';
  const hasUrlFilters = Boolean(
    param('q') || param('search') || param('level') || param('difficulty') || param('diff'),
  );

  let initialOverview: InitialCurriculumOverview | undefined;
  if (!hasUrlFilters && subjects) {
    try {
      const ids = subjects.map((s) => s.id);
      const summaries = ids.length > 0 ? await readCurriculumSummaries(client, ids, DEFAULT_FILTERS) : new Map();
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
