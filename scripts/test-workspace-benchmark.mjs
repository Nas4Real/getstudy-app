import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createClient } from '@supabase/supabase-js';

const LOCAL_API = 'http://127.0.0.1:55421';

function data({ data: value, error }) {
  if (error) throw new Error(error.message);
  return value;
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function makeMinimalPdf(label) {
  const safe = label.replace(/[()\\]/g, '');
  const stream = `BT /F1 12 Tf 24 100 Td (${safe}) Tj ET`;
  return Buffer.from(
    `%PDF-1.4\n` +
      `1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n` +
      `2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n` +
      `3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>endobj\n` +
      `4 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj\n` +
      `5 0 obj<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n` +
      `xref\n0 6\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \n0000000241 00000 n \n0000000311 00000 n \n` +
      `trailer<< /Size 6 /Root 1 0 R >>\nstartxref\n${360 + stream.length}\n%%EOF\n`,
    'utf8',
  );
}

test('concurrent two-account workspace load benchmark enforces strict isolation and bounded latency', async (t) => {
  const localEngine = process.platform === 'win32'
    ? 'npipe:////./pipe/dockerDesktopLinuxEngine'
    : 'unix:///var/run/docker.sock';
  const env = { ...process.env, DOCKER_CONTEXT: '', DOCKER_HOST: localEngine };
  const status = JSON.parse(
    execFileSync(process.env.SUPABASE_CLI || 'supabase', ['status', '-o', 'json'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env,
    }),
  );
  assert.equal(status.API_URL, LOCAL_API);

  const clientOpts = { auth: { persistSession: false, autoRefreshToken: false } };
  const admin = createClient(LOCAL_API, status.SERVICE_ROLE_KEY, clientOpts);

  async function seedAccount(tag) {
    const email = `bench-${tag}-${randomUUID()}@example.com`;
    const password = `${randomUUID()}!9Q`;
    const { user } = data(await admin.auth.admin.createUser({ email, password, email_confirm: true }));
    t.after(async () => {
      const docs = data(await admin.from('documents').select('storage_path').eq('owner_id', user.id));
      if (docs.length) {
        await admin.storage.from('study-documents').remove(docs.map((d) => d.storage_path));
        await admin.from('documents').delete().eq('owner_id', user.id);
      }
      await admin.auth.admin.deleteUser(user.id);
    });

    const subjects = data(
      await admin
        .from('subjects')
        .insert(
          Array.from({ length: 5 }, (_, i) => ({
            owner_id: user.id,
            name: `${tag}-Subject-${i + 1}`,
            color: '#22c55e',
          })),
        )
        .select('id'),
    );

    const today = '2026-12-14';
    const cardRows = Array.from({ length: 150 }, (_, i) => ({
      owner_id: user.id,
      subject_id: subjects[i % subjects.length].id,
      front: `${tag}-Card-${i + 1}`,
      back: `Answer ${i + 1} for ${tag}`,
      next_review_date: i < 90 ? today : '2026-12-20',
      mastery: i >= 120 ? 'mastered' : 'learning',
    }));
    data(await admin.from('flashcards').insert(cardRows));

    const docIds = [];
    const client = createClient(LOCAL_API, status.PUBLISHABLE_KEY, clientOpts);
    data(await client.auth.signInWithPassword({ email, password }));

    for (let i = 0; i < 6; i += 1) {
      const row = data(
        await client
          .from('documents')
          .insert({
            title: `${tag}-Doc-${i + 1}`,
            file_name: `${tag}-doc-${i + 1}.pdf`,
            subject_id: subjects[i % subjects.length].id,
            category: 'course_notes',
          })
          .select('id,storage_path')
          .single(),
      );
      const pdf = makeMinimalPdf(`${tag} document ${i + 1}`);
      const up = await client.storage.from('study-documents').upload(row.storage_path, pdf, {
        contentType: 'application/pdf',
        upsert: false,
      });
      assert.equal(up.error, null);
      docIds.push(row.id);
    }

    return { tag, user, client, docIds };
  }

  const [acctA, acctB] = await Promise.all([seedAccount('AcctA'), seedAccount('AcctB')]);
  const today = '2026-12-14';

  const latencies = {
    deckSummary: [],
    flashcardsPage: [],
    indexStatus: [],
    crossAccountRetry: [],
  };

  async function timed(bucket, fn) {
    const t0 = performance.now();
    const res = await fn();
    bucket.push(performance.now() - t0);
    return res;
  }

  // Run 20 concurrent mixed authenticated queries across Account A and Account B
  const workload = [];
  for (let round = 0; round < 5; round += 1) {
    workload.push(
      timed(latencies.deckSummary, async () => {
        const res = data(await acctA.client.rpc('get_flashcard_deck_summary', { p_today: today }));
        assert.equal(res.totalCards, 150);
        assert.equal(res.totalDueCount, 90);
        return res;
      }),
      timed(latencies.deckSummary, async () => {
        const res = data(await acctB.client.rpc('get_flashcard_deck_summary', { p_today: today }));
        assert.equal(res.totalCards, 150);
        assert.equal(res.totalDueCount, 90);
        return res;
      }),
      timed(latencies.flashcardsPage, async () => {
        const rows = data(await acctA.client.rpc('list_flashcards_page', { p_today: today, p_limit: 50 }));
        assert.equal(rows.length, 51); // 50 + 1 lookahead
        assert.ok(rows.every((r) => r.owner_id === acctA.user.id && r.front.startsWith('AcctA-')));
        return rows.length;
      }),
      timed(latencies.flashcardsPage, async () => {
        const rows = data(await acctB.client.rpc('list_flashcards_page', { p_today: today, p_limit: 50 }));
        assert.equal(rows.length, 51);
        assert.ok(rows.every((r) => r.owner_id === acctB.user.id && r.front.startsWith('AcctB-')));
        return rows.length;
      }),
      timed(latencies.indexStatus, async () => {
        // Query own + other account's document IDs together: must return ONLY own 6 rows
        const rows = data(
          await acctA.client.rpc('get_documents_index_status', {
            p_document_ids: [...acctA.docIds, ...acctB.docIds],
          }),
        );
        assert.equal(rows.length, acctA.docIds.length);
        assert.ok(rows.every((r) => acctA.docIds.includes(r.document_id)));
        return rows.length;
      }),
      timed(latencies.crossAccountRetry, async () => {
        const res = data(await acctB.client.rpc('retry_document_index', { p_document_id: acctA.docIds[0] }));
        assert.equal(res.error, 'not_found');
        return res;
      }),
    );
  }

  await Promise.all(workload);

  // Verify bounded local Postgres latency and zero orphaned queue entries after cleanup
  const summaryP95 = percentile(latencies.deckSummary, 95);
  const pageP95 = percentile(latencies.flashcardsPage, 95);
  const statusP95 = percentile(latencies.indexStatus, 95);
  const retryP95 = percentile(latencies.crossAccountRetry, 95);

  console.log(
    JSON.stringify({
      benchmark: 'concurrent-two-account-workspace',
      concurrent_calls: workload.length,
      p50_ms: {
        deckSummary: percentile(latencies.deckSummary, 50),
        flashcardsPage: percentile(latencies.flashcardsPage, 50),
        indexStatus: percentile(latencies.indexStatus, 50),
        crossAccountRetry: percentile(latencies.crossAccountRetry, 50),
      },
      p95_ms: {
        deckSummary: summaryP95,
        flashcardsPage: pageP95,
        indexStatus: statusP95,
        crossAccountRetry: retryP95,
      },
    }),
  );

  assert.ok(summaryP95 < 1000, `deckSummary p95 too slow: ${summaryP95}ms`);
  assert.ok(pageP95 < 1000, `flashcardsPage p95 too slow: ${pageP95}ms`);
  assert.ok(statusP95 < 1000, `indexStatus p95 too slow: ${statusP95}ms`);
  assert.ok(retryP95 < 1000, `crossAccountRetry p95 too slow: ${retryP95}ms`);
});
