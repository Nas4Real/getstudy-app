import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { publishFixture } from './publish-ai-fixture.mjs';

export async function exerciseRuns(t, {student, api, origin, admin, value}) {
  const alice = await student(t);
  const bob = await student(t);
  const doc = value(await alice.db.from('documents').insert({
    title:'Exercices',file_name:'runs.pdf',category:'course_notes',
  }).select('id,storage_path').single());
  const bucket = alice.db.storage.from('study-documents');
  const pdf = execFileSync('python',['-I','-B','workers/course_text/fixture.py']);
  value(await bucket.upload(doc.storage_path,pdf,{contentType:'application/pdf'}));
  const account = async () => (await api(200,alice.cookie,'account/export','')).records;
  const unindexed = await account();
  assert.equal(unindexed.documents[0].id,doc.id);
  assert.equal(unindexed.documents[0].file,null,'no portable source before publication');
  const {version} = await publishFixture(admin,alice.user.id,doc.id);
  const input = () => ({clientRequestId:randomUUID(),documentId:doc.id,sourceVersion:version,message:'Exercice 12'});
  let cookie = alice.cookie;
  const enqueue = (body=input()) => api(202,cookie,'runs',body,{prefer:'respond-async'});
  const events = (id,cursor='0',session=cookie) => fetch(origin + '/api/assistant/runs/' + id + '/events',{
    headers:{origin,cookie:session,'Last-Event-ID':cursor},signal:AbortSignal.timeout(18000),
  });
  const claim = async id => value(await admin.rpc('course_ai_claim_run',{p_run:id}));
  const finish = async id => value(await admin.rpc('course_ai_finish_run',{p_run:id,p_attempt:1}));
  const first = input();
  const [pending,duplicate] = await Promise.all([enqueue(first),enqueue(first)]);
  assert.deepEqual(pending,duplicate);
  assert.equal(pending.state,'queued');
  assert.deepEqual(pending.citations,[]);
  const id = pending.runId;
  const queued = (await account()).run_jobs[0];
  assert.equal(queued.runId,id);
  assert.equal(queued.state,'queued');
  assert.deepEqual(Object.keys(queued).sort(),['admittedAt','documentId','outcome','runId','sourceVersion','state']);
  const stop = 'runs/' + id + '/cancel';
  await api(409,alice.cookie,'runs',{...first,message:'changed'});
  await api(401,'',stop,'');
  await api(403,alice.cookie,stop,'',{origin:''});
  await api(400,alice.cookie,stop,{ownerId:alice.user.id});
  await api(404,bob.cookie,stop,'');
  assert.equal((await events(id,'0',bob.cookie)).status,404);
  assert.equal((await events(id,'-1')).status,400);
  assert.equal((await events(id,'4')).status,409);
  const stream = await events(id);
  assert.equal(stream.status,200);
  assert.match(stream.headers.get('content-type'),/^text\/event-stream/);
  assert.match(stream.headers.get('cache-control'),/no-store/);
  const reader = stream.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value),/id: 1\n/);
  await reader.cancel();
  assert.equal((await claim(id)).attempt,1,'disconnect does not stop work');
  const [left,right] = await Promise.all([api(200,alice.cookie,stop,''),api(200,alice.cookie,stop,'')]);
  assert.equal(left.state,'cancelled');
  assert.equal((await account()).run_jobs[0].state,'cancelled');
  assert.deepEqual(left,right);
  assert.equal(await finish(id),false);
  assert.deepEqual(await api(200,alice.cookie,'runs',first),left);
  const replay = await (await events(id,'1')).text();
  assert.deepEqual([...replay.matchAll(/^id: (\d+)$/gm)].map(m=>m[1]),['2','3']);
  assert.match(replay,/cancelled/);
  assert.equal((await events(id,'3')).status,204);

  const next = await enqueue();
  const live = await events(next.runId);
  const body = live.text();
  const worker = await promisify(execFile)(process.execPath,['scripts/getstudy-ai.mjs','worker-once'],
    {timeout:12000,windowsHide:true});
  assert.deepEqual(JSON.parse(worker.stdout),{state:'completed'});
  const complete = await api(200,alice.cookie,'runs/' + next.runId);
  assert.equal(complete.citations[0].page,1);
  const frames = (await body).split('\n\n').filter(f=>f.startsWith('id:'));
  assert.equal(frames.length,3);
  assert.doesNotMatch(frames[0]+frames[1],/photosynthèse/);
  assert.match(frames[2],/photosynthèse/);
  assert.deepEqual(await api(200,alice.cookie,'runs/'+next.runId+'/cancel',''),complete);

  const revoked = await enqueue();
  const watch = await events(revoked.runId);
  const watching = watch.text();
  assert.equal((await claim(revoked.runId)).attempt,1);
  assert.equal((await alice.db.auth.signOut()).error,null);
  assert.equal(await finish(revoked.runId),false);
  const end = await watching;
  assert.match(end,/event: unavailable/);
  assert.doesNotMatch(end,/photosynthèse|citations/);
  cookie = await alice.signIn();
  assert.equal((await api(200,cookie,'runs/'+revoked.runId)).state,'failed');

  const last = await enqueue();
  const blocked = await events(last.runId);
  const read = blocked.text();
  value(await bucket.remove([doc.storage_path]));
  assert.match(await read,/event: unavailable/);
  assert.equal((await events(next.runId)).status,404);
  assert.equal(await claim(last.runId),null);
}
