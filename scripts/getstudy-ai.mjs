import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../',import.meta.url));
const origin = 'http://127.0.0.1:3124';
const usage = [
  'node scripts/getstudy-ai.mjs doctor     read-only local fixture readiness',
  'node scripts/getstudy-ai.mjs evaluate   run disposable student tests on local Supabase and port 3124',
  'node scripts/getstudy-ai.mjs worker-once   process one available local pilot run',
  'node scripts/getstudy-ai.mjs worker        poll for local pilot runs until interrupted',
  'node scripts/getstudy-ai.mjs upload-once   verify one submitted synthetic upload',
  'node scripts/getstudy-ai.mjs cleanup-once  reconcile one expired or rejected synthetic upload',
  'node scripts/getstudy-ai.mjs journal-checkpoint <initial|previous-sha256>  checkpoint local fixture denials',
  'node scripts/getstudy-ai.mjs journal-check <sha256>  compare detached checkpoint with local records',
  'node scripts/getstudy-ai.mjs recovery-drill  rehearse journal replay in rolled-back transactions',
  'node scripts/getstudy-ai.mjs rag-eval   run rolled-back local Postgres L2 synthetic dev benchmark',
  'node scripts/getstudy-ai.mjs eval-digest  compute canonical Studio governance evaluation digest (synthetic dev only)',
  'node scripts/getstudy-ai.mjs l4-readiness  read-only local L4 preflight audit (never approves production launch)',
].join('\n');

async function doctor() {
  const nextBuild = existsSync(new URL('../.next/BUILD_ID',import.meta.url));
  let fixtureServer = false;
  try {
    const response = await fetch(origin + '/api/assistant/runs',{
      method:'POST', headers:{origin,'content-type':'application/json'}, body:'{}',
      signal:AbortSignal.timeout(3000), redirect:'error',
    });
    fixtureServer = response.status === 401 && (await response.json()).error === 'sign_in_required';
  } catch { /* Offline is a valid local diagnostic outcome. */ }
  return {
    nextBuild, fixtureServer,
    // Fixed capabilities of this harness only. Never report provider balances
    // or infer actual usage from missing accounting data.
    policy:{mode:'fixture',allowedEndpoints:[],externalSpendLimitUsd:'0',domainWrites:false,privateCache:false},
  };
}

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--help') {
  console.log(usage);
} else if (args.length === 1 && args[0] === 'doctor') {
  console.log(JSON.stringify(await doctor(),null,2));
} else if ((args.length===1 && args[0]==='recovery-drill') ||
  (args.length===2 && ['journal-checkpoint','journal-check'].includes(args[0]) &&
    (/^[a-f0-9]{64}$/.test(args[1]) || (args[0]==='journal-checkpoint' && args[1]==='initial')))) {
  try {
    const {recoveryDrill,journalCommand} = await import('./ai-recovery.mjs');
    const report = args[0]==='recovery-drill' ? recoveryDrill() : journalCommand(...args);
    console.log(JSON.stringify(report));
    if (['mismatch','cleanup_required'].includes(report.state)) process.exitCode = 1;
  } catch {
    console.error('Recovery check failed. Keep access closed and verify the local stack, journal and independent pin.');
    process.exitCode = 1;
  }
} else if (args.length === 1 && ['upload-once','cleanup-once'].includes(args[0])) {
  try {
    const {localWorker} = await import('./ai-run-worker.mjs');
    const {processUpload,cleanUpload} = await import('./ai-upload-worker.mjs');
    const client = localWorker();
    const result = args[0] === 'upload-once' ? await processUpload(client) : {cleaned:await cleanUpload(client)};
    console.log(JSON.stringify(result));
  } catch {
    console.error('Local upload worker unavailable. Check the fixture stack and lease before retrying.');
    process.exitCode = 1;
  }
} else if (args.length === 1 && ['worker','worker-once'].includes(args[0])) {
  try {
    const {runWorker} = await import('./ai-run-worker.mjs');
    await runWorker(args[0] === 'worker-once');
  } catch {
    console.error('Local worker unavailable. Unfinished runs remain subject to their original deadlines.');
    process.exitCode = 1;
  }
} else if (args.length === 1 && args[0] === 'rag-eval') {
  try {
    const { runLocalSqlEval } = await import('./ai-l2-eval.mjs');
    console.log(JSON.stringify(runLocalSqlEval(), null, 2));
  } catch {
    console.error('Local L2 retrieval evaluation unavailable. Verify the local Postgres container and course_ai schema.');
    process.exitCode = 1;
  }
} else if (args.length === 1 && args[0] === 'eval-digest') {
  try {
    const { runLocalSqlEval, buildStudioEvalDigest } = await import('./ai-l2-eval.mjs');
    console.log(JSON.stringify(buildStudioEvalDigest(runLocalSqlEval(), 'fr-dev-30'), null, 2));
  } catch {
    console.error('Local Studio evaluation digest unavailable. Verify the local Postgres container and course_ai schema.');
    process.exitCode = 1;
  }
} else if (args.length === 1 && args[0] === 'l4-readiness') {
  try {
    const { runLocalL4Readiness } = await import('./ai-l4-readiness.mjs');
    const report = runLocalL4Readiness();
    console.log(JSON.stringify(report, null, 2));
    if (!report.localAutomatedPassed) process.exitCode = 1;
  } catch {
    console.error('Local L4 readiness preflight unavailable. Verify the local workspace and Postgres container.');
    process.exitCode = 1;
  }
} else if (args.length === 1 && args[0] === 'evaluate') {
  const status = await doctor();
  if (!status.fixtureServer) {
    console.error('Start the isolated GetStudy fixture preview on port 3124 first.');
    process.exitCode = 1;
  } else {
    const env = Object.fromEntries(['PATH','SystemRoot','USERPROFILE','HOME','TEMP','TMP','LOCALAPPDATA','SUPABASE_CLI']
      .filter(key=>process.env[key]).map(key=>[key,process.env[key]]));
    const result = spawnSync(process.execPath,['--test','scripts/test-course-ai.mjs'],{
      cwd:root, stdio:'inherit', windowsHide:true, env:{...env,GETSTUDY_TEST_PORT:'3124'},
    });
    process.exitCode = result.status ?? 1;
  }
} else {
  console.error(usage);
  process.exitCode = 2;
}
