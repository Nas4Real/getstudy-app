import {createHash,randomUUID} from 'node:crypto';
import {handleEvidence} from '../src/lib/ai/evidence.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {scoreRetrievalRun, corpusSha256} from './ai-l2-eval.mjs';
import {fuseFamilyRrf} from '../src/lib/ai/retrieval.ts';
import {validateTutorDraft} from '../src/lib/ai/tutor-output.ts';
import {evaluateBackupEligibility,validateEndpointApproval} from '../src/lib/ai/gateway-policy.ts';

test('unmatched identifiers cannot widen to semantic candidates',()=>{
  const branches=[{family:'dense',variantId:'e5',candidates:[{id:'nearby',page:2,start:0}]}];
  assert.deepEqual(fuseFamilyRrf(branches,{exactIdentifierHits:[]}),[]);
  assert.equal(fuseFamilyRrf(branches).length,1);
});

test('wrong first page and extra pages are failures even at perfect recall',()=>{
  const c=JSON.parse(readFileSync('scripts/ai-l2-dev-corpus.json','utf8'));
  assert.equal(corpusSha256(c),'69dbb057f1feaca90cb35ca5c71e29800a9cacd7234dc8d653f00a93e1862c3f');
  const rows=c.queries.map(q=>({id:q.id,outcome:q.expectedOutcome,pages:[...q.expectedPages]}));
  const [first,second]=c.queries.filter(q=>q.category==='french_lexical'&&q.expectedPages.length===1)
    .map(q=>rows.find(row=>row.id===q.id));
  first.pages.unshift(first.pages[0]===1?2:1);
  second.pages.push(second.pages[0]===1?2:1);
  const {summary}=scoreRetrievalRun(c,rows);
  assert.equal(summary.macroRecallAt6,1);
  assert.equal(summary.wrongPageCount,2);
  assert.equal(summary.wrongTopPageCount,1);
  assert.equal(summary.unexpectedPageCount,2);
  assert.equal(summary.answerablePassed,19);
});

test('a receipt digest alone cannot authorize invented account facts',()=>{
  const snapshotSha256='a'.repeat(64);
  const blocks=['Trois examens demain','Aucun examen demain'].map(text=>({
    type:'text_block',provenance:'account_receipt',text,snapshotSha256,
  }));
  const out=validateTutorDraft({outcome:'answer',blocks},{canonicalSpans:[],accountSnapshotSha256:snapshotSha256});
  assert.equal(out.blocks.length,0);
});

test('no private free endpoint and no backup with any Retry-After',()=>{
  const endpoint={endpointId:'ep1',provider:'test',modelRevision:'r1',modality:'text',
    capabilityClass:'routine_tutor',region:'eu',retentionPolicy:'zdr',zdrEnforced:true,
    allowDataCollection:false,privateDataApproved:true,inputNanoUsdPerToken:1,outputNanoUsdPerToken:2,
    maxRpm:20,maxTpm:500,maxConcurrency:2,approvalStatus:'approved',expiresAt:'2027-01-01T00:00:00Z'};
  const now=new Date('2026-12-13T00:00:00Z');
  const backup={...endpoint,endpointId:'ep2'};
  const decide=retryAfterSec=>evaluateBackupEligibility({
    kind:'http_error',httpStatus:503,retryAfterSec,priorBackupsUsed:0,
  },endpoint,backup,{now,requiredReserveMicroUsd:10n,remainingBudgetMicroUsd:100n});
  assert.equal(decide(null).allowed,true);
  assert.equal(decide(0).allowed,false);
  assert.equal(validateEndpointApproval({...endpoint,inputNanoUsdPerToken:0,outputNanoUsdPerToken:0},now).ok,false);
});

test('fixture handlers isolate course questions from account reads and validate every response',async t=>{
  const origin='http://127.0.0.1:3124';
  const env={GETSTUDY_AI_FIXTURE_ORIGIN:origin,NEXT_PUBLIC_SUPABASE_URL:'http://127.0.0.1:55421',VERCEL:''};
  for (const [key,val] of Object.entries(env)) {
    const previous=process.env[key];
    t.after(()=>{if(previous===undefined) delete process.env[key]; else process.env[key]=previous});
    process.env[key]=val;
  }
  const sha=text=>createHash('sha256').update(text).digest('hex');
  const input={message:'Explique-moi l’exercice 12',clientRequestId:randomUUID(),documentId:randomUUID(),sourceVersion:randomUUID()};
  const quote='Exercice 12\nLa photosynthèse transforme la lumière en énergie chimique.\n';
  const citation={documentId:input.documentId,sourceVersion:input.sourceVersion,sourceSha256:sha('synthetic'),
    parser:'fixture',start:0,end:[...quote].length,quote,quoteSha256:sha(quote),page:1};
  const run={runId:randomUUID(),state:'completed',outcome:'excerpts',citations:[citation]};
  const calls=[];
  const tutor={kind:'tutor'};
  const tasks={kind:'account-read',resource:'tasks'};
  async function post(action,raw,body,headers={}) {
    const req=new Request(origin,{method:'POST',headers:{origin,host:'127.0.0.1:3124','content-type':'application/json',...headers},body});
    const response=await handleEvidence(req,action,async()=>({
      auth:{getUser:async()=>({data:{user:{is_anonymous:false}}})},
      rpc(name,args) {
        calls.push([name,args]);
        return {abortSignal(){return this},throwOnError:async()=>({data:raw})};
      },
    }));
    assert.match(response.headers.get('cache-control'),/no-store/);
    return [response.status,await response.json()];
  }
  const json=JSON.stringify(input);
  assert.equal((await post(tutor,run,json,{origin:'https://other.test'}))[0],403);
  for(const message of ['Mes tâches','Ajoute une tâche demain']) {
    assert.equal((await post(tutor,run,JSON.stringify({...input,message})))[0],400);
  }
  assert.equal(calls.length,0);
  const [status,answer]=await post(tutor,run,json);
  assert.equal(status,200);
  assert.equal(answer.blocks[0].text,quote);
  assert.equal(answer.blocks[0].citations[0].page,1);
  assert.equal(answer.blocks[0].citations[0].quoteSha256,sha(quote));
  assert.equal(answer.blocks[0].citations[0].end,[...quote].length);
  assert.equal(answer.remoteAttempts,0);
  assert.equal(answer.sections,undefined);
  assert.equal(calls[0][0],'course_ai_run');
  assert.equal((await post(tutor,null,json))[0],404);
  for (const change of [{quote:'other'},{documentId:randomUUID()},{sourceVersion:randomUUID()},{start:2}]) {
    assert.equal((await post(tutor,{...run,citations:[{...citation,...change}]},json))[0],503);
  }
  const miss=await post(tutor,{...run,outcome:'no_evidence',citations:[]},json);
  assert.deepEqual(miss[1].blocks,[]);
  const snapshot={readOnly:true,kind:'tasks',items:[],snapshotSha256:sha('[]'),fetchedAt:'2026-12-13T12:00:00Z'};
  const [read,account]=await post(tasks,snapshot);
  assert.equal(read,200);
  assert.deepEqual(calls.at(-1),['course_ai_fixture_read',{p_kind:'tasks'}]);
  assert.equal(account.receipt.snapshotSha256,snapshot.snapshotSha256);
  assert.equal((await post(tasks,{...snapshot,items:[{}]}))[0],503);
  assert.equal((await post(tasks,snapshot,json))[0],400);
});
