import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { createServerClient } from '@supabase/ssr';
import { createClient } from '@supabase/supabase-js';
import { localEngine } from './ai-fixture-parser.mjs';

const origin = 'http://127.0.0.1:' + Number(process.env.GETSTUDY_TEST_PORT || 3124);
const local = JSON.parse(execFileSync(process.env.SUPABASE_CLI || 'supabase', ['status', '-o', 'json'], {
  env: {...process.env, DOCKER_CONTEXT:'', DOCKER_HOST:localEngine},
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
}));
assert.equal(local.API_URL, 'http://127.0.0.1:55421');
const admin = createClient(local.API_URL, local.SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const value = ({data,error}) => { if (error) throw error; return data; };
const sha = text => createHash('sha256').update(text).digest('hex');

// Inspect persisted rows as a local operator. A student receiving 404 does
// not prove that the old PDF or its derived text has been removed.
function retainedEvidence(documentId, sourceId) {
  for (const id of [documentId,sourceId]) assert.match(id,/^[a-f0-9-]{36}$/);
  const counts = execFileSync('docker',['--host',localEngine,'exec','supabase_db_GetStudy',
    'psql','-XAt','-U','postgres','-v','ON_ERROR_STOP=1','-c',`
      select json_build_object(
        'pdf',(select count(*) from course_ai.sources where id='${sourceId}'),
        'pages',(select count(*) from course_ai.pages where source_id='${sourceId}'),
        'spans',(select count(*) from course_ai.passages where source_id='${sourceId}'),
        'runs',(select count(*) from course_ai.runs where source_id='${sourceId}'),
        'legacy',(select count(*) from public.document_pdf_passages where document_id='${documentId}'),
        'geometry',(select count(*) from document_internal.page_evidence where document_id='${documentId}')
      )`],{encoding:'utf8'});
  return JSON.parse(counts);
}

function removeFixtureJobs(id) {
  assert.match(id,/^[a-f0-9-]{36}$/);
  execFileSync('docker',['--host',localEngine,'exec','supabase_db_GetStudy','psql','-U','postgres','-v','ON_ERROR_STOP=1','-c',
    "select pgmq.delete('getstudy_pdf_index', msg_id) from pgmq.q_getstudy_pdf_index where message->>'document_id'='" + id + "';" +
    "delete from pgmq.a_getstudy_pdf_index where message->>'document_id'='" + id + "'"]);
}

async function student(t) {
  const jar = new Map();
  const db = createServerClient(local.API_URL, local.PUBLISHABLE_KEY || local.ANON_KEY, {
    cookies: {
      getAll: () => Array.from(jar, ([name, value]) => ({name, value})),
      setAll: items => items.forEach(({name, value}) => jar.set(name, value)),
    },
  });
  const email = 'fixture-' + randomUUID() + '@example.com';
  const password = randomUUID() + '!9Q';
  const {user} = value(await admin.auth.admin.createUser({
    email, password, email_confirm: true, app_metadata:{getstudy_ai_fixture:true},
  }));
  t.after(async () => {
    const docs = value(await admin.from('documents').select('id,storage_path').eq('owner_id', user.id));
    if (docs.length) value(await admin.storage.from('course-ai-staging').remove(docs.map(d => d.storage_path)));
    if (docs.length) value(await admin.storage.from('study-documents').remove(docs.map(d => d.storage_path)));
    value(await admin.from('documents').delete().eq('owner_id', user.id));
    for (const {id} of docs) removeFixtureJobs(id);
    value(await admin.auth.admin.deleteUser(user.id));
  });
  value(await db.auth.signInWithPassword({email, password}));
  const cookies = () => [...jar].map(([key, val]) => key + '=' + val).join('; ');
  return {db, user, cookie:cookies(), async signIn() {
    value(await db.auth.signInWithPassword({email,password}));
    return cookies();
  }};
}

async function api(status, cookie = '', path = 'runs', body, headers = {}) {
  const response = await fetch(origin + '/api/assistant/' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {origin, cookie, 'content-type': 'application/json', ...headers},
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    redirect: 'error',
  });
  assert.equal(response.status, status, path + ' returned ' + response.status + ' expected ' + status);
  assert.match(response.headers.get('cache-control'), /no-store/);
  if (status === 429) assert.ok(Number(response.headers.get('retry-after')) > 0);
  const payload = await response.json();
  if (status === 404) assert.deepEqual(payload, {error: 'not_found'});
  return payload;
}

async function readPdf(cookie, documentId, version, range, status, method = 'GET', headers = {}) {
  const response = await fetch(origin + '/api/assistant/sources/' + documentId + '/versions/' + version, {
    method, headers:{cookie,origin,...(range && {range}),...headers},redirect:'error',
  });
  assert.equal(response.status,status);
  assert.match(response.headers.get('cache-control'),/private, no-store/);
  if (status === 401 || status === 404) {
    assert.equal(response.headers.get('content-range'),null);
    assert.equal(response.headers.get('accept-ranges'),null);
  } else {
    assert.equal(response.headers.get('accept-ranges'),'bytes');
    assert.equal(response.headers.get('x-content-type-options'),'nosniff');
    if (status !== 416) assert.equal(response.headers.get('content-type'),'application/pdf');
  }
  return response;
}

test('source reads do not disclose lengths to unsigned or unrelated requests', async t => {
  const {cookie} = await student(t);
  await readPdf('',randomUUID(),randomUUID(),'bytes=0-3',401);
  await readPdf(cookie,randomUUID(),randomUUID(),'bytes=99999999-',404);
});

test('authentication, origin and real HTTP body restrictions precede retrieval', async t => {
  await api(401, '', 'runs', {});
  await api(401, '', 'tutor', {});
  await api(401, '', 'account-read/tasks', '');
  const {cookie} = await student(t);
  await api(403, cookie, 'account-read/tasks', '', {origin:'http://example.com'});
  await api(400, cookie, 'account-read/tasks', '{"owner_id":"other"}');
  await api(400, cookie, 'account-read/schedule', '');
  const tasks = await api(200, cookie, 'account-read/tasks', '');
  assert.deepEqual(tasks.items, []);
  assert.equal(tasks.receipt.provenance, 'account_receipt');
  assert.equal(tasks.receipt.snapshotSha256, sha('[]'));
  const schedule = await api(200, cookie, 'account-read/schedule', '', {
    'x-getstudy-from':'2026-12-13T00:00:00Z', 'x-getstudy-to':'2026-12-14T00:00:00Z',
  });
  assert.equal(schedule.kind, 'schedule');
  assert.deepEqual(schedule.items, []);
  await api(403, cookie, 'runs', {}, {origin: 'http://example.com'});
  await api(403, cookie, 'runs', {}, {'sec-fetch-site': 'cross-site'});
  await api(415, cookie, 'runs', '{}', {'content-type':'text/plain'});
  await api(413, cookie, 'runs', ' '.repeat(32769));
  await api(400, cookie, 'runs', '{"message":"a","message":"b"}');
  await api(404, cookie, 'runs/' + randomUUID());
  await api(404, cookie, 'sources/' + randomUUID());
});

// Force the interleaving where publication locked the queue row first.
// Wait for the real control RPC to block before acquiring the document lock.
async function publishAgainstCancellation(lease, cancel) {
  assert.match(lease.jobId,/^[0-9]+$/);
  assert.equal(lease.attempt,1);
  const worker = spawn('docker',['--host',localEngine,'exec','-i','supabase_db_GetStudy',
    'psql','-XAtq','-U','postgres','-v','ON_ERROR_STOP=1'],{stdio:['pipe','pipe','inherit']});
  const closed = once(worker,'close');
  const lines = createInterface({input:worker.stdout});
  worker.stdin.end(`
    begin;
    set local statement_timeout='8s';
    select 'locked' from pgmq.q_getstudy_pdf_index where msg_id=${lease.jobId} for update;
    do $$begin
      while not exists(select from pg_stat_activity where pg_backend_pid()=any(pg_blocking_pids(pid))) loop
        perform pg_sleep(0.02);
      end loop;
    end$$;
    set local role service_role;
    select public.publish_pdf_index_job(${lease.jobId},1,
      '[{"page_number":1,"passage_number":1,"passage":"Exercice de test"}]');
    commit;
  `);
  let control;
  const output = [];
  for await (const line of lines) {
    output.push(line);
    if (line === 'locked') control = cancel();
  }
  const [code] = await closed;
  const response = await control;
  assert.equal(code,0,'publication must finish without deadlock');
  assert.deepEqual(output,['locked','1']);
  assert.deepEqual(value(response),{error:'conflict'});
}

test('only the current owner can cancel or retry a particular upload job', async t => {
  const owner = await student(t);
  const outsider = await student(t);
  const doc = value(await owner.db.from('documents').insert({
    title:'Essai reprise',file_name:'essai.pdf',category:'course_notes',
  }).select('id,storage_path').single());
  const bucket = owner.db.storage.from('study-documents');
  const bytes = execFileSync('python',['-I','-B','workers/course_text/fixture.py']);
  const upload = async () => value(await bucket.upload(doc.storage_path,bytes,{contentType:'application/pdf'}));
  await upload();
  const source = 'sources/' + doc.id;
  const status = () => api(200,owner.cookie,source);
  const command = (key,action) => source + '/indexing/' + key + '/' + action;
  const initial = await status();
  assert.equal(initial.indexing?.state,'queued');
  const original = initial.indexing.key;
  assert.match(original,/^[a-f0-9]{64}$/);
  const stop = command(original,'cancel');
  await api(401,'',stop,'');
  await api(403,owner.cookie,stop,'',{origin:'https://example.org'});
  await api(403,owner.cookie,stop,'',{origin:''});
  await api(400,owner.cookie,stop,{owner:outsider.user.id});
  await api(404,outsider.cookie,stop,'');
  await api(409,owner.cookie,command(original,'retry'),'');
  const lease = value(await admin.rpc('course_ai_claim',{p_owner:owner.user.id,p_document:doc.id}));
  assert.equal((await status()).indexing.state,'running');
  const [left,right] = await Promise.all([api(200,owner.cookie,stop,''),api(200,owner.cookie,stop,'')]);
  assert.deepEqual(left,right);
  assert.equal(left.state,'cancelled');
  assert.equal((await status()).status,'cancelled');
  assert.equal(value(await admin.rpc('finish_pdf_index_job',{
    p_job_id:lease.jobId,p_attempt:lease.attempt,p_outcome:'done',
  })),false);
  const retry = command(original,'retry');
  const [newJob,duplicate] = await Promise.all([api(200,owner.cookie,retry,''),api(200,owner.cookie,retry,'')]);
  assert.deepEqual(newJob,duplicate);
  assert.notEqual(newJob.key,original);
  assert.equal(newJob.state,'queued');
  assert.deepEqual(await api(200,owner.cookie,stop,''),left);
  assert.equal((await status()).indexing.key,newJob.key);
  assert.equal((await status()).indexing.state,'queued');
  value(await bucket.remove([doc.storage_path]));
  await api(404,owner.cookie,retry,'');
  await upload();
  await api(409,owner.cookie,command(newJob.key,'cancel'),'');
  await api(409,owner.cookie,retry,'');
  const replacement = (await status()).indexing;
  assert.equal(replacement.state,'queued');
  const failed = value(await admin.rpc('course_ai_claim',{p_owner:owner.user.id,p_document:doc.id}));
  assert.equal(value(await admin.rpc('finish_pdf_index_job',{
    p_job_id:failed.jobId,p_attempt:failed.attempt,p_outcome:'failed',
  })),true);
  assert.equal((await status()).indexing.state,'failed');
  const recovered = await api(200,owner.cookie,command(replacement.key,'retry'),'');
  assert.deepEqual((await status()).indexing,recovered);
  assert.equal(recovered.state,'queued');
  const worker = value(await admin.rpc('course_ai_claim',{p_owner:owner.user.id,p_document:doc.id}));
  await publishAgainstCancellation(worker,async () => owner.db.rpc('course_ai_control',{
    p_document:doc.id,p_key:recovered.key,p_action:'cancel',
  }));
  assert.equal(value(await owner.db.rpc('get_assistant_index_status',{p_document_id:doc.id})),'ready');
});

test('account export is private, paginated and reauthorized for every page', async t => {
  const path = 'account/export';
  await api(401,'',path,'');
  const owner = await student(t);
  const other = await student(t);
  await api(403,owner.cookie,path,'',{origin:''});
  await api(403,owner.cookie,path,'',{origin:'https://example.org'});
  await api(400,owner.cookie,path,{owner:other.user.id});
  await api(400,owner.cookie,path+'?owner='+other.user.id,'');
  await api(400,owner.cookie,path,'',{'x-getstudy-after':'unknown'});
  const db = owner.db;
  value(await db.from('profiles').insert({time_zone:'Africa/Tunis'}));
  value(await db.from('notification_preferences').insert({ai_digest:false,drive_sync:true}));
  const tasks = Array.from({length:1001},(_,i) => ({
    title:'Révision '+i,priority:'medium',due_date:'2027-01-01',
  }));
  value(await db.from('tasks').insert(tasks));
  const read = after => api(200,owner.cookie,path,'',after ? {'x-getstudy-after':after} : {});
  const response = await fetch(origin+'/api/assistant/'+path,{method:'POST',headers:{cookie:owner.cookie,origin}});
  assert.equal(response.status,200);
  assert.match(response.headers.get('cache-control'),/private, no-store/);
  assert.equal(response.headers.get('content-disposition'),'attachment; filename="getstudy-account.json"');
  assert.equal(response.headers.get('x-content-type-options'),'nosniff');
  const first = await response.json();
  assert.equal(first.format,'getstudy-account-v1');
  assert.deepEqual(first.account,{id:owner.user.id,email:owner.user.email,full_name:null,time_zone:'Africa/Tunis'});
  assert.equal(first.notification_preferences.ai_digest,false);
  assert.equal(first.notification_preferences.drive_sync,true);
  assert.doesNotMatch(JSON.stringify(first),/owner_id|session|metadata|token|fixture":|fingerprint|password/);
  assert.ok(first.next);
  assert.deepEqual(first,await read());
  const otherPage = await api(200,other.cookie,path,'',{'x-getstudy-after':first.next});
  assert.equal(otherPage.account.id,other.user.id);
  assert.deepEqual(otherPage.records,{});
  const rows = [];
  for (let page=first; ; page=await read(page.next)) {
    assert.ok(page.records.tasks.length>0 && page.records.tasks.length<=100);
    rows.push(...page.records.tasks);
    assert.ok(rows.length<=tasks.length);
    if (page.next===null) break;
  }
  const ids = rows.map(row=>row.id);
  assert.deepEqual(ids,[...new Set(ids)].sort());
  assert.deepEqual(rows.map(row=>row.title).sort(),tasks.map(row=>row.title).sort());
  const jwt = value(await db.auth.getSession()).session.access_token;
  const stale = createClient(local.API_URL,local.PUBLISHABLE_KEY || local.ANON_KEY,{
    global:{headers:{Authorization:'Bearer '+jwt}},auth:{persistSession:false},
  });
  assert.deepEqual(value(await stale.rpc('course_ai_account_export',{p_after:null})),first);
  assert.equal((await db.auth.signOut()).error,null);
  assert.equal(value(await stale.rpc('course_ai_account_export',{p_after:first.next})),null);
  const revoked = await fetch(origin+'/api/assistant/'+path,{
    method:'POST',headers:{origin,cookie:owner.cookie,'x-getstudy-after':first.next},
  });
  assert.ok([401,404].includes(revoked.status));
});

test('private upload intents, temporary access, saved publication and portable export', async t => {
  const {exerciseUploads} = await import('./ai-upload-scenarios.mjs');
  await exerciseUploads(t,{student,api,readPdf,admin,value,sha});
});

test('durable assistant runs, cancellation, reconnect and revocation', async t => {
  const {exerciseRuns} = await import('./ai-run-scenarios.mjs');
  await exerciseRuns(t,{student,api,origin,admin,value});
});

test('isolated PDF publication, scoped search, exact evidence, replay and deletion', async t => {
  const alice = await student(t);
  const bob = await student(t);
  const doc = value(await alice.db.from('documents').insert({
    title: 'Exercices de sciences', file_name: 'sciences.pdf', category: 'course_notes',
  }).select('id,storage_path').single());
  const bytes = execFileSync('python', ['-I', '-B', 'workers/course_text/fixture.py']);
  const bucket = alice.db.storage.from('study-documents');
  const upload = async () => value(await bucket.upload(doc.storage_path, bytes, {contentType:'application/pdf'}));
  await upload();
  const source = 'sources/' + doc.id;
  const pending = await api(200, alice.cookie, source);
  assert.equal(pending.status, 'indexing');
  assert.equal(pending.sourceVersion, null);
  await api(404, bob.cookie, source);
  const {prepareFixture,publishFixture} = await import('./publish-ai-fixture.mjs');
  const {result,ticket,payload} = await prepareFixture(admin,alice.user.id,doc.id);
  // A geometry error occurs after the new index has been built. Neither index
  // should be visible and the same attempt must still be able to finish.
  const invalidGeometry = structuredClone(payload);
  invalidGeometry.p_result.geometry[0].width = -1;
  const rejected = await admin.rpc('course_ai_publish',invalidGeometry);
  assert.equal(rejected.error?.message,'Invalid page geometry');
  assert.equal((await api(200,alice.cookie,source)).status,'indexing');
  assert.equal(value(await alice.db.rpc('get_assistant_index_status',{p_document_id:doc.id})),'indexing');
  const published = value(await admin.rpc('course_ai_publish',payload));
  assert.ok(published);
  assert.equal(result.parser, 'pdfium-147.0.7690.0');
  const geometry = value(await alice.db.rpc('get_document_page_evidence',{p_document_id:doc.id,p_page:2}));
  assert.deepEqual(geometry,{page:2,width:595,height:842,rotation:0,regions:[]});
  assert.equal(value(await admin.rpc('course_ai_claim',{p_owner:alice.user.id,p_document:doc.id})),null);
  const duplicated = await admin.rpc('course_ai_publish',{
    p_owner:alice.user.id,p_document:doc.id,p_object:ticket.objectId,p_version:ticket.version,
    p_pdf:bytes.toString('base64'),p_result:result,
  });
  assert.equal(duplicated.error,null);
  assert.equal(duplicated.data,null,'a completed lease cannot publish twice');
  const info = await api(200, alice.cookie, source);
  assert.equal(info.status, 'ready');
  assert.equal(info.indexedPages, 4);
  assert.equal(info.sourceVersion, published);
  const read = (range,status,method) => readPdf(alice.cookie,doc.id,published,range,status,method);
  const full = await read(null,200);
  assert.equal(full.headers.get('content-length'),String(bytes.length));
  assert.deepEqual(Buffer.from(await full.arrayBuffer()),bytes);
  const head = await read(null,200,'HEAD');
  assert.equal(head.headers.get('content-length'),String(bytes.length));
  assert.equal((await head.arrayBuffer()).byteLength,0);
  const fallback = await readPdf(alice.cookie,doc.id,published,'bytes=5-9',200,'GET',{'If-Range':'"stale"'});
  assert.deepEqual(Buffer.from(await fallback.arrayBuffer()),bytes);
  for (const [range,start,end] of [
    ['bytes=0-0',0,0],['bytes=6-30',6,30],['bytes=-5',bytes.length-5,bytes.length-1],
    ['bytes=3-',3,bytes.length-1], ['bytes=100-99999',100,bytes.length-1],
  ]) {
    const part = await read(range,206);
    assert.equal(part.headers.get('content-range'),'bytes ' + start + '-' + end + '/' + bytes.length);
    assert.equal(part.headers.get('content-length'),String(end-start+1));
    assert.deepEqual(Buffer.from(await part.arrayBuffer()),bytes.subarray(start,end+1));
  }
  for (const invalid of ['bytes=5-2','bytes=99999-','bytes=-0','bytes=0-2,5-8','bytes=-','bytes=2.1-3']) {
    const bad = await read(invalid,416);
    assert.equal(bad.headers.get('content-range'),'bytes */' + bytes.length);
    assert.equal((await bad.arrayBuffer()).byteLength,0);
  }
  await readPdf(bob.cookie,doc.id,published,'bytes=0-10',404);
  await readPdf(bob.cookie,doc.id,published,'bytes=999999-',404);
  await readPdf(alice.cookie,randomUUID(),published,'bytes=0-10',404);
  const request = message => ({message, documentId: doc.id, sourceVersion: published, clientRequestId: randomUUID()});
  const ask = req => api(200, alice.cookie, 'runs', req);
  const submit = async (db, message) => db.rpc('course_ai_run',{
    p_request:randomUUID(),p_message:message,p_source:published,p_document:doc.id,
  });
  assert.equal(value(await submit(bob.db,'gravitation')),null);
  const forged = await alice.db.rpc('course_ai_publish',{
    p_owner:alice.user.id,p_document:doc.id,p_object:ticket.objectId,p_version:ticket.version,
    p_pdf:bytes.toString('base64'),p_result:result,
  });
  assert.equal(forged.error?.code,'42501');
  const rows = [];
  async function compare(q,expected) {
    const start = performance.now();
    const control = await api(200,alice.cookie,'ask',{question:q,documentId:doc.id});
    const middle = performance.now();
    const current = await ask(request(q));
    const end = performance.now();
    const pages = result => (result.citations ?? []).map(c=>c.page);
    rows.push({q,expected,b0:pages(control),b1:pages(current),b0ms:Math.round(middle-start),b1ms:Math.round(end-middle)});
    assert.deepEqual(pages(current),expected);
    return current;
  }
  const first = request('Exercice 12');
  const [a,b] = await Promise.all([ask(first), ask(first)]);
  assert.deepEqual(a,b);
  assert.equal(a.state, 'completed');
  assert.equal(a.outcome, 'excerpts');
  assert.deepEqual(a.events.map(e => [e.seq, e.state]), [[1,'queued'],[2,'running'],[3,'completed']]);
  const tutor = await api(200,alice.cookie,'tutor',first);
  assert.equal(tutor.runId, a.runId);
  assert.equal(tutor.outcome, 'excerpts');
  assert.equal(tutor.blocks[0].citations[0].page, 1);
  assert.equal(tutor.blocks[0].text, a.citations[0].quote);
  assert.equal(tutor.remoteAttempts, 0);
  assert.equal('sections' in tutor, false);
  await api(404,bob.cookie,'tutor',first);
  const snapshot = 'runs/' + a.runId;
  assert.deepEqual(await api(200, alice.cookie, snapshot), a);
  await api(404, bob.cookie, snapshot);
  await api(404, bob.cookie, 'runs', first);
  await api(404, alice.cookie, 'runs', {...request('test'), sourceVersion: randomUUID()});
  await api(409, alice.cookie, 'runs', {...first, message:'autre'});
  const expected = [
    ['12','La photosynthèse transforme la lumière en énergie chimique.'],
    ['12a','La dérivée mesure le taux de variation instantané.'],
    ['12.1','La gravitation attire les corps massifs.'],
    ['12.10','La résistance électrique limite le courant.'],
  ];
  for (const [index,[label, text]] of expected.entries()) {
    const match = await compare('Explique-moi l’exercice ' + label,[index+1]);
    assert.equal(match.citations.length, 1);
    const cite = match.citations[0];
    assert.equal(cite.documentId, doc.id);
    assert.equal(cite.sourceVersion, published);
    assert.equal(cite.page, index+1);
    assert.equal(cite.quote.trim(), 'Exercice ' + label + '\n' + text);
    assert.equal(cite.start, 0);
    assert.equal(cite.end, [...cite.quote].length);
    assert.equal(cite.quoteSha256, sha(cite.quote));
    assert.equal(cite.sourceSha256, sha(bytes));
    assert.equal(cite.parser, result.parser);
  }
  for (const [term,page] of [['photosynthese',1],['dérivées',2],['gravitation',3],['resistance electrique',4]]) {
    await compare(term,[page]);
  }
  for (const q of ['Exercice 12.100', 'Exercice 12b photosynthèse', 'géologie', 'et le ou']) {
    const miss = await compare(q,[]);
    assert.equal(miss.outcome,'no_evidence');
    assert.deepEqual(miss.citations,[]);
  }
  t.diagnostic(JSON.stringify(rows));
  for (const [query,page] of [
    ['Explique-moi la photosynthèse.',1],['Définis la gravitation.',3],
    ['Peux-tu expliquer la résistance électrique ?',4],
    ['Explique-moi la géologie.',null],['Explique-moi la gravitation lunaire.',null],
  ]) {
    const found = await ask(request(query));
    assert.deepEqual(found.citations.map(c=>c.page),page ? [page] : [],query);
  }
  assert.equal((await ask(request('Exercice 12 et exercice 12a'))).outcome, 'clarify');
  for (let i=0; i<11; i++) await ask(request('gravitation'));
  await api(429, alice.cookie, 'runs', request('gravitation'));
  assert.deepEqual(await ask(first), a);
  const replay = await alice.db.rpc('course_ai_snapshot', {p_run:a.runId});
  assert.deepEqual(value(replay),a);
  const forbidden = await bob.db.rpc('course_ai_snapshot', {p_run:a.runId});
  assert.equal(value(forbidden),null);
  assert.deepEqual(retainedEvidence(doc.id,published),{pdf:1,pages:4,spans:4,runs:30,legacy:4,geometry:1});
  const account = async () => (await api(200,alice.cookie,'account/export','')).records;
  const previous = await account();
  assert.equal(previous.runs.length,30);
  assert.equal(previous.documents[0].file.sourceVersion,published);
  value(await bucket.remove([doc.storage_path]));
  assert.equal((await account()).documents,undefined);
  assert.equal((await account()).runs,undefined);
  assert.deepEqual(retainedEvidence(doc.id,published),{pdf:0,pages:0,spans:0,runs:0,legacy:0,geometry:0});
  await read('bytes=0-',404);
  await api(404, alice.cookie, snapshot);
  await api(404, alice.cookie, 'runs', first);
  await upload();
  await api(404, alice.cookie, snapshot);
  assert.equal((await api(200, alice.cookie, source)).status,'indexing');
  await read('bytes=0-2',404);
  const stale = await admin.rpc('course_ai_publish', {
    p_owner:alice.user.id, p_document:doc.id, p_object:ticket.objectId, p_version:ticket.version,
    p_pdf:bytes.toString('base64'), p_result:result,
  });
  assert.match(stale.error.message, /source changed/);
  const next = await publishFixture(admin, alice.user.id, doc.id);
  assert.notEqual(next.version, published);
  const replaced = await account();
  assert.equal(replaced.documents[0].file.sourceVersion,next.version);
  assert.equal(replaced.runs,undefined);
  await api(409, alice.cookie, 'runs', {...first,sourceVersion:next.version});
  await read('bytes=0-2',404);
  await readPdf(alice.cookie,doc.id,next.version,'bytes=0-2',206);
  await api(404, alice.cookie, snapshot);
  await api(404, alice.cookie, 'runs', first);
  const jwt = value(await alice.db.auth.getSession()).session.access_token;
  const staleClient = createClient(local.API_URL,local.PUBLISHABLE_KEY || local.ANON_KEY,{
    global:{headers:{Authorization:'Bearer ' + jwt}}, auth:{persistSession:false},
  });
  assert.equal(value(await staleClient.rpc('course_ai_source',{p_document:doc.id})).status,'ready');
  const legacy = async () => ({
    passages: value(await staleClient.from('document_pdf_passages').select('page_number').eq('document_id',doc.id)).length,
    hits: value(await staleClient.rpc('search_assistant_document',{p_document_id:doc.id,p_query:'gravitation'})).length,
    names: value(await staleClient.rpc('find_assistant_documents',{p_name:'sciences.pdf'})).length,
    evidence: !!value(await staleClient.rpc('get_document_page_evidence',{p_document_id:doc.id,p_page:2})),
    crop: !!value(await staleClient.rpc('get_document_crop_source',{p_document_id:doc.id,p_page:2,p_region:null})),
    status: value(await staleClient.rpc('get_assistant_index_status',{p_document_id:doc.id})),
  });
  assert.deepEqual(await legacy(),{passages:4,hits:1,names:1,evidence:true,crop:true,status:'ready'});
  assert.equal((await alice.db.auth.signOut()).error,null);
  assert.deepEqual(await legacy(),{passages:0,hits:0,names:0,evidence:false,crop:false,status:'not_found'});
  assert.equal(value(await staleClient.rpc('course_ai_source',{p_document:doc.id})),null);
  assert.equal(value(await staleClient.rpc('course_ai_file',{p_document:doc.id,p_source:next.version,p_range:'bytes=0-2'})),null);
  const afterLogout = await fetch(origin + '/api/assistant/' + source,{headers:{cookie:alice.cookie}});
  assert.ok([401,404].includes(afterLogout.status));
  const freshCookie = await alice.signIn();
  assert.equal((await api(200,freshCookie,source)).sourceVersion,next.version);
  value(await bucket.remove([doc.storage_path]));
  assert.deepEqual(retainedEvidence(doc.id,next.version),{pdf:0,pages:0,spans:0,runs:0,legacy:0,geometry:0});
  value(await alice.db.from('documents').delete().eq('id',doc.id));
  removeFixtureJobs(doc.id);
  await api(404, freshCookie, source);
  await readPdf(freshCookie,doc.id,next.version,'bytes=0-2',404);
  await api(404, freshCookie, snapshot);
  await api(404, bob.cookie, source);
  await api(404, bob.cookie, snapshot);
});
