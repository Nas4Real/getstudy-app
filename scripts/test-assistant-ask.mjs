import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServerClient } from '@supabase/ssr';
import { createClient } from '@supabase/supabase-js';
import { execTargetPsqlSync, resolveLocalTestTarget } from './local-test-target.mjs';

const { NEXT_PUBLIC_SUPABASE_URL: origin, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: publishableKey, SUPABASE_INDEXER_KEY: serviceKey } = process.env;
const target = resolveLocalTestTarget({
  appUrl: process.env.GETSTUDY_TEST_APP_URL ?? 'http://127.0.0.1:3135',
});
const app = target.appUrl;
const expectHybrid = process.env.GETSTUDY_TEST_HYBRID === '1';
assert(origin === target.apiUrl && publishableKey && serviceKey,
  `Use the verified disposable Supabase stack (${target.apiUrl}) and a local app server (${app})`);

const admin = createClient(origin, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
const accounts = [];
const documents = [];
const bucket = 'study-documents';

function checked({ data, error }) {
  if (error) throw error;
  return data;
}

function sql(statement) {
  return execTargetPsqlSync(target, { command: statement, flags: ['-AtX'], timeout: 30_000 }).trim();
}

async function testAccount() {
  const email = `ask-${randomUUID()}@example.com`;
  const password = `${randomUUID()}Aa9!`;
  const { user } = checked(await admin.auth.admin.createUser({ email, password, email_confirm: true }));
  accounts.push(user.id);
  const cookies = new Map();
  const client = createServerClient(origin, publishableKey, {
    cookies: {
      getAll: () => [...cookies].map(([name, value]) => ({ name, value })),
      setAll(values) {
        for (const { name, value } of values) {
          if (value) cookies.set(name, value);
          else cookies.delete(name);
        }
      },
    },
  });
  checked(await client.auth.signInWithPassword({ email, password }));
  const cookie = [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
  assert(cookie, 'Sign-in must set the server session cookie');
  return { client, cookie, id: user.id };
}

async function upload(client, title, fileName, passage, page = 1) {
  const row = checked(await client.from('documents').insert({ title, file_name: fileName, category: 'course_notes' })
    .select('id,storage_path').single());
  assert(/^[0-9a-f-]{36}$/i.test(row.id), 'Expected a UUID for cleanup');
  documents.push({ client, ...row });
  // The indexing worker has its own end-to-end test. Here the worker RPC seeds a deterministic citation.
  checked(await client.storage.from(bucket).upload(row.storage_path, new Blob(['%PDF-1.4\n'], { type: 'application/pdf' })));
  if (passage) {
    const [source] = checked(await admin.rpc('get_document_index_source', { p_document_id: row.id }));
    assert.equal(checked(await admin.rpc('replace_document_pdf_passages', {
      p_document_id: row.id, p_storage_object_id: source.storage_object_id, p_storage_version: source.storage_version,
      p_passages: [{ page_number: page, passage_number: 1, passage }],
    })), 1);
  }
  return row.id;
}

async function seedEmbedding(documentId, passage) {
  const [source] = checked(await admin.rpc('get_document_index_source', { p_document_id: documentId }));
  const vector = Array(384).fill(0);
  vector[0] = 1;
  assert.equal(checked(await admin.rpc('replace_document_pdf_passages_with_embeddings', {
    p_document_id: documentId, p_storage_object_id: source.storage_object_id, p_storage_version: source.storage_version,
    p_passages: [{ page_number: 2, passage_number: 1, passage }],
    p_embeddings: [vector],
  })), 1);
}

async function ask(payload, cookie, status = 200) {
  const response = await fetch(`${app}/api/assistant/ask`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(20_000),
  });
  assert.equal(response.status, status, await response.clone().text());
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  if (status === 429) assert(Number(response.headers.get('Retry-After')) >= 1);
  return response.json();
}

try {
  assert.equal((await ask({ question: 'Joule ?' }, null, 401)).error.code, 'sign_in_required');
  assert.equal((await ask({ question: 'Joule ?', documentId: 'invalid' }, null, 400)).error.code, 'invalid_request');
  assert.equal((await ask({ question: 'a'.repeat(1501) }, null, 400)).error.code, 'invalid_request');
  assert.equal((await ask({ question: 'a'.repeat(17000) }, null, 413)).error.code, 'body_too_large');

  const student = await testAccount();
  const other = await testAccount();
  const title = 'Énergie et transformations';
  const excerpt = 'Exercice 2. Le joule est une unité d’énergie.';
  const lesson = await upload(student.client, title.normalize('NFD'), 'cours.pdf', excerpt, 2);
  const exam = await upload(student.client, title, 'examen.pdf', 'Exercice 2. Le watt mesure la puissance.');
  const exercise = await upload(student.client, 'Exercices', 'exercices.pdf', 'Exercice 12. Calculer une vitesse.', 3);
  const exercisePart = await upload(student.client, 'Sous-exercices', 'parties.pdf', 'Exercice 12a : calculer la masse. Exercice 12.1 : calculer la distance.', 4);
  const exerciseSuffix = await upload(student.client, 'Exercices avec suffixes', 'suffixes.pdf', 'Exercice 12.1a : comparer les résultats.', 1);
  const pending = await upload(student.client, 'En attente', 'attente.pdf');
  const foreign = await upload(other.client, title, 'cours.pdf', 'Le mot témoin privé est lumivoltaïque.');
  const subject = checked(await student.client.from('subjects').insert({ name: 'Sciences', color: '#06b6d4' }).select('id').single());
  const chapter = checked(await student.client.from('chapters').insert({ subject_id: subject.id, number: 1, title: 'Énergie' }).select('id').single());
  checked(await student.client.from('chapter_documents').insert({ chapter_id: chapter.id, document_id: lesson }));
  checked(await student.client.from('chapter_documents').insert({ chapter_id: chapter.id, document_id: exercise }));
  checked(await student.client.from('chapter_documents').insert({ chapter_id: chapter.id, document_id: exercisePart }));
  checked(await student.client.from('chapter_documents').insert({ chapter_id: chapter.id, document_id: exerciseSuffix }));

  const byChapter = await ask({ question: 'Que mesure le joule ?', chapterId: chapter.id }, student.cookie);
  assert.equal(byChapter.status, 'evidence');
  assert.deepEqual(byChapter.citations[0], {
    documentId: lesson, title: title.normalize('NFD'), page: 2, passageNumber: 1, excerpt, mimeType: 'application/pdf', extractionMethod: 'embedded_text',
  });
  // Multilingual UTF-8 regression: valid 1,499-char Arabic question + 4 Arabic history turns (~6 KB > legacy 4096 B)
  // must pass the 16 KiB wire boundary and return 200 rather than 413 body_too_large.
  const arabicTurn = 'نعم، في هذا الدرس وحدة الطاقة هي الجول ونستعملها في التمارين. '.repeat(7).slice(0, 395);
  const arabicQuestion = `${'اشرح لي وحدة الطاقة الجول في هذا الدرس '.repeat(38)}Joule ?`.slice(0, 1499);
  const arabicPayload = {
    question: arabicQuestion,
    chapterId: chapter.id,
    history: [
      { role: 'user', content: arabicTurn },
      { role: 'assistant', content: arabicTurn },
      { role: 'user', content: arabicTurn },
      { role: 'assistant', content: arabicTurn },
    ],
  };
  assert.ok(Buffer.byteLength(JSON.stringify(arabicPayload), 'utf8') > 4096, 'Arabic payload must exceed legacy 4096 B cap');
  const arabicResponse = await ask(arabicPayload, student.cookie, 200);
  assert.equal(arabicResponse.status, 'evidence');
  assert.equal(arabicResponse.citations[0].documentId, lesson);
  const quoted = await ask({ question: 'Dans le document « cours.pdf », que mesure le joule ?' }, student.cookie);
  assert.equal(quoted.citations[0].documentId, lesson);
  const scopedTitle = await ask({ question: `Dans le document « ${title} », que mesure le joule ?`, chapterId: chapter.id }, student.cookie);
  assert.equal(scopedTitle.citations[0].documentId, lesson);
  const named = await ask({ question: 'Que mesure le watt ?', documentName: 'EXAMEN.PDF', chapterId: chapter.id }, student.cookie);
  // A chapter is a hard boundary, even when a filename or ID also matches.
  assert.equal(named.status, 'not_found');
  assert.equal((await ask({ question: 'Que mesure le watt ?', documentId: exam, chapterId: chapter.id }, student.cookie)).status, 'not_found');
  const byName = await ask({ question: 'Que mesure le watt ?', documentName: 'EXAMEN.PDF' }, student.cookie);
  assert.equal(byName.citations[0].documentId, exam);
  const byBoth = await ask({ question: 'Joule ?', chapterId: chapter.id, documentId: lesson, generate: true }, student.cookie);
  assert.equal(byBoth.status, 'evidence');
  assert.equal(byBoth.citations[0].documentId, lesson);
  const ambiguous = await ask({ question: 'Quelle unité ?', documentName: title }, student.cookie);
  assert.equal(ambiguous.status, 'choose_document');
  assert.deepEqual(new Set(ambiguous.documents.map((choice) => choice.documentId)), new Set([lesson, exam]));
  const exactExercise = await ask({ question: 'Où se trouve l’exercice n° 12 ?', chapterId: chapter.id }, student.cookie);
  assert.deepEqual(exactExercise.citations.map((citation) => citation.documentId), [exercise]);
  for (const [label, documentId] of [['12a', exercisePart], ['12.1', exercisePart], ['12.1a', exerciseSuffix]]) {
    const part = await ask({ question: `Où se trouve l’exercice ${label} ?`, chapterId: chapter.id }, student.cookie);
    assert.deepEqual(part.citations.map((citation) => citation.documentId), [documentId]);
  }
  assert.equal((await ask({ question: 'Joule ?', documentName: 'Introuvable', chapterId: chapter.id }, student.cookie)).status, 'not_found');
  assert.equal((await ask({ question: 'Quel rayon pour Saturne ?', documentId: lesson }, student.cookie)).status, 'no_evidence');
  assert.equal((await ask({ question: 'Joule ?', documentId: pending }, student.cookie)).status, 'indexing');
  sql(`select pgmq.archive('getstudy_pdf_index', msg_id) from pgmq.q_getstudy_pdf_index where message->>'document_id' = '${pending}'`);
  assert.equal((await ask({ question: 'Joule ?', documentId: pending }, student.cookie)).status, 'index_failed');
  assert.equal((await ask({ question: 'Joule ?', documentId: pending }, other.cookie)).status, 'not_found');
  const pendingUpload = documents.find(({ id }) => id === pending);
  checked(await student.client.storage.from(bucket).remove([pendingUpload.storage_path]));
  assert.equal((await ask({ question: 'Joule ?', documentId: pending }, student.cookie)).status, 'not_found');

  // Phase 5 Slice 1: Automatic document discovery when no explicit scope is supplied.
  const autoJoule = await ask({ question: 'Joule ?' }, student.cookie);
  assert.equal(autoJoule.status, 'evidence');
  assert.equal(autoJoule.autoDiscovered, true);
  assert.equal(autoJoule.citations[0].documentId, lesson);
  assert.equal(autoJoule.discoveredDocuments?.[0].documentId, lesson);
  const autoExactExercise = await ask({ question: 'Où se trouve l’exercice 12.1a ?' }, student.cookie);
  assert.equal(autoExactExercise.status, 'evidence');
  assert.equal(autoExactExercise.autoDiscovered, true);
  assert.deepEqual(autoExactExercise.citations.map((c) => c.documentId), [exerciseSuffix]);
  const autoAmbiguousExercise = await ask({ question: 'Où est l’exercice 2 ?' }, student.cookie);
  assert.equal(autoAmbiguousExercise.status, 'choose_document');
  assert.deepEqual(new Set(autoAmbiguousExercise.documents.map((d) => d.documentId)), new Set([lesson, exam]));
  const autoTopicExercise = await ask({ question: 'Explique l’exercice 2 sur examen puissance' }, student.cookie);
  assert.equal(autoTopicExercise.status, 'evidence');
  assert.equal(autoTopicExercise.autoDiscovered, true);
  assert.deepEqual(autoTopicExercise.citations.map((c) => c.documentId), [exam]);

  // Phase 5 Slice 3: Unaccented French corrective retrieval + split exercise neighbor continuation.
  const multiDocRow = checked(await student.client.from('documents')
    .insert({ title: 'Cours Biologie & TD', file_name: 'bio_td.pdf', category: 'course_notes' })
    .select('id,storage_path').single());
  documents.push({ client: student.client, ...multiDocRow });
  checked(await student.client.storage.from(bucket).upload(multiDocRow.storage_path, new Blob(['%PDF-1.4\n'], { type: 'application/pdf' })));
  const [multiSource] = checked(await admin.rpc('get_document_index_source', { p_document_id: multiDocRow.id }));
  assert.equal(checked(await admin.rpc('replace_document_pdf_passages', {
    p_document_id: multiDocRow.id,
    p_storage_object_id: multiSource.storage_object_id,
    p_storage_version: multiSource.storage_version,
    p_passages: [
      { page_number: 1, passage_number: 1, passage: 'La photosynthèse transforme l’énergie lumineuse en glucose.' },
      { page_number: 2, passage_number: 1, passage: 'Exercice 5 : Calculer la série de Fourier :' },
      { page_number: 2, passage_number: 2, passage: 'a) Déterminer les coefficients a_n et b_n.' },
      { page_number: 3, passage_number: 1, passage: 'Exercice 6 : Calculer une intégrale différente.' },
    ],
  })), 4);
  const correctiveRes = await ask({ question: 'comment fonctionne la photosynthese ?' }, student.cookie);
  assert.equal(correctiveRes.status, 'evidence');
  assert.equal(correctiveRes.correctiveApplied, true);
  assert.equal(correctiveRes.citations[0].documentId, multiDocRow.id);
  const splitEx = await ask({ question: 'Où est l’exercice 5 ?' }, student.cookie);
  assert.equal(splitEx.status, 'evidence');
  assert.equal(splitEx.citations[0].documentId, multiDocRow.id);
  assert.equal(splitEx.citations[0].continuations?.length, 1);
  assert.match(splitEx.citations[0].continuations[0].excerpt, /Déterminer les coefficients/);
  assert.doesNotMatch(splitEx.citations[0].continuations[0].excerpt, /Exercice 6/);
  assert.equal((await ask({ question: 'comment fonctionne la photosynthese ?' }, other.cookie)).status, 'needs_scope');

  assert.equal((await ask({ question: 'Comment ?' }, student.cookie)).status, 'needs_scope');
  assert.equal((await ask({ question: 'Saturne ?' }, student.cookie)).status, 'needs_scope');
  // Cross-account isolation: another account cannot auto-discover student's documents.
  assert.equal((await ask({ question: 'Joule ?' }, other.cookie)).status, 'needs_scope');

  assert.equal((await ask({ question: 'lumivoltaïque', documentId: foreign }, other.cookie)).citations[0].documentId, foreign);
  assert.equal((await ask({ question: 'lumivoltaïque', documentId: foreign }, student.cookie)).status, 'not_found');
  assert.equal((await ask({ question: 'Joule ?', chapterId: chapter.id }, other.cookie)).status, 'not_found');

  const semanticExcerpt = 'La vaporisation transforme le liquide en gaz.';
  const semanticFile = await upload(student.client, 'Transitions thermiques', 'transitions.pdf');
  await seedEmbedding(semanticFile, semanticExcerpt);
  const semanticChapter = checked(await student.client.from('chapters')
    .insert({ subject_id: subject.id, number: 2, title: 'Transformations' }).select('id').single());
  checked(await student.client.from('chapter_documents').insert({ chapter_id: semanticChapter.id, document_id: semanticFile }));
  for (const scope of [{ documentId: semanticFile }, { chapterId: semanticChapter.id }]) {
    const result = await ask({ question: 'Comment obtient-on de la vapeur ?', ...scope }, student.cookie);
    assert.equal(result.status, expectHybrid ? 'evidence' : 'no_evidence');
    if (expectHybrid) assert.equal(result.citations[0].excerpt, semanticExcerpt);
  }
  assert.equal((await ask({ question: 'vaporisation', documentId: semanticFile }, other.cookie)).status, 'not_found');

  // A future window keeps the HTTP test deterministic across a wall-clock minute change.
  sql(`update assistant_internal.query_windows set window_start = date_trunc('minute', clock_timestamp()) + interval '2 minutes', used = 30 where owner_id = '${student.id}'`);
  const blocked = await ask({ question: 'Joule ?' }, student.cookie, 429);
  assert.equal(blocked.error.code, 'rate_limited');
  assert.equal((await ask({ question: 'Joule ?' }, other.cookie)).status, 'needs_scope');
  console.log(`Assistant Ask passed auth, limits, scoped citations, isolation, and ${expectHybrid ? 'hybrid' : 'keyword'} retrieval.`);
} finally {
  const cleanup = [];
  for (const { client, id, storage_path } of documents) {
    cleanup.push(await client.storage.from(bucket).remove([storage_path]));
    cleanup.push(await client.from('documents').delete().eq('id', id));
  }
  if (documents.length) {
    const ids = documents.map(({ id }) => `'${id}'`).join(',');
    sql(`select pgmq.delete('getstudy_pdf_index', msg_id) from pgmq.q_getstudy_pdf_index where message->>'document_id' in (${ids})`);
    sql(`delete from pgmq.a_getstudy_pdf_index where message->>'document_id' in (${ids})`);
  }
  for (const id of accounts) cleanup.push(await admin.auth.admin.deleteUser(id));
  for (const result of cleanup) checked(result);
}
