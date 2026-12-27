import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  MAX_CLIENT_PREFLIGHT_HASH_BYTES,
  computeBlobSha256Hex,
  createSequentialHashRunner,
  describeDuplicateIndexStatus,
  isDuplicateMatchStillCurrent,
  isValidSha256Hex,
  parseOwnerDuplicateMatch,
} from '../src/lib/workspace/documentDedup.ts';

test('isValidSha256Hex validates canonical lowercase 64-hex digests only', () => {
  const valid = createHash('sha256').update('getstudy-pdf-bytes').digest('hex');
  assert.equal(isValidSha256Hex(valid), true);
  assert.equal(isValidSha256Hex(valid.toUpperCase()), false);
  assert.equal(isValidSha256Hex(valid.slice(0, 63)), false);
  assert.equal(isValidSha256Hex('z'.repeat(64)), false);
  assert.equal(isValidSha256Hex(null), false);
  assert.equal(isValidSha256Hex(undefined), false);
});

test('computeBlobSha256Hex matches Node crypto sha256, rejects empty blobs, and enforces mobile maxBytes cap', async () => {
  assert.equal(MAX_CLIENT_PREFLIGHT_HASH_BYTES, 20 * 1024 * 1024);

  const payload = '%PDF-1.4\n1 0 obj\n<< /Title (Analyse Bac) >>\nendobj\n';
  const expected = createHash('sha256').update(payload, 'utf8').digest('hex');
  const blob = new Blob([payload], { type: 'application/pdf' });

  const computed = await computeBlobSha256Hex(blob);
  assert.equal(computed, expected);

  // Empty blob returns null
  assert.equal(await computeBlobSha256Hex(new Blob([])), null);

  // Exceeding maxBytes fails open cleanly (returns null instead of allocating arrayBuffer)
  assert.equal(await computeBlobSha256Hex(blob, 10), null);
});

test('createSequentialHashRunner bounds hashing concurrency to 1 and skips cancelled/disposed tasks', async () => {
  const runner = createSequentialHashRunner();
  let active = 0;
  let maxConcurrent = 0;
  const executed = [];

  const p1 = runner.enqueue({
    run: async () => {
      active += 1;
      maxConcurrent = Math.max(maxConcurrent, active);
      await new Promise((r) => setTimeout(r, 20));
      executed.push('file-1');
      active -= 1;
      return 'h1';
    },
  });

  // Task 2 is cancelled before task 1 finishes — must NOT execute
  let task2Cancelled = false;
  const p2 = runner.enqueue({
    isCancelled: () => task2Cancelled,
    run: async () => {
      executed.push('file-2');
      return 'h2';
    },
  });
  task2Cancelled = true;

  const p3 = runner.enqueue({
    run: async () => {
      active += 1;
      maxConcurrent = Math.max(maxConcurrent, active);
      await new Promise((r) => setTimeout(r, 10));
      executed.push('file-3');
      active -= 1;
      return 'h3';
    },
  });

  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(maxConcurrent, 1, 'browser hashing concurrency must never exceed 1');
  assert.deepEqual(executed, ['file-1', 'file-3']);
  assert.equal(r1, 'h1');
  assert.equal(r2, null);
  assert.equal(r3, 'h3');

  // After dispose(), new tasks return null immediately without executing
  runner.dispose();
  const r4 = await runner.enqueue({
    run: async () => {
      executed.push('file-4');
      return 'h4';
    },
  });
  assert.equal(r4, null);
  assert.deepEqual(executed, ['file-1', 'file-3']);
});

test('parseOwnerDuplicateMatch normalizes hash_verified and storage identity fields safely', () => {
  assert.equal(parseOwnerDuplicateMatch(null), null);
  assert.equal(parseOwnerDuplicateMatch([]), null);
  assert.equal(parseOwnerDuplicateMatch([{ document_id: '', title: 'Bad' }]), null);

  const verified = parseOwnerDuplicateMatch([
    {
      document_id: '11111111-1111-4111-8111-111111111111',
      title: 'Linear Algebra Ch. 04',
      file_name: 'Linear_Algebra_Ch04.pdf',
      index_status: 'ready',
      can_retry: false,
      hash_verified: true,
      storage_object_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      storage_version: 'v1',
      created_at: '2026-12-27T18:00:00Z',
    },
  ]);
  assert.deepEqual(verified, {
    documentId: '11111111-1111-4111-8111-111111111111',
    title: 'Linear Algebra Ch. 04',
    fileName: 'Linear_Algebra_Ch04.pdf',
    indexStatus: 'ready',
    canRetry: false,
    hashVerified: true,
    storageObjectId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    storageVersion: 'v1',
    createdAt: '2026-12-27T18:00:00Z',
  });

  // Missing hash_verified defaults fail-closed to false (provisional)
  const provisional = parseOwnerDuplicateMatch([
    {
      document_id: '22222222-2222-4222-8222-222222222222',
      title: '',
      file_name: 'notes.pdf',
      index_status: 'unexpected_value',
      can_retry: true,
    },
  ]);
  assert.equal(provisional?.title, 'notes.pdf');
  assert.equal(provisional?.indexStatus, 'not_indexed');
  assert.equal(provisional?.hashVerified, false);
  assert.equal(provisional?.canRetry, true);
});

test('isDuplicateMatchStillCurrent detects deleted documents, replaced storage versions, or lost verification', () => {
  const original = {
    documentId: '11111111-1111-4111-8111-111111111111',
    title: 'Maths.pdf',
    fileName: 'Maths.pdf',
    indexStatus: 'ready',
    canRetry: false,
    hashVerified: true,
    storageObjectId: 'obj-1',
    storageVersion: 'ver-1',
    createdAt: '2026-12-27T18:00:00Z',
  };

  assert.equal(isDuplicateMatchStillCurrent(original, { ...original }), true);
  assert.equal(isDuplicateMatchStillCurrent(original, null), false);
  assert.equal(isDuplicateMatchStillCurrent(original, { ...original, documentId: 'other-id' }), false);
  assert.equal(isDuplicateMatchStillCurrent(original, { ...original, storageObjectId: 'obj-2' }), false);
  assert.equal(isDuplicateMatchStillCurrent(original, { ...original, storageVersion: 'ver-2' }), false);
  assert.equal(isDuplicateMatchStillCurrent(original, { ...original, hashVerified: false }), false);
});

test('describeDuplicateIndexStatus shows Already indexed ONLY when hashVerified is true', () => {
  // Worker-verified matches
  assert.equal(describeDuplicateIndexStatus('ready', true).label, 'Already indexed · Ready to use');
  assert.equal(describeDuplicateIndexStatus('ready', true).tone, 'ready');
  assert.equal(describeDuplicateIndexStatus('indexing', true).label, 'Already in your library · Indexing');
  assert.equal(describeDuplicateIndexStatus('failed', true).label, 'Already in your library · Indexing failed');

  // Provisional client-only hashes MUST NEVER claim "Already indexed"
  for (const status of ['ready', 'not_indexed', 'unsupported']) {
    const res = describeDuplicateIndexStatus(status, false);
    assert.doesNotMatch(res.label, /Already indexed/i);
    assert.match(res.label, /Possible duplicate/i);
  }
  assert.match(describeDuplicateIndexStatus('indexing', false).label, /Possible duplicate/i);
  assert.match(describeDuplicateIndexStatus('failed', false).label, /Possible duplicate/i);
});
