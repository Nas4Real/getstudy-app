import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { parseFixture } from './ai-fixture-parser.mjs';

const execute = promisify(execFile);
const verifier = fileURLToPath(new URL('../workers/course_text/verify_native.py',import.meta.url));

// Dev check only. The current PDFium worker owns the canonical text. A second
// extraction is an experiment and never becomes a second automatic worker.
async function extract(bytes) {
  const candidate = await parseFixture(bytes);
  const check = execute('python', ['-I','-B',verifier], {
    timeout: 60000, windowsHide: true, maxBuffer: 65536,
    env: Object.fromEntries(['PATH','SystemRoot','USERPROFILE','HOME','TEMP','TMP']
      .map(name => [name,process.env[name]])),
  });
  check.child.stdin.on('error', () => check.child.kill());
  check.child.stdin.end(bytes);
  const result = JSON.parse((await check).stdout);
  if (result.pages.length !== candidate.pages.length ||
      candidate.pages.some((p,i) => p.text !== result.pages[i] + '\n')) {
    throw new Error('native_parser_disagreement');
  }
  return {
    parser: result.parser,
    sha256: candidate.sha256,
    geometry: result.geometry,
    pages: candidate.pages.map((p,i) => ({...p,text:result.pages[i]})),
  };
}

export async function prepareFixture(admin, owner, documentId) {
  if (admin.supabaseUrl !== 'http://127.0.0.1:55421') throw new Error('local_only');
  const scope = {p_owner:owner,p_document:documentId};
  const {data:ticket} = await admin.rpc('course_ai_claim',scope).throwOnError();
  if (!ticket || ticket.size !== 2909 || ticket.path !== owner + '/' + documentId) {
    throw new Error('fixture_not_found');
  }
  const {data:blob,error} = await admin.storage.from('study-documents').download(ticket.path);
  if (error || blob.size !== ticket.size) throw new Error('fixture_download_failed');
  const bytes = Buffer.from(await blob.arrayBuffer());
  const result = {...await extract(bytes), jobId:ticket.jobId, attempt:ticket.attempt};
  return {ticket,result,payload:{
    ...scope, p_object:ticket.objectId, p_version:ticket.version,
    p_pdf:bytes.toString('base64'), p_result:result,
  }};
}

export async function publishFixture(admin, owner, documentId, uploadToken) {
  const {ticket,result,payload} = await prepareFixture(admin,owner,documentId);
  if (uploadToken !== undefined) payload.p_result = {...result,uploadToken};
  const {data:version} = await admin.rpc('course_ai_publish',payload).throwOnError();
  if (!version) throw new Error('fixture_lease_lost');
  return {version, result, ticket};
}
