import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { execTargetPsqlSync, resolveLocalTestTarget } from './local-test-target.mjs';
import { checkpoint, compareJournal, readCheckpoint } from './ai-journal.mjs';

// No credentials, caller-selected connections, paths or interactive SQL.
// Only the verified local Docker container can receive these operator commands.
function query(sql,drill=false) {
  const target = resolveLocalTestTarget();
  const output = execTargetPsqlSync(target,{
    flags:['-XAtq'],timeout:15000,maxBuffer:1024*1024,minimalEnv:true,
    input:`begin isolation level repeatable read ${drill?'':'read only'};
      set local lock_timeout='1s';
      set local statement_timeout='5s';
      set local idle_in_transaction_session_timeout='5s';
      select current_database()='postgres' and current_user='postgres' and inet_server_addr() is null
        and exists(select from supabase_migrations.schema_migrations where version='20261212222946')
        as correct_stack \\gset
      \\if :correct_stack
      ${sql}
      rollback;
      \\echo rolled_back
      \\endif
    `,
  });
  const lines = output.trimEnd().split(/\r?\n/);
  if (lines.pop()!=='rolled_back') throw new Error('unconfirmed_transaction');
  return lines;
}

function inventory() {
  const [pending,...rows] = query(`
    select exists (
      select from (
        select id as oid,version as rev from storage.objects where bucket_id='study-documents'
        union all select object_id,object_version from course_ai.sources
        union all select object_id,object_version from course_ai.index_controls
        union all select storage_object_id,storage_version from public.document_pdf_passages
        union all select storage_object_id,storage_version from document_internal.page_evidence
      ) g join course_ai.retirements r on r.generation_key=course_ai.generation_key(g.oid,g.rev)
    );
    select encode(generation_key,'hex') from course_ai.retirements order by generation_key limit 10001;
  `);
  if (!['t','f'].includes(pending)) throw new Error('inventory_failed');
  return {pending:pending==='t',text:rows.join('')};
}

export function journalCommand(command,pin) {
  const dir = join(homedir(),'.getstudy-fixture-denials-v1');
  if (command==='journal-checkpoint') {
    const {text,pending} = inventory();
    if (pending) throw new Error('cleanup_pending');
    return {state:'checkpointed',...checkpoint(dir,pin,text),reopen:false};
  }
  if (command!=='journal-check') throw new Error('unknown_action');
  const journal = readCheckpoint(dir,pin);
  const {text,pending} = inventory();
  return compareJournal(journal,text,pending);
}

export function recoveryDrill() {
  const startedAt = performance.now();
  const scenario = readFileSync(new URL('./ai-recovery-drill.sql',import.meta.url),'utf8');
  const ids = ['owner','session','doc','source'].map(name=>'\\set '+name+' '+randomUUID()).join('\n');
  const capture = query(ids+'\n\\set capture true\n'+scenario,true);
  const dir = mkdtempSync(join(tmpdir(),'getstudy-recovery-'));
  try {
    const {sha256} = checkpoint(dir,'initial',capture.join(''));
    // Read the bytes back from the host. Only validated, fixed-width lowercase
    // hex and generated UUIDs can reach psql variables. No operator input.
    const journal = readCheckpoint(dir,sha256);
    const result = query([ids,'\\set capture false','\\set pin '+sha256,'\\set journal '+journal,scenario].join('\n'),true);
    if (result.length!==1 || result[0]!=='t') throw new Error('drill_failed');
    return {
      state:'rehearsed',
      staleCheckpointRejected:true,
      oldFileBlocked:true,
      replayDenied:true,
      repeatReconciliation:true,
      eligiblePreferencesPreserved:true,
      accountDeletionComplete:true,
      staleLeaseBlocked:true,
      duplicateSettlementBlocked:true,
      rolledBack:true,
      reopen:false,
      durationMs:Math.max(1, Math.round(performance.now() - startedAt)),
    };
  } finally {
    try {
      unlinkSync(join(dir,'000001.keys'));
    } catch (error) {
      if (error.code!=='ENOENT') throw error;
    }
    rmdirSync(dir);
  }
}
