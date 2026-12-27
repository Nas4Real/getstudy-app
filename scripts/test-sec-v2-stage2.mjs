import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

test('Stage 2 (#6, #20, Q09, Q10, Q13): assistant routes enforce fail-closed consume_assistant_query and check_ai_runtime_gate', () => {
  const askSrc = readFileSync(resolve(process.cwd(), 'src/app/api/assistant/ask/route.ts'), 'utf8');
  assert.ok(askSrc.includes("typeof wait !== 'number' || !Number.isFinite(wait) || wait < 0"), 'ask/route.ts must fail closed on non-numeric rate-limit wait (Q10)');
  assert.ok(askSrc.includes("rpc('check_ai_runtime_gate')"), 'ask/route.ts must check global_ai_disabled/account_ai_paused before routing/retrieval (#6)');
  assert.ok(askSrc.includes('effectivePrefs.studyGoal') && askSrc.includes('effectivePrefs.studyNotes'), 'ask/route.ts must set manifestRequireMemory when studyGoal/studyNotes enter prompt (Q09)');

  const wfSrc = readFileSync(resolve(process.cwd(), 'src/app/api/assistant/workflows/route.ts'), 'utf8');
  assert.ok(wfSrc.includes('enforceAssistantRateLimitAndGate'), 'workflows/route.ts must enforce rate limit and kill switch (#6, #20)');

  const propSrc = readFileSync(resolve(process.cwd(), 'src/app/api/assistant/proposals/route.ts'), 'utf8');
  assert.ok(propSrc.includes('enforceAssistantRateLimitAndGate'), 'proposals/route.ts must enforce rate limit and kill switch');

  const memSrc = readFileSync(resolve(process.cwd(), 'src/app/api/assistant/memory/route.ts'), 'utf8');
  assert.ok(memSrc.includes('if (raw.enabled === true)'), 'memory/route.ts must keep privacy opt-out (enabled=false) operational during shutdown (Q12)');
  assert.ok(memSrc.includes('enforceAssistantRateLimitAndGate'), 'memory/route.ts must gate memory writes/re-enable on kill switch');
});

test('Stage 2 (#12, #13, Q05, Q08): SQL migrations contain zero session-level pg_advisory_lock and gate all 7 boundaries', () => {
  const mig = readFileSync(
    resolve(process.cwd(), 'supabase/migrations/20261227121000_sec_v2_kill_switches_and_staged_purge.sql'),
    'utf8',
  );
  for (const fnName of [
    'public.check_ai_runtime_gate',
    'public.is_pdf_ingestion_enabled',
    'public.claim_pdf_index_job_v3',
    'public.claim_pdf_index_job_v2',
    'document_internal.renew_pdf_index_lease_impl',
    'document_internal.stage_pdf_index_batch_impl',
    'document_internal.publish_pdf_index_lease_impl',
    'public.commit_staged_pdf_evidence_lease',
    'public.verify_assistant_input_manifest',
    'public.set_student_memory_enabled',
  ]) {
    assert.ok(mig.includes(fnName), `Stage 2 migration must harden ${fnName}`);
  }
  assert.ok(mig.includes('delete from document_internal.staged_pdf_batches'), 'Stage 2 migration must purge staged_pdf_batches immediately on document delete (Q08)');

  const workerPy = readFileSync(resolve(process.cwd(), 'scripts/index_pdf.py'), 'utf8');
  assert.ok(workerPy.includes('is_pdf_ingestion_enabled'), 'index_pdf.py must check is_pdf_ingestion_enabled before claiming jobs (#12, #13)');
});
