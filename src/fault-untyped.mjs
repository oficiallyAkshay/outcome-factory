// The count of untyped faults (`outcome-factory faults --hours <n> --untyped`): read only, from the work database. The goal is 0.
// Each part reads the records of src/fault-record.mjs and counts what they, their fix tickets or their events leave out.
import { CODES, RAISED, untypedRecord } from './fault-record.mjs';
export { untypedRecord };
import { DEFAULT_POLICY } from './policy.mjs';
import { HOUR } from './time.mjs';

const MARKS = ['Cause code:', 'Step:', 'Last run:', 'Place:'];

export function untypedCount(db, hours) {
  const now = db.now(), all = db.keyed('fault:').filter(e => e.kind === 'fault');
  const first = all.length ? Math.min(...all.map(r => r.at)) : null;
  // Records from before the first one written are not counted: nothing could have written them.
  const from = Math.max(now - hours * HOUR, first ?? -Infinity);
  const recs = all.filter(r => r.at >= from && r.at <= now);
  const engine = recs.filter(r => CODES[r.body?.code]?.engine !== false);
  let n = engine.filter(r => untypedRecord(r.body)).length;

  // Fix tickets filed (a `made` entry keyed diagnose:) or joined (a record that names its fix) in the window.
  const fixes = new Set(db.keyed('diagnose:').filter(e => e.kind === 'made' && e.at >= from && e.at <= now).map(e => e.body?.id).filter(Boolean));
  for (const r of recs) if (r.body?.fix) fixes.add(r.body.fix);
  for (const id of fixes) {
    const mine = all.filter(r => r.body?.fix === id);
    const text = String(db.ticket(id)?.body ?? '');
    const check = mine.some(r => CODES[r.body.code]?.checks);
    const need = [...MARKS, ...(check ? ['Check:', 'Log:'] : [])];
    if (!mine.length || need.some(m => !text.includes(m))) n++;
  }

  // The second source: a failed step or a fault the watch saw, with no record of its key.
  const have = new Set(all.map(r => r.key));
  for (const [prefix] of [['engine:step.failed:'], ['engine:fault.seen:']])
    for (const e of db.eventsKeyed(prefix)) if (e.at >= from && e.at <= now && !have.has(`fault:${e.key.slice(prefix.length)}`)) n++;

  return n + (recs.length ? 0 : 1);
}

// `faults --hours <n> --unknown`: the engine records of the window with the code unknown whose step broke past its retries (a fourth
// break of one run and step, or past limits.unknownTries, whichever comes first), filed or not; each record whose code is not listed;
// each code that src/diagnose.mjs RAISED names and the list lacks; 1 when the window holds no record. A fault that passed on a retry
// is not counted. Owner classes and archived repositories are no engine fault (`engine: false`) and stay outside.
export function unknownCount(db, hours, { tries = DEFAULT_POLICY.unknownTries } = {}) {
  const now = db.now(), all = db.keyed('fault:').filter(e => e.kind === 'fault');
  const first = all.length ? Math.min(...all.map(r => r.at)) : null;
  const from = Math.max(now - hours * HOUR, first ?? -Infinity);
  const recs = all.filter(r => r.at >= from && r.at <= now);
  const engine = recs.filter(r => CODES[r.body?.code]?.engine !== false);
  let n = engine.filter(r => !CODES[r.body?.code]).length;
  const steps = new Map();
  for (const r of engine) if (r.body?.code === 'unknown') {
    const k = `${r.body.run}\n${r.body.step}`, g = steps.get(k) ?? { breaks: 0, spent: 0 };
    g.breaks++; g.spent = Math.max(g.spent, r.body.retriesSpent ?? 0);
    steps.set(k, g);
  }
  for (const g of steps.values()) if (g.breaks >= 4 || g.spent >= tries) n++;
  for (const c of Object.keys(RAISED)) if (!CODES[c]) n++;
  return n + (recs.length ? 0 : 1);
}
