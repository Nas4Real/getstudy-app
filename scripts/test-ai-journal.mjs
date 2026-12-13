import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { checkpoint, readCheckpoint, compareJournal } from './ai-journal.mjs';

const a = '0'.repeat(64);
const b = '8'.repeat(64);
const c = 'f'.repeat(64);
const hash = text => createHash('sha256').update(text).digest('hex');

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(),'getstudy-test-journal-'));
  t.after(()=>{
    for (const name of readdirSync(dir)) unlinkSync(join(dir,name));
    rmdirSync(dir);
  });
  return dir;
}

test('canonical checkpoint survives reopening and only advances by set inclusion', t=>{
  const dir = scratch(t);
  assert.throws(()=>readCheckpoint(dir,hash(b)));
  const first = checkpoint(dir,'initial',b);
  assert.deepEqual(first,{count:1,sha256:hash(b)});
  assert.deepEqual(checkpoint(dir,first.sha256,b),first);
  assert.equal(readdirSync(dir).length,1);
  const original = join(dir,readdirSync(dir)[0]);
  assert.equal(readFileSync(original,'utf8'),b);
  const next = checkpoint(dir,first.sha256,a+b+c);
  assert.equal(readCheckpoint(dir,next.sha256),a+b+c);
  assert.equal(readFileSync(original,'utf8'),b);
  assert.throws(()=>checkpoint(dir,'initial',a+b+c));
  assert.throws(()=>readCheckpoint(dir,first.sha256));
  assert.throws(()=>checkpoint(dir,first.sha256,a+b+c));
  assert.throws(()=>checkpoint(dir,next.sha256,b+c));
  assert.equal(readdirSync(dir).length,2);
});

test('reject empty, duplicate, unordered, malformed or oversized material before writing', t=>{
  const dir = scratch(t);
  for (const data of ['',a+a,b+a,c.toUpperCase(),a.slice(1),a+'\n',c+';wrong',a.repeat(10001)]) {
    assert.throws(()=>checkpoint(dir,'initial',data));
  }
  assert.deepEqual(readdirSync(dir),[]);
});

test('a truncated, substituted or missing latest file cannot attest an older copy', t=>{
  const dir = scratch(t);
  const first = checkpoint(dir,'initial',a);
  const next = checkpoint(dir,first.sha256,a+c);
  const file = join(dir,readdirSync(dir).sort().at(-1));
  for (const changed of [a,a+b,a+c+'\n',a+c+'\0']) {
    writeFileSync(file,changed);
    assert.throws(()=>readCheckpoint(dir,next.sha256));
    assert.throws(()=>checkpoint(dir,next.sha256,a+b+c));
  }
  unlinkSync(file);
  assert.throws(()=>readCheckpoint(dir,next.sha256));
  assert.throws(()=>checkpoint(dir,next.sha256,a+b+c));
});

test('preflight counts exact differences and never authorizes reopening', ()=>{
  const status = (keys,pending=false) => compareJournal(a+b,keys,pending);
  assert.deepEqual(status(a+b),{state:'matched',missingFromDatabase:0,missingFromJournal:0,reopen:false});
  assert.equal(status('').missingFromDatabase,2);
  assert.equal(status(a+b+c).missingFromJournal,1);
  assert.deepEqual(status(b+c),{state:'mismatch',missingFromDatabase:1,missingFromJournal:1,reopen:false});
  assert.equal(status(a+b,true).state,'cleanup_required');
  assert.throws(()=>status(b+a));
  assert.throws(()=>status(a+b,'unknown'));
  assert.throws(()=>compareJournal('','',false));
});

test('unfinished writes are never receipts and missing history blocks the latest file', t=>{
  const dir = scratch(t);
  const first = checkpoint(dir,'initial',a);
  writeFileSync(join(dir,'.pending-00000000-0000-4000-8000-000000000000'),a+b);
  assert.throws(()=>readCheckpoint(dir,hash(a+b)));
  assert.equal(readCheckpoint(dir,first.sha256),a);
  const next = checkpoint(dir,first.sha256,a+b);
  unlinkSync(join(dir,'000001.keys'));
  assert.throws(()=>readCheckpoint(dir,next.sha256));
  assert.throws(()=>checkpoint(dir,next.sha256,a+b+c));
});
