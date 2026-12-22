import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkpoint } from './ai-journal.mjs';

test('a detached extra denial fails preflight without exposing keys or importing it', t=>{
  const home = mkdtempSync(join(tmpdir(),'getstudy-check-'));
  const dir = join(home,'.getstudy-fixture-denials-v1');
  const {sha256} = checkpoint(dir,'initial','a'.repeat(64));
  t.after(()=>{
    unlinkSync(join(dir,'000001.keys'));
    rmdirSync(dir);
    rmdirSync(home);
  });
  const check = pin => spawnSync(process.execPath,['scripts/getstudy-ai.mjs','journal-check',pin],{
    encoding:'utf8',windowsHide:true,timeout:20000,
    env:{...process.env,HOME:home,USERPROFILE:home},
  });
  for (let attempt=0;attempt<2;attempt++) {
    const result = check(sha256);
    assert.equal(result.status,1);
    const report = JSON.parse(result.stdout);
    assert.equal(report.state,'mismatch');
    assert.equal(report.reopen,false);
    assert.equal(report.missingFromDatabase,1);
    assert.doesNotMatch(result.stdout+result.stderr,/[a-f0-9]{64}/);
  }
  const wrong = check('b'.repeat(64));
  assert.equal(wrong.status,1);
  assert.equal(wrong.stdout,'');
  assert.doesNotMatch(wrong.stderr,/[a-f0-9]{64}|\.keys|docker exec/);
});

test('a detached journal fences an older synthetic generation across two database connections', ()=>{
  const result = spawnSync(process.execPath,['scripts/getstudy-ai.mjs','recovery-drill'],{
    encoding:'utf8',windowsHide:true,timeout:45000,
    env:{...process.env,DOCKER_CONTEXT:'wrong-context',DOCKER_HOST:'invalid',PGDATABASE:'wrong-db',
      OPENROUTER_API_KEY:'NEVER_PRINT_THIS'},
  });
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stderr,'');
  const report = JSON.parse(result.stdout);
  assert.equal(typeof report.durationMs, 'number');
  assert.ok(report.durationMs >= 1 && report.durationMs < 30000, `Unexpected drill duration: ${report.durationMs}`);
  const { durationMs: _durationMs, ...flags } = report;
  assert.deepEqual(flags,{
    state:'rehearsed',staleCheckpointRejected:true,oldFileBlocked:true,
    replayDenied:true,repeatReconciliation:true,
    eligiblePreferencesPreserved:true,accountDeletionComplete:true,
    staleLeaseBlocked:true,duplicateSettlementBlocked:true,
    rolledBack:true,reopen:false,
  });
});
