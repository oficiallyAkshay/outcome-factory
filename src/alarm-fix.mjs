// A standing fix-class alarm raised again and again files one fix ticket through the fix index, and the alarm is marked acted.
// `outcome-factory alarms check unacted` counts those that nothing acted on (docs/reference/alarms.md).
import { writeFix } from './fixes.mjs';
import { ended } from './board-facts.mjs';
import { engineLine } from './filing-check.mjs';
import { RECUR } from './engine-alarm.mjs';

// Standing alarms of class fix, raised `count` times or more in this episode, that nothing has acted on.
export const unacted = (db, count = RECUR.count) => db.alarms().filter(a => a.class === 'fix' && a.count >= count && !a.acted);

// Run once per tick. `into` is the config's filing.alarms ({ under, repo }). Returns the ids it filed or reused.
export async function fixRepeatingAlarms(db, adapters, { into = null, count = RECUR.count } = {}) {
  const out = [];
  const head = into && db.ticket(into.under);
  if (!head || ended(head)) return out; // no open outcome to file under: the alarm stays unacted, and the check says so
  for (const a of unacted(db, count)) {
    const { id } = await writeFix(db, adapters, 'alarm', { key: a.key, first: a.first, count: a.count, cause: a.cause, text: a.text, under: into.under, repo: into.repo ?? null, line: engineLine(db, into.under) });
    db.alarmActed(a.key, `fix ticket ${id}`);
    out.push(id);
  }
  return out;
}
