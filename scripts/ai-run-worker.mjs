import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { createClient } from '@supabase/supabase-js';
import { localEngine } from './ai-fixture-parser.mjs';

// Operator-only. Neither Next nor the student client has a worker credential.
export function localWorker() {
  const status = JSON.parse(execFileSync(process.env.SUPABASE_CLI || 'supabase',['status','-o','json'],{
    env:{...process.env,DOCKER_HOST:localEngine,DOCKER_CONTEXT:''},
    windowsHide:true,encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:8000,
  }));
  if (status.API_URL !== 'http://127.0.0.1:55421' || !status.SERVICE_ROLE_KEY) throw Error();
  return createClient(status.API_URL,status.SERVICE_ROLE_KEY,{
    auth:{persistSession:false,autoRefreshToken:false},
    global:{fetch:(input,init)=>fetch(input,{...init,redirect:'error',signal:AbortSignal.timeout(3000)})},
  });
}

async function processOne(db) {
  const {data:job} = await db.rpc('course_ai_claim_run',{}).throwOnError();
  if (job === null) return 'idle';
  if (job.state === 'failed') return 'failed';
  if (job.state !== 'running' || typeof job.runId !== 'string' || ![1,2].includes(job.attempt)) throw Error();
  const {data:done} = await db.rpc('course_ai_finish_run',{
    p_run:job.runId,p_attempt:job.attempt,
  }).throwOnError();
  return done ? 'completed' : 'not_published';
}

export async function runWorker(once) {
  const db = localWorker();
  do {
    const state = await processOne(db);
    if (once || state !== 'idle') console.log(JSON.stringify({state}));
    if (!once && state === 'idle') await sleep(600);
  } while (!once);
}
