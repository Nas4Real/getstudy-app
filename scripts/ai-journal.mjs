// Operator-only, synthetic fixture journal. Each file is the exact byte
// sequence hashed by course_ai.reconcile_retirements(). Keep its pin apart.
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync,
  readSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const limit = 10000 * 64;
const digest = text => createHash('sha256').update(text).digest('hex');

function keys(text) {
  if (typeof text!=='string' || !text.length || text.length>limit ||
      text.length%64 || /[^a-f0-9]/.test(text)) throw new Error('invalid_journal');
  const rows = text.match(/.{64}/g);
  for (let i=1; i<rows.length; i++) {
    if (rows[i-1]>=rows[i]) throw new Error('invalid_order');
  }
  return rows;
}

const filename = number => String(number).padStart(6,'0')+'.keys';

function head(dir,pin) {
  if (!lstatSync(dir).isDirectory()) throw new Error('invalid_directory');
  const entries = readdirSync(dir).filter(name=>!/^\.pending-[a-f0-9-]{36}$/.test(name)).sort();
  if (entries.some((name,i)=>name!==filename(i+1))) throw new Error('invalid_history');
  if (!entries.length && pin==='initial') return {sequence:0,text:''};
  if (!entries.length || pin==='initial') throw new Error('missing_checkpoint');
  const path = join(dir,entries.at(-1));
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size>limit) throw new Error('invalid_checkpoint');
  const fd = openSync(path,'r');
  try {
    const bytes = Buffer.alloc(stat.size+1);
    if (readSync(fd,bytes)!==stat.size) throw new Error('incomplete_checkpoint');
    const text = bytes.toString('latin1',0,stat.size);
    keys(text);
    if (digest(text)!==pin) throw new Error('checkpoint_mismatch');
    return {sequence:entries.length,text};
  } finally {
    closeSync(fd);
  }
}

export function readCheckpoint(dir,pin) {
  const {text} = head(dir,pin);
  if (!text) throw new Error('missing_checkpoint');
  return text;
}

export function compareJournal(journal,database,pending) {
  if (typeof pending!=='boolean') throw new Error('unknown_cleanup_status');
  const saved = new Set(keys(journal));
  const current = new Set(database==='' ? [] : keys(database));
  const missingFromDatabase = saved.difference(current).size;
  const missingFromJournal = current.difference(saved).size;
  const state = missingFromDatabase || missingFromJournal ? 'mismatch' : pending ? 'cleanup_required' : 'matched';
  return {state,missingFromDatabase,missingFromJournal,reopen:false};
}

export function checkpoint(dir,pin,text) {
  const count = keys(text).length;
  if (pin==='initial') mkdirSync(dir,{recursive:true,mode:0o700});
  const previous = head(dir,pin);
  const sha256 = digest(text);
  if (previous.text===text) return {count,sha256};
  if (previous.sequence && compareJournal(previous.text,text,false).missingFromDatabase) {
    throw new Error('lost_denials');
  }
  if (previous.sequence>=999999) throw new Error('journal_full');

  // Never replace a checkpoint, even if two operators read the same head.
  // A crash before publication leaves only an untrusted temporary file.
  const temp = join(dir,'.pending-'+randomUUID());
  const fd = openSync(temp,'wx',0o600);
  try {
    try {
      writeFileSync(fd,text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    linkSync(temp,join(dir,filename(previous.sequence+1)));
  } finally {
    unlinkSync(temp);
  }
  if (readCheckpoint(dir,sha256)!==text) throw new Error('readback_failed');
  return {count,sha256};
}
