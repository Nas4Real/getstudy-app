import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';

function call(args) {
  return spawnSync(process.execPath,['scripts/getstudy-ai.mjs',...args],{
    encoding:'utf8', timeout:10000,
    env:{...process.env, OPENROUTER_API_KEY:'NEVER_PRINT_THIS', GETSTUDY_ASSISTANT_GENERATION_ENABLED:'1'},
  });
}

test('only fixed local commands, no shell arguments, remote writes or paid switches', () => {
  const help = call(['--help']);
  assert.equal(help.status,0);
  assert.match(help.stdout,/doctor.*evaluate/s);
  assert.match(help.stdout,/worker-once/);
  assert.match(help.stdout,/upload-once.*cleanup-once/s);
  assert.match(help.stdout,/journal-checkpoint.*journal-check .*recovery-drill/s);
  assert.match(help.stdout,/rag-eval/);
  assert.match(help.stdout,/eval-digest/);
  assert.match(help.stdout,/l4-readiness/);
  for (const args of [['journal-checkpoint'],['journal-checkpoint','--production'],
    ['journal-check','initial'],['journal-check','../file'],['journal-check','a'.repeat(64),'--apply'],
    ['recovery-drill','--commit']]) {
    const result = call(args);
    assert.equal(result.status,2);
    assert.equal(result.stdout,'');
    assert.doesNotMatch(result.stderr,/NEVER_PRINT_THIS|\.\.\/file/);
  }
  assert.equal(call(['upload-once','--production']).status,2);
  assert.equal(call(['cleanup-once','--all']).status,2);
  assert.equal(call(['worker','--production']).status,2);
  for (const args of [['publish'],['evaluate','--paid'],['evaluate','--production'], ['rag-eval','--paid'], ['rag-eval','--holdout'], ['rag-eval','../file'], ['eval-digest','--paid'], ['eval-digest','--holdout'], ['eval-digest','../file'], ['l4-readiness','--approve'], ['l4-readiness','--go'], ['l4-readiness','--production'], ['l4-readiness','../file'], ['usage','--user','*'], ['doctor; echo invalid']]) {
    const result = call(args);
    assert.equal(result.status,2);
    assert.equal(result.stdout,'');
    assert.doesNotMatch(result.stderr,/NEVER_PRINT_THIS|echo invalid/);
  }
});

test('doctor exposes the retrieval-only policy and local readiness without credential values', () => {
  const result = call(['doctor']);
  assert.equal(result.status,0);
  assert.doesNotMatch(result.stdout+result.stderr,/NEVER_PRINT_THIS/);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.policy,{
    mode:'fixture',allowedEndpoints:[],externalSpendLimitUsd:'0',domainWrites:false,privateCache:false,
  });
  assert.equal(typeof report.nextBuild,'boolean');
  assert.equal(typeof report.fixtureServer,'boolean');
});
