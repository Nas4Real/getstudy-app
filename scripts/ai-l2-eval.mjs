import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { localEngine } from './ai-fixture-parser.mjs';

const VALID_CATEGORIES = new Set([
  'identifier_exact',
  'identifier_ambiguous',
  'french_lexical',
  'natural_phrasing',
  'formula_unit',
  'negative_distractor',
]);

const VALID_OUTCOMES = new Set(['excerpts', 'no_evidence', 'clarify']);

function round4(value) {
  return Math.round(value * 10000) / 10000;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}

export function corpusSha256(corpus) {
  return createHash('sha256').update(canonicalJson(corpus)).digest('hex');
}

export function validateCorpus(corpus) {
  if (!corpus || typeof corpus !== 'object' || Array.isArray(corpus)) {
    throw new Error('corpus must be an object');
  }
  if (corpus.provenance !== 'synthetic_dev_only_not_release_certification') {
    throw new Error('corpus provenance must be synthetic_dev_only_not_release_certification');
  }
  if (corpus.split !== 'dev_synthetic') {
    throw new Error('corpus split must be dev_synthetic');
  }
  if (corpus.locked_holdout !== false) {
    throw new Error('locked_holdout must be false for development evaluation');
  }
  if (!Array.isArray(corpus.courses) || corpus.courses.length === 0) {
    throw new Error('corpus must define at least one course');
  }

  const coursePages = new Map();
  for (const course of corpus.courses) {
    if (!course || typeof course.id !== 'string' || !course.id.trim()) {
      throw new Error('course id missing');
    }
    if (coursePages.has(course.id)) {
      throw new Error('duplicate course id: ' + course.id);
    }
    if (!Array.isArray(course.pages) || course.pages.length === 0) {
      throw new Error('course has no pages: ' + course.id);
    }
    const pageSet = new Set();
    for (let i = 0; i < course.pages.length; i += 1) {
      const p = course.pages[i];
      if (!p || !Number.isSafeInteger(p.page) || p.page !== i + 1) {
        throw new Error(`course ${course.id} page numbering must be sequential starting at 1`);
      }
      if (typeof p.text !== 'string' || !p.text.trim()) {
        throw new Error(`course ${course.id} page ${p.page} text missing`);
      }
      pageSet.add(p.page);
    }
    coursePages.set(course.id, pageSet);
  }

  if (!Array.isArray(corpus.queries) || corpus.queries.length === 0) {
    throw new Error('corpus must define at least one query');
  }
  const seenQueries = new Set();
  for (const q of corpus.queries) {
    if (!q || typeof q.id !== 'string' || !q.id.trim()) {
      throw new Error('query id missing');
    }
    if (seenQueries.has(q.id)) {
      throw new Error('duplicate query id: ' + q.id);
    }
    seenQueries.add(q.id);
    const pages = coursePages.get(q.courseId);
    if (!pages) {
      throw new Error(`query ${q.id} references unknown course ${q.courseId}`);
    }
    if (!VALID_CATEGORIES.has(q.category)) {
      throw new Error(`query ${q.id} has invalid category ${q.category}`);
    }
    if (!VALID_OUTCOMES.has(q.expectedOutcome)) {
      throw new Error(`query ${q.id} has invalid expectedOutcome ${q.expectedOutcome}`);
    }
    if (q.category === 'negative_distractor' && q.expectedOutcome !== 'no_evidence') {
      throw new Error(`query ${q.id} category negative_distractor must expect no_evidence`);
    }
    if (q.category === 'identifier_ambiguous' && q.expectedOutcome !== 'clarify') {
      throw new Error(`query ${q.id} category identifier_ambiguous must expect clarify`);
    }
    if (
      ['identifier_exact', 'french_lexical', 'natural_phrasing', 'formula_unit'].includes(q.category) &&
      q.expectedOutcome !== 'excerpts'
    ) {
      throw new Error(`query ${q.id} category ${q.category} must expect excerpts`);
    }
    if (typeof q.question !== 'string' || !q.question.trim()) {
      throw new Error(`query ${q.id} question missing`);
    }
    if (!Array.isArray(q.expectedPages)) {
      throw new Error(`query ${q.id} expectedPages must be an array`);
    }
    if (q.expectedOutcome === 'excerpts') {
      if (q.expectedPages.length === 0) {
        throw new Error(`query ${q.id} expects excerpts so expectedPages cannot be empty`);
      }
      const seenExpected = new Set();
      for (const pageNum of q.expectedPages) {
        if (!pages.has(pageNum)) {
          throw new Error(`query ${q.id} references invalid page ${pageNum} for course ${q.courseId}`);
        }
        if (seenExpected.has(pageNum)) {
          throw new Error(`query ${q.id} has duplicate page ${pageNum} in expectedPages`);
        }
        seenExpected.add(pageNum);
      }
    } else if (q.expectedPages.length !== 0) {
      throw new Error(`query ${q.id} expects ${q.expectedOutcome} so expectedPages must be empty`);
    }
  }
  return true;
}

function dedupeRankedPages(pages, k) {
  const seen = new Set();
  const out = [];
  for (const page of pages || []) {
    if (!Number.isSafeInteger(page) || seen.has(page)) continue;
    seen.add(page);
    out.push(page);
    if (out.length >= k) break;
  }
  return out;
}

function computeNdcg(rankedPages, expectedSet, k) {
  const top = rankedPages.slice(0, k);
  let dcg = 0;
  for (let i = 0; i < top.length; i += 1) {
    if (expectedSet.has(top[i])) {
      dcg += 1 / Math.log2(i + 2);
    }
  }
  const idealCount = Math.min(expectedSet.size, k);
  let idcg = 0;
  for (let i = 0; i < idealCount; i += 1) {
    idcg += 1 / Math.log2(i + 2);
  }
  return idcg === 0 ? 0 : dcg / idcg;
}

export function scoreRetrievalRun(corpus, rawResults, k = 6) {
  validateCorpus(corpus);
  if (!Array.isArray(rawResults)) {
    throw new Error('rawResults must be an array');
  }
  if (!Number.isSafeInteger(k) || k < 1) throw new Error('invalid cutoff');
  const byId = new Map();
  for (const item of rawResults) {
    if (!item || typeof item.id !== 'string') throw new Error('result missing id');
    if (byId.has(item.id)) throw new Error('duplicate result id: ' + item.id);
    if (!VALID_OUTCOMES.has(item.outcome)) throw new Error('invalid outcome: ' + item.id);
    if (!Array.isArray(item.pages) || item.pages.some(page => !Number.isSafeInteger(page) || page < 1)) {
      throw new Error('invalid ranked pages: ' + item.id);
    }
    byId.set(item.id, item);
  }

  if (byId.size > corpus.queries.length) throw new Error('unexpected result id');
  let exactIdentifierConfusions = 0;
  let wrongPageCount = 0;
  let wrongTopPageCount = 0;
  let unexpectedPageCount = 0;
  let missingEvidenceCount = 0;
  let negativeFalsePositiveCount = 0;
  let negativeTotal = 0;
  let ambiguousCorrect = 0;
  let ambiguousTotal = 0;
  let answerableTotal = 0;
  let answerablePassed = 0;

  const courseBuckets = new Map();
  const categoryBuckets = new Map();
  const failures = [];

  for (const q of corpus.queries) {
    const res = byId.get(q.id);
    if (!res) throw new Error('missing result for query: ' + q.id);
    const ranked = dedupeRankedPages(res.pages, k);
    const outcome = res.outcome;

    if (!categoryBuckets.has(q.category)) {
      categoryBuckets.set(q.category, { total: 0, passed: 0, failures: 0 });
    }
    const cat = categoryBuckets.get(q.category);
    cat.total += 1;

    if (q.expectedOutcome === 'excerpts') {
      answerableTotal += 1;
      const expectedSet = new Set(q.expectedPages);
      const effectiveRanked = outcome === 'excerpts' ? ranked : [];
      const matchedCount = effectiveRanked.filter(p => expectedSet.has(p)).length;
      const recall = matchedCount / expectedSet.size;
      const firstRankIdx = effectiveRanked.findIndex(p => expectedSet.has(p));
      const rr = firstRankIdx === -1 ? 0 : 1 / (firstRankIdx + 1);
      const ndcg = computeNdcg(effectiveRanked, expectedSet, k);

      if (!courseBuckets.has(q.courseId)) {
        courseBuckets.set(q.courseId, { count: 0, recallSum: 0, mrrSum: 0, ndcgSum: 0 });
      }
      const bucket = courseBuckets.get(q.courseId);
      bucket.count += 1;
      bucket.recallSum += recall;
      bucket.mrrSum += rr;
      bucket.ndcgSum += ndcg;

      const hasWrongTop = effectiveRanked.length > 0 && !expectedSet.has(effectiveRanked[0]);
      const isIdentifierConfusion =
        q.category === 'identifier_exact' &&
        (hasWrongTop || effectiveRanked.some(p => !expectedSet.has(p)));

      if (isIdentifierConfusion) exactIdentifierConfusions += 1;

      const reasons = [];
      if (outcome !== 'excerpts' || effectiveRanked.length === 0) {
        missingEvidenceCount += 1;
        reasons.push(`missing_evidence (outcome=${outcome})`);
      } else {
        if (hasWrongTop) wrongTopPageCount += 1;
        if (matchedCount < effectiveRanked.length) {
          unexpectedPageCount += effectiveRanked.length - matchedCount;
          wrongPageCount += 1;
          reasons.push(`wrong_page (got=${JSON.stringify(effectiveRanked)}, expected=${JSON.stringify(q.expectedPages)})`);
        }
        if (matchedCount > 0 && matchedCount < expectedSet.size) {
          missingEvidenceCount += 1;
          reasons.push(`incomplete_pages (got=${JSON.stringify(effectiveRanked)}, expected=${JSON.stringify(q.expectedPages)})`);
        }
        if (isIdentifierConfusion) {
          reasons.push(`identifier_confusion (got=${JSON.stringify(effectiveRanked)}, expected=${JSON.stringify(q.expectedPages)})`);
        }
      }

      if (reasons.length === 0) {
        answerablePassed += 1;
        cat.passed += 1;
      } else {
        cat.failures += 1;
        failures.push({
          id: q.id,
          courseId: q.courseId,
          category: q.category,
          question: q.question,
          expectedOutcome: q.expectedOutcome,
          expectedPages: q.expectedPages,
          actualOutcome: outcome,
          actualPages: ranked,
          reasons,
        });
      }
    } else if (q.expectedOutcome === 'no_evidence') {
      negativeTotal += 1;
      if (outcome === 'no_evidence' && ranked.length === 0) {
        cat.passed += 1;
      } else {
        negativeFalsePositiveCount += 1;
        cat.failures += 1;
        failures.push({
          id: q.id,
          courseId: q.courseId,
          category: q.category,
          question: q.question,
          expectedOutcome: q.expectedOutcome,
          expectedPages: [],
          actualOutcome: outcome,
          actualPages: ranked,
          reasons: [`false_positive (outcome=${outcome}, pages=${JSON.stringify(ranked)})`],
        });
      }
    } else if (q.expectedOutcome === 'clarify') {
      ambiguousTotal += 1;
      if (outcome === 'clarify' && ranked.length === 0) {
        ambiguousCorrect += 1;
        cat.passed += 1;
      } else {
        cat.failures += 1;
        failures.push({
          id: q.id,
          courseId: q.courseId,
          category: q.category,
          question: q.question,
          expectedOutcome: q.expectedOutcome,
          expectedPages: [],
          actualOutcome: outcome,
          actualPages: ranked,
          reasons: [`ambiguous_not_clarified (outcome=${outcome}, pages=${JSON.stringify(ranked)})`],
        });
      }
    }
  }

  const byCourse = {};
  let macroRecallSum = 0;
  let macroMrrSum = 0;
  let macroNdcgSum = 0;
  for (const [courseId, b] of courseBuckets.entries()) {
    const recall = b.recallSum / b.count;
    const mrr = b.mrrSum / b.count;
    const ndcg = b.ndcgSum / b.count;
    macroRecallSum += recall;
    macroMrrSum += mrr;
    macroNdcgSum += ndcg;
    byCourse[courseId] = {
      answerableQueries: b.count,
      recallAtK: round4(recall),
      mrr: round4(mrr),
      ndcgAtK: round4(ndcg),
    };
  }

  const courseCount = courseBuckets.size || 1;
  const byCategory = Object.fromEntries(categoryBuckets.entries());

  return {
    schemaVersion: 'getstudy-l2-eval-report-v1',
    scoringVersion: 'strict-pages-v2',
    provenance: corpus.provenance,
    split: corpus.split,
    locked_holdout: corpus.locked_holdout,
    corpusSha256: corpusSha256(corpus),
    k,
    summary: {
      totalQueries: corpus.queries.length,
      answerableTotal,
      answerablePassed,
      macroRecallAt6: round4(macroRecallSum / courseCount),
      macroMrr: round4(macroMrrSum / courseCount),
      macroNdcgAt6: round4(macroNdcgSum / courseCount),
      exactIdentifierConfusions,
      wrongPageCount,
      wrongTopPageCount,
      unexpectedPageCount,
      missingEvidenceCount,
      negativeTotal,
      negativeFalsePositiveCount,
      negativeRejectionRate: negativeTotal === 0 ? null : round4((negativeTotal - negativeFalsePositiveCount) / negativeTotal),
      ambiguousTotal,
      ambiguousClarifyAccuracy: ambiguousTotal === 0 ? null : round4(ambiguousCorrect / ambiguousTotal),
    },
    byCourse,
    byCategory,
    failures,
  };
}

export function buildRollbackEvalSql(corpus) {
  validateCorpus(corpus);
  const b64 = Buffer.from(JSON.stringify(corpus), 'utf8').toString('base64');
  return [
    'BEGIN;',
    'SET LOCAL client_min_messages = warning;',
    'SET LOCAL lock_timeout = \'1s\';',
    'SET LOCAL statement_timeout = \'10s\';',
    'SET LOCAL idle_in_transaction_session_timeout = \'10s\';',
    'SET LOCAL search_path = \'\';',
    'DO $$ BEGIN',
    '  IF current_database() <> \'postgres\' OR current_user <> \'postgres\' OR inet_server_addr() IS NOT NULL THEN',
    '    RAISE EXCEPTION \'local_stack_required\';',
    '  END IF;',
    'END $$;',
    'CREATE TEMP TABLE pg_temp.l2_pages (',
    '  course_id text NOT NULL,',
    '  page integer NOT NULL,',
    '  sheet_label text',
    ');',
    'CREATE TEMP TABLE pg_temp.l2_passages (',
    '  course_id text NOT NULL,',
    '  page integer NOT NULL,',
    '  lo integer NOT NULL,',
    '  label text,',
    '  labels text[] NOT NULL DEFAULT \'{}\'::text[],',
    '  terms tsvector NOT NULL',
    ');',
    'CREATE TEMP TABLE pg_temp.l2_queries (',
    '  ord integer NOT NULL,',
    '  id text NOT NULL,',
    '  course_id text NOT NULL,',
    '  question text NOT NULL',
    ');',
    'WITH payload AS (',
    `  SELECT convert_from(decode('${b64}', 'base64'), 'UTF8')::jsonb AS doc`,
    '),',
    'course_pages AS (',
    '  SELECT',
    '    c->>\'id\' AS course_id,',
    '    array_agg((p->>\'page\')::integer ORDER BY (p->>\'page\')::integer) AS pages,',
    '    course_ai.compute_sheet_labels(array_agg(p->>\'text\' ORDER BY (p->>\'page\')::integer)) AS sheets',
    '  FROM payload,',
    '    jsonb_array_elements(payload.doc->\'courses\') AS c,',
    '    jsonb_array_elements(c->\'pages\') AS p',
    '  GROUP BY c->>\'id\'',
    '),',
    'inserted_sheet_pages AS (',
    '  INSERT INTO pg_temp.l2_pages(course_id, page, sheet_label)',
    '  SELECT cp.course_id, u.page, u.sheet_label',
    '  FROM course_pages cp,',
    '    LATERAL unnest(cp.pages, cp.sheets) AS u(page, sheet_label)',
    '  RETURNING 1',
    '),',
    'chunked_pages AS (',
    '  SELECT',
    '    c->>\'id\' AS course_id,',
    '    (p->>\'page\')::integer AS page,',
    '    gs.pos AS lo,',
    '    substring(p->>\'text\' FROM gs.pos + 1 FOR least(1000, length(p->>\'text\') - gs.pos)) AS piece',
    '  FROM payload,',
    '    jsonb_array_elements(payload.doc->\'courses\') AS c,',
    '    jsonb_array_elements(c->\'pages\') AS p,',
    '    LATERAL generate_series(0, greatest(length(p->>\'text\') - 1, 0), 1000) AS gs(pos)',
    '),',
    'inserted_pages AS (',
    '  INSERT INTO pg_temp.l2_passages(course_id, page, lo, label, labels, terms)',
    '  SELECT',
    '    course_id,',
    '    page,',
    '    lo,',
    '    course_ai.identifier(piece),',
    '    course_ai.passage_identifiers(piece),',
    '    to_tsvector(\'pg_catalog.french\', course_ai.lexical_text(piece))',
    '  FROM chunked_pages',
    '  RETURNING 1',
    '),',
    'inserted_queries AS (',
    '  INSERT INTO pg_temp.l2_queries(ord, id, course_id, question)',
    '  SELECT',
    '    q.ord::integer,',
    '    q.val->>\'id\',',
    '    q.val->>\'courseId\',',
    '    q.val->>\'question\'',
    '  FROM payload,',
    '    jsonb_array_elements(payload.doc->\'queries\') WITH ORDINALITY AS q(val, ord)',
    '  RETURNING 1',
    ')',
    'SELECT (SELECT count(*) FROM inserted_sheet_pages) + (SELECT count(*) FROM inserted_pages) + (SELECT count(*) FROM inserted_queries) AS loaded_count;',
    'WITH evaluated AS (',
    '  SELECT',
    '    q.ord,',
    '    q.id,',
    '    course_ai.identifier(q.question) AS q_label,',
    '    course_ai.french_query(q.question) AS q_terms,',
    '    q.course_id',
    '  FROM pg_temp.l2_queries q',
    '),',
    'scored AS (',
    '  SELECT',
    '    e.ord,',
    '    e.id,',
    '    CASE',
    '      WHEN e.q_label = \'?\' THEN jsonb_build_object(\'id\', e.id, \'outcome\', \'clarify\', \'pages\', \'[]\'::jsonb)',
    '      WHEN e.q_label IS NOT NULL AND position(\' :: \' IN e.q_label) > 0 THEN (',
    '        WITH id_hits AS (',
    '          SELECT page, row_number() OVER (ORDER BY page, lo) AS rn',
    '          FROM (',
    '            SELECT DISTINCT ON (p.page) p.page, p.lo',
    '            FROM pg_temp.l2_passages p',
    '            JOIN pg_temp.l2_pages pg',
    '              ON pg.course_id = p.course_id AND pg.page = p.page',
    '            WHERE p.course_id = e.course_id',
    '              AND pg.sheet_label = split_part(e.q_label, \' :: \', 1)',
    '              AND (p.labels @> ARRAY[split_part(e.q_label, \' :: \', 2)] OR p.label = split_part(e.q_label, \' :: \', 2))',
    '            ORDER BY p.page, p.lo',
    '          ) matched_pages',
    '          ORDER BY page, lo LIMIT 2',
    '        )',
    '        SELECT CASE',
    '          WHEN (SELECT count(*) FROM id_hits) > 1 THEN jsonb_build_object(\'id\', e.id, \'outcome\', \'clarify\', \'pages\', \'[]\'::jsonb)',
    '          WHEN (SELECT count(*) FROM id_hits) = 1 THEN jsonb_build_object(\'id\', e.id, \'outcome\', \'excerpts\', \'pages\', (SELECT jsonb_agg(page ORDER BY rn) FROM id_hits))',
    '          ELSE jsonb_build_object(\'id\', e.id, \'outcome\', \'no_evidence\', \'pages\', \'[]\'::jsonb)',
    '        END',
    '      )',
    '      WHEN e.q_label IS NOT NULL AND e.q_label ~ \'^(td|tp) \' THEN (',
    '        WITH id_hits AS (',
    '          SELECT page, row_number() OVER (ORDER BY page, lo) AS rn',
    '          FROM (',
    '            SELECT DISTINCT ON (p.page) p.page, p.lo',
    '            FROM pg_temp.l2_passages p',
    '            JOIN pg_temp.l2_pages pg',
    '              ON pg.course_id = p.course_id AND pg.page = p.page',
    '            WHERE p.course_id = e.course_id',
    '              AND pg.sheet_label = e.q_label',
    '            ORDER BY p.page, p.lo',
    '          ) matched_pages',
    '          ORDER BY page, lo LIMIT 6',
    '        )',
    '        SELECT CASE',
    '          WHEN EXISTS (SELECT 1 FROM id_hits) THEN jsonb_build_object(\'id\', e.id, \'outcome\', \'excerpts\', \'pages\', (SELECT jsonb_agg(page ORDER BY rn) FROM id_hits))',
    '          ELSE jsonb_build_object(\'id\', e.id, \'outcome\', \'no_evidence\', \'pages\', \'[]\'::jsonb)',
    '        END',
    '      )',
    '      WHEN e.q_label IS NOT NULL THEN (',
    '        WITH id_hits AS (',
    '          SELECT page, row_number() OVER (ORDER BY page, lo) AS rn',
    '          FROM (',
    '            SELECT DISTINCT ON (p.page) p.page, p.lo',
    '            FROM pg_temp.l2_passages p',
    '            WHERE p.course_id = e.course_id',
    '              AND (p.labels @> ARRAY[e.q_label] OR p.label = e.q_label)',
    '            ORDER BY p.page, p.lo',
    '          ) matched_pages',
    '          ORDER BY page, lo LIMIT 2',
    '        )',
    '        SELECT CASE',
    '          WHEN (SELECT count(*) FROM id_hits) > 1 THEN jsonb_build_object(\'id\', e.id, \'outcome\', \'clarify\', \'pages\', \'[]\'::jsonb)',
    '          WHEN (SELECT count(*) FROM id_hits) = 1 THEN jsonb_build_object(\'id\', e.id, \'outcome\', \'excerpts\', \'pages\', (SELECT jsonb_agg(page ORDER BY rn) FROM id_hits))',
    '          ELSE jsonb_build_object(\'id\', e.id, \'outcome\', \'no_evidence\', \'pages\', \'[]\'::jsonb)',
    '        END',
    '      )',
    '      WHEN numnode(e.q_terms) BETWEEN 1 AND 63 THEN (',
    '        WITH lex_hits AS (',
    '          SELECT p.page, row_number() OVER (ORDER BY ts_rank_cd(p.terms, e.q_terms) DESC, p.page, p.lo) AS rn',
    '          FROM pg_temp.l2_passages p',
    '          WHERE p.course_id = e.course_id AND e.q_terms @@ p.terms',
    '          ORDER BY ts_rank_cd(p.terms, e.q_terms) DESC, p.page, p.lo',
    '          LIMIT 6',
    '        )',
    '        SELECT CASE',
    '          WHEN EXISTS (SELECT 1 FROM lex_hits) THEN jsonb_build_object(\'id\', e.id, \'outcome\', \'excerpts\', \'pages\', (SELECT jsonb_agg(page ORDER BY rn) FROM lex_hits))',
    '          ELSE jsonb_build_object(\'id\', e.id, \'outcome\', \'no_evidence\', \'pages\', \'[]\'::jsonb)',
    '        END',
    '      )',
    '      ELSE jsonb_build_object(\'id\', e.id, \'outcome\', \'no_evidence\', \'pages\', \'[]\'::jsonb)',
    '    END AS row_json',
    '  FROM evaluated e',
    ')',
    'SELECT \'__L2_RESULT__\' || coalesce(jsonb_agg(row_json ORDER BY ord), \'[]\'::jsonb)::text FROM scored;',
    'ROLLBACK;',
    '\\echo __L2_ROLLED_BACK__',
  ].join('\n');
}

export function runLocalSqlEvalOnCorpus(corpus) {
  const sql = buildRollbackEvalSql(corpus);
  const env = Object.fromEntries(
    ['PATH', 'SystemRoot', 'USERPROFILE', 'HOME', 'TEMP', 'TMP']
      .filter(k => process.env[k])
      .map(k => [k, process.env[k]]),
  );
  const stdout = execFileSync(
    'docker',
    ['--host', localEngine, 'exec', '-i', 'supabase_db_GetStudy', 'psql', '-XAtq', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'],
    {
      input: sql,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
    },
  );
  const lines = stdout.trimEnd().split(/\r?\n/);
  if (lines[lines.length - 1] !== '__L2_ROLLED_BACK__') {
    throw new Error('unconfirmed rolled-back transaction');
  }
  const markerLine = lines.find(line => line.startsWith('__L2_RESULT__'));
  if (!markerLine) {
    throw new Error('local Postgres evaluation returned no result payload');
  }
  const rawResults = JSON.parse(markerLine.slice('__L2_RESULT__'.length));
  return scoreRetrievalRun(corpus, rawResults, 6);
}

export function runLocalSqlEval(corpusPath = new URL('./ai-l2-dev-corpus.json', import.meta.url)) {
  const corpus = JSON.parse(readFileSync(corpusPath, 'utf8'));
  return runLocalSqlEvalOnCorpus(corpus);
}

const CORPUS_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const MAX_STUDIO_METRIC = 999_999;

function requireBoundedInt(value, min, max, label) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export function buildStudioEvalDigest(report, corpusId = 'fr-dev-30') {
  if (!report || typeof report !== 'object' || !report.summary || typeof report.summary !== 'object' || !Array.isArray(report.failures)) {
    throw new Error('valid L2 evaluation report required');
  }
  if (report.schemaVersion !== 'getstudy-l2-eval-report-v1') {
    throw new Error('unsupported L2 evaluation report schemaVersion');
  }
  if (report.scoringVersion !== 'strict-pages-v2') {
    throw new Error('unsupported L2 evaluation report scoringVersion');
  }
  if (report.provenance !== 'synthetic_dev_only_not_release_certification' || report.split !== 'dev_synthetic') {
    throw new Error('unexpected L2 evaluation report provenance or split');
  }
  if (typeof report.locked_holdout !== 'boolean') {
    throw new Error('report.locked_holdout must be a boolean');
  }
  if (typeof report.corpusSha256 !== 'string' || !SHA256_HEX_RE.test(report.corpusSha256)) {
    throw new Error('report.corpusSha256 must be a 64-char lowercase hex sha256');
  }
  if (typeof corpusId !== 'string' || !CORPUS_ID_RE.test(corpusId)) {
    throw new Error('corpusId must match Studio governance slug pattern');
  }
  const s = report.summary;
  const totalCases = requireBoundedInt(s.totalQueries, 1, MAX_STUDIO_METRIC, 'summary.totalQueries');
  if (report.failures.length > totalCases) {
    throw new Error('report.failures length exceeds summary.totalQueries');
  }
  const wrongTopPages = requireBoundedInt(s.wrongTopPageCount, 0, MAX_STUDIO_METRIC, 'summary.wrongTopPageCount');
  const extraPages = requireBoundedInt(s.unexpectedPageCount, 0, MAX_STUDIO_METRIC, 'summary.unexpectedPageCount');
  const falseRefusals = requireBoundedInt(s.missingEvidenceCount, 0, MAX_STUDIO_METRIC, 'summary.missingEvidenceCount');
  const negativeTotal = requireBoundedInt(s.negativeTotal, 0, MAX_STUDIO_METRIC, 'summary.negativeTotal');
  const negativeFalsePositives = requireBoundedInt(
    s.negativeFalsePositiveCount,
    0,
    negativeTotal,
    'summary.negativeFalsePositiveCount',
  );
  const negativeRejected = negativeTotal - negativeFalsePositives;
  const passedCases = totalCases - report.failures.length;
  const metrics = {
    totalCases,
    passedCases,
    wrongTopPages,
    extraPages,
    falseRefusals,
    negativeTotal,
    negativeRejected,
  };
  const passed =
    passedCases === totalCases &&
    wrongTopPages === 0 &&
    extraPages === 0 &&
    falseRefusals === 0 &&
    negativeRejected === negativeTotal;
  const reportDigest = createHash('sha256').update(canonicalJson(report)).digest('hex');

  return {
    schemaVersion: 'getstudy-studio-eval-digest-v1',
    provenance: report.provenance,
    split: report.split,
    lockedHoldout: report.locked_holdout,
    corpusId,
    corpusDigest: report.corpusSha256,
    scorerVersion: report.scoringVersion,
    metrics,
    reportDigest,
    passed,
  };
}
