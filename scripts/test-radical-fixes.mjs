import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  aggregateDefaultCurriculumSummaries,
  CHAPTER_SUMMARY_FAST_PATH_LIMIT,
} from '../src/lib/workspace/curriculumSummary.ts';
import { formatFormulaAsMath } from '../src/components/flashcards/quizBank.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readRepo(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

test('Slice 2 (F3): aggregateDefaultCurriculumSummaries matches get_curriculum_subjects semantics and stays below PostgREST max_rows', () => {
  // Strictly below Supabase default PostgREST db-max-rows (1000) so truncation always triggers RPC fallback
  assert.ok(
    CHAPTER_SUMMARY_FAST_PATH_LIMIT > 0 && CHAPTER_SUMMARY_FAST_PATH_LIMIT <= 500,
    `Expected fast-path limit <= 500, got ${CHAPTER_SUMMARY_FAST_PATH_LIMIT}`,
  );

  const summaries = aggregateDefaultCurriculumSummaries(
    ['s-math', 's-phys', 's-empty'],
    [
      { subject_id: 's-math', level: 'mastered', difficulty: 'hard', number: 3 },
      { subject_id: 's-math', level: 'intermediate', difficulty: 'hard', number: 1 },
      { subject_id: 's-math', level: 'beginner', difficulty: 'easy', number: 5 },
      { subject_id: 's-math', level: 'beginner', difficulty: null, number: 2 },
      { subject_id: 's-phys', level: 'beginner', difficulty: 'hard', number: 4 },
      { subject_id: 's-orphan', level: 'mastered', difficulty: 'hard', number: 99 },
    ],
  );

  assert.equal(summaries.size, 3);
  assert.equal(summaries.has('s-orphan'), false);

  assert.deepEqual(summaries.get('s-math'), {
    subject_id: 's-math',
    chapter_count: 4,
    mastered_count: 1,
    intermediate_count: 1,
    beginner_count: 2,
    hard_unmastered_count: 1, // mastered + hard is excluded; intermediate + hard is counted
    last_number: 5,
    matching_count: 4,
  });

  assert.deepEqual(summaries.get('s-phys'), {
    subject_id: 's-phys',
    chapter_count: 1,
    mastered_count: 0,
    intermediate_count: 0,
    beginner_count: 1,
    hard_unmastered_count: 1,
    last_number: 4,
    matching_count: 1,
  });

  assert.deepEqual(summaries.get('s-empty'), {
    subject_id: 's-empty',
    chapter_count: 0,
    mastered_count: 0,
    intermediate_count: 0,
    beginner_count: 0,
    hard_unmastered_count: 0,
    last_number: 0,
    matching_count: 0,
  });

  assert.equal(aggregateDefaultCurriculumSummaries([], []).size, 0);

  // Edge case (NB1): all-negative or zero chapter numbers match Postgres coalesce(max(c.number), 0)
  const neg = aggregateDefaultCurriculumSummaries(
    ['s-neg', 's-zero'],
    [
      { subject_id: 's-neg', level: 'beginner', difficulty: 'easy', number: -5 },
      { subject_id: 's-neg', level: 'beginner', difficulty: 'easy', number: -2 },
      { subject_id: 's-zero', level: 'mastered', difficulty: 'hard', number: 0 },
    ],
  );
  assert.equal(neg.get('s-neg')?.last_number, -2);
  assert.equal(neg.get('s-zero')?.last_number, 0);
});

test('Slice 1 (F1): Workspace bootstrap preloads pendingTasks in parallel and hydrates WorkspaceApp on frame 0', () => {
  const reqUser = readRepo('src/lib/workspace/requireWorkspaceUser.ts');
  assert.match(reqUser, /from\('tasks'\)\.select\('id',\s*\{\s*count:\s*'exact',\s*head:\s*true\s*\}\)\.eq\('completed',\s*false\)/);
  assert.match(reqUser, /pendingTasks/);

  const layout = readRepo('src/app/(workspace)/layout.tsx');
  assert.match(layout, /initialPendingTasks=\{initialPendingTasks\}/);

  const workspaceApp = readRepo('src/components/workspace/WorkspaceApp.tsx');
  assert.match(workspaceApp, /initialPendingTasks\?:\s*number/);
  assert.match(workspaceApp, /useState<number \| undefined>\(initialPendingTasks\)/);
});

test('Slice 2 (F3): /subjects SSR runs bootstrap and lightweight chapter rows in parallel with RPC scale fallback', () => {
  const subjectsPage = readRepo('src/app/(workspace)/subjects/page.tsx');
  assert.match(subjectsPage, /Promise\.all\(\[\s*getWorkspaceBootstrap\(\)/s);
  assert.match(subjectsPage, /readChapterSummaryRowsFast\(client\)/);
  assert.match(subjectsPage, /fastChapterRows\.length\s*<\s*CHAPTER_SUMMARY_FAST_PATH_LIMIT/);
  assert.match(subjectsPage, /aggregateDefaultCurriculumSummaries\(ids,\s*fastChapterRows\)/);
  assert.match(subjectsPage, /readCurriculumSummaries\(client,\s*ids,\s*DEFAULT_FILTERS\)/);
});

test('Slice 3 (F4): Sidebar and mobile bottom navigation use semantic Next.js <Link prefetch={false}> with hover/focus prefetch', () => {
  const sidebar = readRepo('src/components/layout/Sidebar.tsx');
  assert.match(sidebar, /import Link from 'next\/link'/);
  assert.match(sidebar, /<Link[\s\S]*?href=\{`\/\$\{id\}`\}[\s\S]*?prefetch=\{false\}/);
  assert.match(sidebar, /onMouseEnter=\{\(\)\s*=>\s*onPrefetchPage\?\.\(id\)\}/);
  assert.match(sidebar, /onFocus=\{\(\)\s*=>\s*onPrefetchPage\?\.\(id\)\}/);

  const workspaceApp = readRepo('src/components/workspace/WorkspaceApp.tsx');
  assert.match(workspaceApp, /import Link from 'next\/link'/);
  assert.match(workspaceApp, /<Link[\s\S]*?href=\{`\/\$\{item\.id\}`\}[\s\S]*?prefetch=\{false\}/);
});

test('Slice 4 (F5): Flashcards table uses memoized content-visibility rows, stable callbacks, deferred search, bounded 16-card window, and safe KaTeX formula formatting', () => {
  // Behavioral checks on shared formatFormulaAsMath
  assert.equal(formatFormulaAsMath(undefined, true), undefined);
  assert.equal(formatFormulaAsMath('   ', true), undefined);
  assert.equal(formatFormulaAsMath('\\frac{1}{R}', true), '$$\\frac{1}{R}$$');
  assert.equal(formatFormulaAsMath('\\frac{1}{R}', false), '$\\frac{1}{R}$');
  assert.equal(formatFormulaAsMath('$E=mc^2$', true), '$E=mc^2$');
  assert.equal(formatFormulaAsMath('$$E=mc^2$$', true), '$$E=mc^2$$');
  assert.equal(formatFormulaAsMath('\\(a+b\\)', true), '\\(a+b\\)');
  assert.equal(formatFormulaAsMath('\\[a+b\\]', true), '\\[a+b\\]');

  const row = readRepo('src/components/flashcards/variants/FlashcardTableRow.tsx');
  assert.match(row, /export const FlashcardTableRow = React\.memo\(/);
  assert.match(row, /contentVisibility:\s*'auto'/);
  assert.match(row, /containIntrinsicSize:\s*'auto 76px'/);
  assert.match(row, /data-testid="flashcard-expanded-formula"/);
  assert.match(row, /formatFormulaAsMath\(card\.formula,\s*true\)/);
  assert.match(row, /<RichMathText\s+text=\{formulaDisplay\}\s*\/>/);

  const tableView = readRepo('src/components/flashcards/variants/TableFlashcardsView.tsx');
  assert.match(tableView, /const INITIAL_VISIBLE_CARDS = 16/);
  assert.match(tableView, /useDeferredValue\(searchQuery\)/);
  assert.match(tableView, /<FlashcardTableRow/);

  const parentView = readRepo('src/components/flashcards/FlashcardsView.tsx');
  assert.match(parentView, /const openEditModal = useCallback\(/);
  assert.match(parentView, /const handleDeleteCard = useCallback\(/);
  assert.match(parentView, /const handleStartStudyClick = useCallback\(/);
  assert.match(parentView, /onStartStudy=\{handleStartStudyClick\}/);
});

test('Slice 5 (F7, F8): /login renders semantic <h1> when inline while preserving modal <h2>, and session-telemetry guards non-prod project mismatch', () => {
  const modal = readRepo('src/components/landing/alula/AlulaAuthModal.tsx');
  assert.match(modal, /const HeadingTag(?::\s*'h1'\s*\|\s*'h2')?\s*=\s*inline \? 'h1' : 'h2'/);
  assert.match(modal, /<HeadingTag\b/);
  assert.match(modal, /role=\{inline \? 'dialog' : undefined\}/);
  assert.match(modal, /aria-modal=\{inline \? 'true' : undefined\}/);

  const telemetry = readRepo('src/app/api/auth/session-telemetry/route.ts');
  assert.match(telemetry, /process\.env\.VERCEL_ENV !== 'production'/);
  assert.match(telemetry, /non_prod_service_key_mismatch/);
  assert.match(telemetry, /skipped:\s*true/);
  assert.match(telemetry, /status:\s*503/);
});
