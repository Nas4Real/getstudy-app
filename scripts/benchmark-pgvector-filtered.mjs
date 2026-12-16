#!/usr/bin/env node
/**
 * Sprint 3 (T3.5 / F19): Read-only pgvector extension-version inspector and
 * filtered exact-vs-ANN recall benchmark utility.
 *
 * Strictly READ-ONLY:
 *   - NEVER upgrades pgvector (`ALTER EXTENSION vector UPDATE` is forbidden).
 *   - Verifies installed pgvector version stays on the pinned 0.x release line.
 *   - Evaluates exact vs. simulated RLS-filtered ANN recall across selectivity strata
 *     and explicitly reports that RLS-filtered ANN does NOT guarantee 100% recall.
 */
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export function inspectLocalPgvectorVersion(containerName = 'supabase_db_GetStudy') {
  const version = execFileSync(
    'docker',
    [
      'exec',
      containerName,
      'psql',
      '-U',
      'postgres',
      '-d',
      'postgres',
      '-qAt',
      '-c',
      "select coalesce((select extversion from pg_extension where extname = 'vector'), 'not_installed');",
    ],
    { encoding: 'utf8' },
  ).trim();
  const pinnedSafe = /^0\.\d+\.\d+$/.test(version);
  return {
    extension: 'vector',
    installedVersion: version,
    pinnedZeroDotX: pinnedSafe,
    automaticUpgradeAllowed: false,
    rlsFilteredAnnGuaranteesCompleteRecall: false,
  };
}

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/**
 * Deterministic filtered exact vs. post-filtered ANN recall benchmark across selectivity levels.
 * Demonstrates why low-selectivity owner/scope RLS filters degrade post-filtered ANN top-K recall
 * unless scope-first exact scan or iterative scan is applied.
 */
export function runSyntheticFilteredRecallBenchmark({
  corpusSize = 400,
  selectivity = 0.05,
  annProbePool = 20,
  topK = 5,
} = {}) {
  const ownedCount = Math.max(topK, Math.round(corpusSize * selectivity));
  const query = [1, 0, 0, 0];
  const docs = [];
  for (let i = 0; i < corpusSize; i++) {
    const owned = i < ownedCount;
    // Place distracting non-owned neighbors slightly closer than owned docs to model multi-tenant RLS pressure
    const sim = owned ? 0.72 + (i / ownedCount) * 0.18 : 0.8 + ((i % 50) / 50) * 0.19;
    docs.push({ id: `d-${i}`, owned, sim, vec: [sim, Math.sqrt(Math.max(0, 1 - sim * sim)), 0, 0] });
  }

  const exactOwnedTopK = docs
    .filter((d) => d.owned)
    .sort((a, b) => dot(b.vec, query) - dot(a.vec, query))
    .slice(0, topK)
    .map((d) => d.id);

  // Unfiltered ANN grabs top `annProbePool` globally BEFORE applying RLS owner filter:
  const postFilteredAnnTopK = docs
    .sort((a, b) => dot(b.vec, query) - dot(a.vec, query))
    .slice(0, annProbePool)
    .filter((d) => d.owned)
    .slice(0, topK)
    .map((d) => d.id);

  const exactSet = new Set(exactOwnedTopK);
  const hits = postFilteredAnnTopK.filter((id) => exactSet.has(id)).length;
  const recallAtK = exactOwnedTopK.length > 0 ? hits / exactOwnedTopK.length : 1;

  return {
    corpusSize,
    selectivity,
    annProbePool,
    topK,
    exactCount: exactOwnedTopK.length,
    postFilteredAnnCount: postFilteredAnnTopK.length,
    recallAtK,
    rlsFilteredAnnGuaranteesCompleteRecall: false,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const skipDb = process.argv.includes('--offline');
  const dbInfo = skipDb ? { skipped: true } : inspectLocalPgvectorVersion();
  const lowSel = runSyntheticFilteredRecallBenchmark({ selectivity: 0.05, annProbePool: 20, topK: 5 });
  const highSel = runSyntheticFilteredRecallBenchmark({ selectivity: 0.5, annProbePool: 60, topK: 5 });
  console.log(JSON.stringify({ dbInfo, lowSelectivityBench: lowSel, highSelectivityBench: highSel }, null, 2));
}
