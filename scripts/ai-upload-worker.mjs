import { approvedFixture } from './ai-fixture-parser.mjs';
import { publishFixture } from './publish-ai-fixture.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

async function task(admin, documentId, cleanup) {
  if (admin.supabaseUrl !== 'http://127.0.0.1:55421') throw new Error('local_only');
  const {data} = await admin.rpc('course_ai_upload_task',{
    p_document:documentId,p_cleanup:cleanup,
  }).throwOnError();
  if (data === null) return null;
  if (!uuid.test(data.owner) || !uuid.test(data.documentId) || !uuid.test(data.token) ||
      typeof data.stageOnly !== 'boolean' || (documentId && data.documentId !== documentId)) {
    throw new Error('invalid_upload_task');
  }
  return {...data,path:data.owner+'/'+data.documentId};
}

async function finish(admin, job, result) {
  const {data} = await admin.rpc('course_ai_upload_result',{
    p_document:job.documentId,p_token:job.token,p_result:result,
  }).throwOnError();
  if (data !== true) throw new Error('upload_lease_lost');
}

async function remove(admin, bucket, path) {
  const {error} = await admin.storage.from(bucket).remove([path]);
  if (error) throw new Error('upload_cleanup_failed');
}

export async function processUpload(admin, documentId=null) {
  const job = await task(admin,documentId,false);
  if (!job) return {state:'idle'};
  const {data:blob,error} = await admin.storage.from('course-ai-staging').download(job.path);
  if (error || !blob) throw new Error('staging_unavailable');
  const bytes = blob.size === 2909 ? Buffer.from(await blob.arrayBuffer()) : null;
  if (!approvedFixture(bytes)) {
    await finish(admin,job,'rejected');
    return {state:'rejected'};
  }

  // Create only. A retry after a crash may find the previously copied file.
  // publishFixture downloads that exact generation again, verifies the digest
  // and both parsers, then checks the PGMQ lease before committing.
  const copy = await admin.storage.from('study-documents').upload(job.path,bytes,{
    contentType:'application/pdf',upsert:false,
  });
  if (copy.error && Number(copy.error.statusCode) !== 409) throw new Error('upload_copy_failed');
  await publishFixture(admin,job.owner,job.documentId,job.token);
  await remove(admin,'course-ai-staging',job.path);
  await finish(admin,job,'removed');
  return {state:'ready'};
}

export async function cleanUpload(admin, documentId=null) {
  const job = await task(admin,documentId,true);
  if (!job) return false;
  await remove(admin,'course-ai-staging',job.path);
  if (!job.stageOnly) await remove(admin,'study-documents',job.path);
  await finish(admin,job,'removed');
  return true;
}
