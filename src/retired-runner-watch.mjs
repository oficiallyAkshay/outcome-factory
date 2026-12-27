// The engine no longer watches for CI jobs that wait for a runner. At each start, what an older version kept goes: its alarms
// (dropped, so an open one ends and counts as no recovery) and its stored keys.
import { pruneRefused } from './refused-call.mjs';

const ALARMS = ['ci-runner:', 'engine:ci-runner', 'engine:refused:runner-watch:', 'alarm-unfiled:ci-runner', 'alarm-unfiled:engine:ci-runner', 'alarm-unfiled:engine:refused:runner-watch'];
const KEYS = ['runner-read:', 'hook:jobs:'];

export function retireRunnerWatch(db) {
  try {
    pruneRefused(db, 'runner-watch', []); // its held refusals, and their closing rows in the outbound log
    for (const prefix of ALARMS) db.dropAlarms(prefix);
    for (const prefix of KEYS) for (const k of db.kvKeys(prefix)) db.kvDelete(k);
    for (const k of db.kvKeys('ghfact:')) if (/:(can-write|runner-label)$/.test(k)) db.kvDelete(k);
  } catch (e) { console.error(`runner watch cleanup: ${e.message}`); }
}
