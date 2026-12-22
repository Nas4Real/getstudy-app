import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import { createClient } from '@supabase/supabase-js';
import { execTargetPsqlSync, readVerifiedSupabaseStatus } from './local-test-target.mjs';

function data({ data: value, error }) {
  if (error) throw new Error(error.message);
  return value;
}

function percentile(values, p) {
  if (!values.length) return 0;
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

function readQueueMetrics(target, docIds) {
  if (!docIds.length) return { queuedJobs: 0, maxQueueAgeMs: 0 };
  const quoted = docIds.map((id) => `'${id}'`).join(', ');
  const out = execTargetPsqlSync(target, {
    flags: ['-XAtq'],
    timeout: 10000,
    minimalEnv: true,
    input: `
      begin read only;
      select jsonb_build_object(
        'queuedJobs', count(*)::int,
        'maxQueueAgeMs', coalesce(round(extract(epoch from max(clock_timestamp() - enqueued_at)) * 1000), 0)::int
      )::text
      from pgmq.q_getstudy_pdf_index
      where (message->>'document_id') in (${quoted});
      rollback;
    `,
  }).trim();
  const jsonLine = out.split(/\r?\n/).find((l) => l.startsWith('{'));
  return jsonLine ? JSON.parse(jsonLine) : { queuedJobs: 0, maxQueueAgeMs: 0 };
}

async function runTierBenchmark({
  target,
  status,
  accountCount,
  roundsPerAccount,
  seedConfig,
  registerCleanup,
}) {
  const LOCAL_API = target.apiUrl;
  const clientOpts = { auth: { persistSession: false, autoRefreshToken: false } };
  const admin = createClient(LOCAL_API, status.SERVICE_ROLE_KEY, clientOpts);
  const today = '2026-12-14';
  const calFrom = '2026-12-01T00:00:00.000Z';
  const calThrough = '2027-01-01T00:00:00.000Z';

  const createdUserIds = [];
  registerCleanup(async () => {
    for (let offset = 0; offset < createdUserIds.length; offset += 5) {
      const batch = createdUserIds.slice(offset, offset + 5);
      await Promise.allSettled(
        batch.map(async (userId) => {
          const { data: docs } = await admin.from('documents').select('storage_path').eq('owner_id', userId);
          if (docs?.length) {
            await admin.storage.from('study-documents').remove(docs.map((d) => d.storage_path));
            await admin.from('documents').delete().eq('owner_id', userId);
          }
          await admin.auth.admin.deleteUser(userId);
        }),
      );
    }
  });

  async function seedAccount(index) {
    const tag = `Acct${index + 1}`;
    const email = `bench-${accountCount}-${tag}-${randomUUID()}@example.com`;
    const password = `${randomUUID()}!9Q`;
    const { user } = data(await admin.auth.admin.createUser({ email, password, email_confirm: true }));
    createdUserIds.push(user.id);

    const subjects = data(
      await admin
        .from('subjects')
        .insert(
          Array.from({ length: seedConfig.subjects }, (_, i) => ({
            owner_id: user.id,
            name: `${tag}-Subject-${i + 1}`,
            color: '#22c55e',
          })),
        )
        .select('id'),
    );

    const cardRows = Array.from({ length: seedConfig.flashcards }, (_, i) => ({
      owner_id: user.id,
      subject_id: subjects[i % subjects.length].id,
      front: `${tag}-Card-${i + 1}`,
      back: `Answer ${i + 1} for ${tag}`,
      next_review_date: i < seedConfig.dueFlashcards ? today : '2026-12-20',
      mastery: i >= seedConfig.flashcards - 30 ? 'mastered' : 'learning',
    }));
    data(await admin.from('flashcards').insert(cardRows));

    const eventRows = Array.from({ length: seedConfig.calendarEvents }, (_, i) => {
      const start = new Date(Date.UTC(2026, 11, 1 + (i % 28), 8 + (i % 8), 0, 0));
      const end = new Date(start.getTime() + 60 * 60 * 1000);
      return {
        owner_id: user.id,
        subject_id: subjects[i % subjects.length].id,
        title: `${tag}-Session-${i + 1}`,
        kind: i % 6 === 0 ? 'exam' : 'university',
        time_zone: 'UTC',
        starts_at: start.toISOString(),
        ends_at: end.toISOString(),
      };
    });
    data(await admin.from('calendar_events').insert(eventRows));

    const notifRows = Array.from({ length: seedConfig.notifications }, (_, i) => ({
      owner_id: user.id,
      category: i % 3 === 0 ? 'exam' : i % 3 === 1 ? 'task' : 'session',
      reminder_kind: i % 3 === 0 ? 'exam_48h' : i % 3 === 1 ? 'assignment_24h' : 'class_15m',
      source_id: randomUUID(),
      subject_id: subjects[i % subjects.length].id,
      title: `${tag}-Notif-${i + 1}`,
      message: `Reminder ${i + 1}`,
      target_at: new Date(Date.UTC(2026, 11, 14, i % 24, 0, 0)).toISOString(),
      is_read: i % 2 === 0,
      dismissed: i % 5 === 0,
    }));
    data(await admin.from('notifications').insert(notifRows));

    const docIds = [];
    const client = createClient(LOCAL_API, status.PUBLISHABLE_KEY, clientOpts);
    data(await client.auth.signInWithPassword({ email, password }));

    for (let i = 0; i < seedConfig.documents; i += 1) {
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

  const accounts = [];
  // Seed in bounded batches of 5 to avoid overwhelming auth signup during setup.
  for (let offset = 0; offset < accountCount; offset += 5) {
    const batchSize = Math.min(5, accountCount - offset);
    const seeded = await Promise.all(
      Array.from({ length: batchSize }, (_, k) => seedAccount(offset + k)),
    );
    accounts.push(...seeded);
  }

  async function executePass(phase) {
    const latencies = {
      deckSummary: [],
      flashcardsPage: [],
      flashcardsDeepPage: [],
      calendarRange: [],
      notificationCounts: [],
      documentSearch: [],
      indexStatus: [],
      crossAccountRetry: [],
    };
    let errorCount = 0;
    let isolationErrors = 0;

    async function timed(bucket, fn) {
      const t0 = performance.now();
      try {
        return await fn();
      } catch (err) {
        errorCount += 1;
        throw err;
      } finally {
        bucket.push(performance.now() - t0);
      }
    }

    const totalCalls = accounts.length * roundsPerAccount * 8;
    await Promise.all(
      accounts.map(async (acct, i) => {
        const peer = accounts[(i + 1) % accounts.length];
        for (let round = 0; round < roundsPerAccount; round += 1) {
          // Wave 1: concurrent initial workspace reads per active user session
          await Promise.all([
            timed(latencies.deckSummary, async () => {
              const res = data(await acct.client.rpc('get_flashcard_deck_summary', { p_today: today }));
              if (res.totalCards !== seedConfig.flashcards || res.totalDueCount !== seedConfig.dueFlashcards) {
                isolationErrors += 1;
                throw new Error(`Unexpected deck summary for ${acct.tag}`);
              }
            }),
            timed(latencies.calendarRange, async () => {
              const rows = data(
                await acct.client.rpc('list_calendar_events', {
                  p_from: calFrom,
                  p_through: calThrough,
                }),
              );
              if (rows.length !== seedConfig.calendarEvents || !rows.every((r) => r.title.startsWith(`${acct.tag}-`))) {
                isolationErrors += 1;
                throw new Error(`Calendar range isolation violation for ${acct.tag}`);
              }
            }),
            timed(latencies.notificationCounts, async () => {
              const counts = data(await acct.client.rpc('get_notification_counts'));
              const expectedActive = seedConfig.notifications - Math.ceil(seedConfig.notifications / 5);
              if (counts.all !== expectedActive) {
                isolationErrors += 1;
                throw new Error(`Notification count mismatch: got ${counts.all}, expected ${expectedActive}`);
              }
            }),
            timed(latencies.indexStatus, async () => {
              const rows = data(
                await acct.client.rpc('get_documents_index_status', {
                  p_document_ids: [...acct.docIds, ...peer.docIds],
                }),
              );
              if (rows.length !== acct.docIds.length || !rows.every((r) => acct.docIds.includes(r.document_id))) {
                isolationErrors += 1;
                throw new Error(`Index status isolation violation for ${acct.tag}`);
              }
            }),
          ]);

          // Wave 2: follow-up pagination, deep page, library search, and cross-account denial check
          await Promise.all([
            timed(latencies.flashcardsPage, async () => {
              const rows = data(await acct.client.rpc('list_flashcards_page', { p_today: today, p_limit: 50 }));
              if (rows.length !== 51 || !rows.every((r) => r.owner_id === acct.user.id && r.front.startsWith(`${acct.tag}-`))) {
                isolationErrors += 1;
                throw new Error(`Flashcard page isolation violation for ${acct.tag}`);
              }
            }),
            timed(latencies.flashcardsDeepPage, async () => {
              const p1 = data(await acct.client.rpc('list_flashcards_page', { p_today: today, p_limit: 50 }));
              const c1 = p1[49];
              const p2 = data(
                await acct.client.rpc('list_flashcards_page', {
                  p_today: today,
                  p_limit: 50,
                  p_cursor_created_at: c1.created_at,
                  p_cursor_id: c1.id,
                }),
              );
              const c2 = p2[49];
              const p3 = data(
                await acct.client.rpc('list_flashcards_page', {
                  p_today: today,
                  p_limit: 50,
                  p_cursor_created_at: c2.created_at,
                  p_cursor_id: c2.id,
                }),
              );
              if (p3.length !== 50 || !p3.every((r) => r.owner_id === acct.user.id && r.front.startsWith(`${acct.tag}-`))) {
                isolationErrors += 1;
                throw new Error(`Deep flashcard page violation for ${acct.tag}`);
              }
            }),
            timed(latencies.documentSearch, async () => {
              const rows = data(
                await acct.client.rpc('search_attachable_library_documents', {
                  p_search: `${acct.tag}-Doc-${seedConfig.documents}`,
                  p_limit: 25,
                }),
              );
              if (rows.length !== 1 || rows[0].id !== acct.docIds[seedConfig.documents - 1]) {
                isolationErrors += 1;
                throw new Error(`Attachable document search mismatch for ${acct.tag}`);
              }
            }),
            timed(latencies.crossAccountRetry, async () => {
              const res = data(await peer.client.rpc('retry_document_index', { p_document_id: acct.docIds[0] }));
              if (res.error !== 'not_found') {
                isolationErrors += 1;
                throw new Error(`Cross-account retry not rejected for ${peer.tag}`);
              }
            }),
          ]);
        }
      }),
    );

    const queue = readQueueMetrics(target, accounts.flatMap((a) => a.docIds));
    const p50_ms = Object.fromEntries(Object.entries(latencies).map(([k, v]) => [k, percentile(v, 50)]));
    const p95_ms = Object.fromEntries(Object.entries(latencies).map(([k, v]) => [k, percentile(v, 95)]));
    return {
      phase,
      accounts: accountCount,
      concurrent_calls: totalCalls,
      errors: errorCount,
      isolation_errors: isolationErrors,
      queue,
      p50_ms,
      p95_ms,
    };
  }

  const cold = await executePass('cold');
  const warm = await executePass('warm');
  return { cold, warm };
}

const DEFAULT_SEED = {
  subjects: 5,
  flashcards: 150,
  dueFlashcards: 90,
  calendarEvents: 30,
  notifications: 60,
  documents: 6,
};

test('concurrent two-account workspace load benchmark enforces strict isolation and bounded latency', async (t) => {
  const { target, status } = readVerifiedSupabaseStatus();
  const { cold, warm } = await runTierBenchmark({
    target,
    status,
    accountCount: 2,
    roundsPerAccount: 3,
    seedConfig: DEFAULT_SEED,
    registerCleanup: (fn) => t.after(fn),
  });

  console.log(
    JSON.stringify({
      benchmark: 'concurrent-two-account-workspace',
      hardware: {
        cpu: os.cpus()[0]?.model ?? 'unknown',
        cores: os.cpus().length,
        memoryGb: Number((os.totalmem() / (1024 ** 3)).toFixed(1)),
      },
      seedPerAccount: DEFAULT_SEED,
      cold,
      warm,
    }),
  );

  for (const pass of [cold, warm]) {
    assert.equal(pass.errors, 0);
    assert.equal(pass.isolation_errors, 0);
    assert.ok(pass.p95_ms.deckSummary < 1000, `${pass.phase} deckSummary p95 too slow: ${pass.p95_ms.deckSummary}ms`);
    assert.ok(pass.p95_ms.flashcardsPage < 1000, `${pass.phase} flashcardsPage p95 too slow: ${pass.p95_ms.flashcardsPage}ms`);
    assert.ok(pass.p95_ms.indexStatus < 1000, `${pass.phase} indexStatus p95 too slow: ${pass.p95_ms.indexStatus}ms`);
    assert.ok(pass.p95_ms.crossAccountRetry < 1000, `${pass.phase} crossAccountRetry p95 too slow: ${pass.p95_ms.crossAccountRetry}ms`);
  }
});

const TIERS_ENV = process.env.GETSTUDY_BENCH_TIERS?.trim();
if (TIERS_ENV) {
  const tiers = TIERS_ENV.split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n >= 2 && n <= 50);

  test(`multi-tier workspace capacity benchmark (${tiers.join(', ')} accounts, cold & warm)`, async (t) => {
    const { target, status } = readVerifiedSupabaseStatus();
    const results = [];
    for (const count of tiers) {
      const cleanups = [];
      try {
        const res = await runTierBenchmark({
          target,
          status,
          accountCount: count,
          roundsPerAccount: 1,
          seedConfig: DEFAULT_SEED,
          registerCleanup: (fn) => cleanups.push(fn),
        });
        assert.equal(res.cold.errors, 0);
        assert.equal(res.cold.isolation_errors, 0);
        assert.equal(res.warm.errors, 0);
        assert.equal(res.warm.isolation_errors, 0);
        results.push({ accounts: count, ...res });
      } finally {
        for (const fn of cleanups) {
          await fn();
        }
      }
    }
    console.log(
      JSON.stringify(
        {
          benchmark: 'multi-tier-workspace-capacity',
          hardware: {
            cpu: os.cpus()[0]?.model ?? 'unknown',
            cores: os.cpus().length,
            memoryGb: Number((os.totalmem() / (1024 ** 3)).toFixed(1)),
          },
          seedPerAccount: DEFAULT_SEED,
          results,
        },
        null,
        2,
      ),
    );
  });
}
