import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { localEngine } from './ai-fixture-parser.mjs';
import { prepareFixture } from './publish-ai-fixture.mjs';

// Advance just this disposable reservation. Keep the separate PGMQ attempt
// alive to reproduce a delayed parser returning after copy-lease takeover.
function expireCopyLease(id) {
  assert.match(id,/^[a-f0-9-]{36}$/);
  execFileSync('docker',['--host',localEngine,'exec','supabase_db_GetStudy',
    'psql','-X','-U','postgres','-v','ON_ERROR_STOP=1','-c',
    "update course_ai.uploads set lease_until=clock_timestamp()-interval '1 second' where document_id='"+id+"'"]);
}

async function recoverSavedCopy({admin,alice,bytes,documentId,value,cleanUpload,api}) {
  const path = alice.user.id+'/'+documentId;
  const acquire = async () => value(await admin.rpc('course_ai_upload_task',{
    p_document:documentId,p_cleanup:false,
  }));
  const original = await acquire();
  value(await admin.storage.from('study-documents').upload(path,bytes,{contentType:'application/pdf'}));
  const {payload} = await prepareFixture(admin,alice.user.id,documentId);
  expireCopyLease(documentId);
  const successor = await acquire();
  assert.notEqual(original.token,successor.token);
  const publish = async uploadToken => value(await admin.rpc('course_ai_publish',{
    ...payload,p_result:{...payload.p_result,uploadToken},
  }));
  assert.equal(await publish(original.token),null,'old upload worker must not publish under successor lease');
  assert.equal(await publish(undefined),null,'pilot upload cannot omit the lease token');
  const sourceVersion = await publish(successor.token);
  assert.ok(sourceVersion);
  const run = await api(200,alice.cookie,'runs',{
    documentId,sourceVersion,clientRequestId:randomUUID(),message:'Exercice 12',
  });
  const {records} = await api(200,alice.cookie,'account/export','');
  assert.equal(records.runs.find(r=>r.runId===run.runId)?.sourceVersion,sourceVersion);
  const saved = records.documents.find(d=>d.id===documentId);
  assert.equal(saved?.file?.sourceVersion,sourceVersion,'published citations need their source during recovery');
  assert.equal(saved.mode,'saved');
  assert.deepEqual(value(await alice.db.from('library_documents').select('id').eq('id',documentId)),[]);
  assert.ok((await alice.db.storage.from('course-ai-staging').download(path)).error);

  // Simulate a crash between publication and removing the staging copy.
  assert.deepEqual(value(await alice.db.storage.from('study-documents').remove([path])),[]);
  assert.deepEqual(value(await alice.db.from('documents').delete().eq('id',documentId).select('id')),[]);
  assert.ok(value(await admin.storage.from('course-ai-staging').download(path)));
  expireCopyLease(documentId);
  assert.equal(await cleanUpload(admin,documentId),true);
  assert.ok((await admin.storage.from('course-ai-staging').download(path)).error);
}

export async function exerciseUploads(t,{student,api,readPdf,admin,value,sha}) {
  const alice = await student(t);
  const bob = await student(t);
  const bytes = execFileSync('python',['-I','-B','workers/course_text/fixture.py']);
  const stage = alice.db.storage.from('course-ai-staging');
  const library = alice.db.storage.from('study-documents');
  const meta = {contentType:'application/pdf'};
  const invoke = (path,status=200,cookie=alice.cookie) => api(status,cookie,path,'');
  const records = async (cookie=alice.cookie) => (await invoke('account/export',200,cookie)).records;
  const request = randomUUID();
  await invoke('uploads/'+request+'/temporary',401,'');
  await api(403,alice.cookie,'uploads/'+request+'/temporary','',{origin:''});
  await api(400,alice.cookie,'uploads/'+request+'/temporary',{owner:bob.user.id});
  const create = 'uploads/'+request+'/temporary';
  const [temp,repeat] = await Promise.all([invoke(create),invoke(create)]);
  assert.deepEqual(temp,repeat);
  assert.equal(temp.mode,'temporary');
  assert.equal(temp.state,'staging');
  await invoke('uploads/'+request+'/saved',409);
  const path = alice.user.id+'/'+temp.documentId;
  const finalize = 'uploads/'+temp.documentId+'/finalize';
  await invoke(finalize,404,bob.cookie);
  await invoke(finalize,409);
  assert.ok((await bob.db.storage.from('course-ai-staging').upload(path,bytes,meta)).error);
  assert.ok((await stage.upload(alice.user.id+'/'+randomUUID(),bytes,meta)).error);
  assert.ok((await library.upload(path,bytes,meta)).error);
  value(await stage.upload(path,bytes,meta));
  assert.ok((await stage.download(path)).error);
  assert.ok((await stage.upload(path,bytes,{...meta,upsert:true})).error);
  await api(404,alice.cookie,'sources/'+temp.documentId);
  assert.deepEqual(await records(),{},'staging is excluded from account export');
  assert.equal((await invoke(finalize)).state,'queued');
  assert.equal((await invoke(finalize)).state,'queued');
  const {processUpload,cleanUpload} = await import('./ai-upload-worker.mjs');
  const published = await processUpload(admin,temp.documentId);
  assert.equal(published.state,'ready');
  assert.equal((await invoke(finalize)).state,'ready');
  const info = await api(200,alice.cookie,'sources/'+temp.documentId);
  assert.equal(info.status,'ready');
  const hidden = async id => {
    for (const table of ['documents','library_documents','document_pdf_passages']) {
      const field = table==='document_pdf_passages'?'document_id':'id';
      assert.deepEqual(value(await alice.db.from(table).select(field).eq(field,id)),[]);
    }
  };
  await hidden(temp.documentId);
  assert.ok((await library.download(path)).error);
  assert.equal(value(await alice.db.rpc('get_document_page_evidence',{
    p_document_id:temp.documentId,p_page:1,
  })),null);
  await readPdf(alice.cookie,temp.documentId,info.sourceVersion,'bytes=0-3',206);
  const run = await api(200,alice.cookie,'runs',{documentId:temp.documentId,sourceVersion:info.sourceVersion,
    clientRequestId:randomUUID(),message:'Exercice 12'});
  assert.equal(run.citations[0].page,1);
  const exportPath = 'sources/'+temp.documentId+'/versions/'+info.sourceVersion+'/export';
  await api(404,bob.cookie,exportPath);
  await api(404,alice.cookie,exportPath.replace(info.sourceVersion,randomUUID()));
  const bundle = await api(200,alice.cookie,exportPath);
  assert.equal(bundle.sha256,sha(bytes));
  assert.deepEqual(Buffer.from(bundle.pdfBase64,'base64'),bytes);
  assert.equal(bundle.pages.length,4);
  assert.equal(bundle.pages[0].text.trim(),run.citations[0].quote.trim());
  const exported = await records();
  assert.deepEqual(exported.documents[0].file,{
    documentId:temp.documentId,sourceVersion:info.sourceVersion,sha256:bundle.sha256,
  });
  assert.equal(exported.documents[0].mode,'temporary');
  assert.equal(exported.runs[0].runId,run.runId);
  assert.deepEqual(exported.runs[0].citations,run.citations);
  assert.doesNotMatch(JSON.stringify(exported),/storage_path|session|fingerprint|jobId|token|events|query_terms/);
  assert.deepEqual(await records(bob.cookie),{});
  assert.doesNotMatch(JSON.stringify(bundle),/storage_path|session_id|fingerprint|jobId|service_role/);
  const saved = await invoke('uploads/'+randomUUID()+'/saved');
  const savedPath = alice.user.id+'/'+saved.documentId;
  value(await stage.upload(savedPath,bytes,meta));
  await invoke('uploads/'+saved.documentId+'/finalize');
  await hidden(saved.documentId);
  assert.equal((await processUpload(admin,saved.documentId)).state,'ready');
  assert.equal(value(await alice.db.from('library_documents').select('id').eq('id',saved.documentId).single()).id,saved.documentId);
  assert.deepEqual(Buffer.from(await value(await library.download(savedPath)).arrayBuffer()),bytes);

  const interrupted = await invoke('uploads/'+randomUUID()+'/saved');
  const interruptedPath = alice.user.id+'/'+interrupted.documentId;
  value(await stage.upload(interruptedPath,bytes,meta));
  await invoke('uploads/'+interrupted.documentId+'/finalize');
  await recoverSavedCopy({admin,alice,bytes,documentId:interrupted.documentId,value,cleanUpload,api});
  assert.deepEqual(Buffer.from(await value(await library.download(interruptedPath)).arrayBuffer()),bytes);
  assert.equal(value(await library.remove([interruptedPath])).length,1);
  assert.deepEqual(value(await alice.db.from('documents').delete().eq('id',interrupted.documentId)
    .select('id')),[{id:interrupted.documentId}]);

  const bad = await invoke('uploads/'+randomUUID()+'/temporary');
  const fake = Buffer.from(bytes);
  fake[800] ^= 1;
  value(await stage.upload(alice.user.id+'/'+bad.documentId,fake,meta));
  await invoke('uploads/'+bad.documentId+'/finalize');
  assert.equal((await processUpload(admin,bad.documentId)).state,'rejected');
  await api(404,alice.cookie,'sources/'+bad.documentId);
  assert.equal(await cleanUpload(admin,bad.documentId),true);

  assert.equal(await cleanUpload(admin,temp.documentId),false);
  assert.equal((await alice.db.auth.signOut()).error,null);
  const fresh = await alice.signIn();
  await api(404,fresh,exportPath);
  await api(404,fresh,'runs/'+run.runId);
  await readPdf(fresh,temp.documentId,info.sourceVersion,'bytes=0-3',404);
  const savedSource = await api(200,fresh,'sources/'+saved.documentId);
  const again = await records(fresh);
  assert.deepEqual(again.documents.map(d=>d.id),[saved.documentId]);
  assert.equal(again.documents[0].file.sourceVersion,savedSource.sourceVersion);
  assert.equal(again.runs,undefined,'new session cannot export temporary evidence');
  assert.equal(savedSource.status,'ready');
  assert.equal((await api(200,fresh,'sources/'+saved.documentId+'/versions/'+savedSource.sourceVersion+'/export'))
    .sha256,sha(bytes));
  assert.equal(await cleanUpload(admin,temp.documentId),true);
  assert.equal(await cleanUpload(admin,saved.documentId),false);
  assert.ok((await admin.storage.from('study-documents').download(path)).error);
  assert.ok((await admin.storage.from('course-ai-staging').download(path)).error);
}
