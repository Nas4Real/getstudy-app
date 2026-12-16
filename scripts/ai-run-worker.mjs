import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { createClient } from '@supabase/supabase-js';
import { localEngine } from './ai-fixture-parser.mjs';

// Operator-only. Neither Next nor the student client has a worker credential.
export function localWorker() {
  const status = JSON.parse(execFileSync(process.env.SUPABASE_CLI || 'supabase', ['status', '-o', 'json'], {
    env: { ...process.env, DOCKER_HOST: localEngine, DOCKER_CONTEXT: '' },
    windowsHide: true,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 8000,
  }));
  if (status.API_URL !== 'http://127.0.0.1:55421' || !status.SERVICE_ROLE_KEY) throw Error();
  return createClient(status.API_URL, status.SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: (input, init) => fetch(input, { ...init, redirect: 'error', signal: AbortSignal.timeout(3000) }) },
  });
}

/**
 * Lease-fenced, ack-after-commit worker step (T6.1 / F55):
 *   1. Claims next due job with monotonic fencing token (`attempt` 1..2).
 *   2. Optionally executes external work WITHOUT holding any DB transaction/lock.
 *   3. Commits result atomically via `course_ai_finish_run` guarded by exact `(runId, attempt)`.
 *   4. Invokes optional queue `ack(job)` ONLY after DB commit confirms `done === true`.
 *      If worker crashes before commit or lease was stolen (`done === false`), ack is NEVER called
 *      and zero duplicate publications occur.
 */
export async function processClaimedRun(db, options = {}) {
  const { data: job } = await db.rpc('course_ai_claim_run', {}).throwOnError();
  if (job === null) return { state: 'idle', acked: false };
  if (job.state === 'failed') return { state: 'failed', acked: false };
  if (job.state !== 'running' || typeof job.runId !== 'string' || ![1, 2].includes(job.attempt)) {
    throw new Error('invalid_claimed_run_payload');
  }

  if (typeof options.beforeCommit === 'function') {
    await options.beforeCommit(job);
  }

  const { data: done } = await db.rpc('course_ai_finish_run', {
    p_run: job.runId,
    p_attempt: job.attempt,
  }).throwOnError();

  if (done === true) {
    if (typeof options.ack === 'function') {
      await options.ack(job);
      return { state: 'completed', runId: job.runId, attempt: job.attempt, acked: true };
    }
    return { state: 'completed', runId: job.runId, attempt: job.attempt, acked: false };
  }
  return { state: 'not_published', runId: job.runId, attempt: job.attempt, acked: false };
}

async function processOne(db) {
  const res = await processClaimedRun(db);
  return res.state;
}

export async function runWorker(once) {
  const db = localWorker();
  do {
    const state = await processOne(db);
    if (once || state !== 'idle') console.log(JSON.stringify({ state }));
    if (!once && state === 'idle') await sleep(600);
  } while (!once);
}
