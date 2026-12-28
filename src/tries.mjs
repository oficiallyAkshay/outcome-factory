// The tries: one row for each send of one agent step to one machine (the `tries` table, src/db.mjs). A try records what happened: the
// machine, the sheet it had, the needs of the run, and how the send ended. It holds no verdict about where a ticket may run.
// A step sent again after a result fault is the same try. An engine start closes every open try `restart`.
import { createHash } from 'node:crypto';
import { scrub } from './secrets.mjs';
import { OPEN_RUN } from './stage.mjs';
import { ENGINE, OTHER, cellName } from './sheets.mjs';

export { ENGINE, OTHER, cellName };
const ENDS = ['done', 'failed', 'lacked', 'cancelled', 'restart'];
const HOUR_MS = 3_600_000;

// The machine a step is sent to: this Mac, the other Mac, or the cell whose address the engine passes as `--host`.
export const machineOf = (away, cellId) => (!away || away.via ? ENGINE : away.host && cellId ? cellName(cellId) : OTHER);

// The hash of the newest sheet the engine holds of the machine (src/sheets.mjs), or null when it holds none.
export const sheetHashOf = (db, machine) => db.sheetRows().find(r => r.machine === machine)?.hash ?? null;

// The hash of the ticket text and its answers: a lack of a machine stops counting when it changes.
export const inputsHash = (db, ticket) => createHash('sha1').update(JSON.stringify([ticket?.title, ticket?.body, (db.entries?.(ticket?.id, 'answer') ?? []).map(a => a.body)])).digest('hex').slice(0, 16);

// Opens the try of a send. Never throws: a try that cannot be written must not stop the step.
export function openTry(db, { run, step, ticket, machine, needs, hash }) {
  try { return db.tryOpen({ run, step: step ?? '', ticket: ticket ?? null, machine, sheet: sheetHashOf(db, machine), needs, inputs: hash ?? null }); } catch { return null; }
}

// The end of a try from the fault `e` of the call (null: the call returned). `lacked` is set where the engine marks what a machine
// lacks (a stay-here mark, a job runner's refusal, a limit of the machine, an archived repository, no answer after the set tries):
// { reach: 'ticket' | 'run', why }. An account or usage limit, a cancel, heat, a network drop and a cell that went down are never a lack.
export function endOf(e, { aborted = false } = {}) {
  if (!e) return { ended: 'done' };
  if (e.lacked) return { ended: 'lacked', reach: e.lacked.reach ?? e.lacked, why: e.lacked.why ?? e.message };
  if (aborted || e.aborted) return { ended: 'cancelled', why: e.message };
  return { ended: 'failed', why: e.message };
}

export function closeTry(db, id, end) {
  if (id == null) return false;
  try { return db.tryEnd(id, end.ended, end.why == null ? null : scrub(end.why), end.reach ?? null); } catch { return false; }
}

// Whether the agent of a run did its own GitHub writes outside the engine's limiter: its step went to another machine, or through the
// job receiver of this one (the try of such a step names the engine machine, so the try alone does not tell). The sender marks the run
// when it sends the step away (adapters/agent/cli.mjs, beside openTry); the tries of other machines count too, for a run marked before this mark existed.
export const markRanAway = (db, run) => { if (run) db.kv(`ranaway:${run}`, '1'); };
export const ranAway = (db, run) => !!db?.kv?.(`ranaway:${run}`) || !!db?.triesOf?.(run).some(t => t.machine !== ENGINE);

// A try that never went out: the engine found before the send that the machine lacks what the step needs, and the step runs here.
export function lackedTry(db, { run, step, ticket, machine, needs, reach, why }) {
  const id = openTry(db, { run, step, ticket, machine, needs });
  return closeTry(db, id, { ended: 'lacked', reach, why });
}

// `outcome-factory slots check --unnamed`: one number.
//   agent steps sent in the last 24 hours (a stored prompt in run_inputs) with no try that names a machine and a sheet
//   + tries whose machine is not a name the engine knows (the engine Mac, the other Mac, a cell with a known id) or whose sheet hash
//     is not kept for that machine
//   + tries of an ended or dead run with no `ended`
//   + runs that hold a slot their row does not name (a place or goes row left in the intake table, or a slot no kind names)
//   + 1 when no agent step was sent in that time.
// The window starts at the first try the engine ever wrote: a step sent before that moment had no try to write, and no later work can name it.
export function checkUnnamed(db, { cells = [], now = db.now() } = {}) {
  const since = Math.max(now - 24 * HOUR_MS, db.firstTry() ?? 0), tries = db.triesSince(since), kept = new Set(db.sheetRows().map(r => `${r.machine}\n${r.hash}`));
  // A cell that is gone stays a known name while the engine keeps a sheet of it.
  const known = new Set([ENGINE, OTHER, ...cells.map(c => cellName(c.id)), ...[...kept].map(k => k.split('\n')[0]).filter(m => m.startsWith('cell:'))]);
  const sent = db.sentSteps(since);
  let n = 0;
  for (const s of sent) if (!tries.some(t => t.run === s.run && t.step === s.step && t.machine && t.sheet)) n++;
  for (const t of tries) if (!known.has(t.machine) || (t.sheet && !kept.has(`${t.machine}\n${t.sheet}`))) n++;
  for (const t of tries) if (t.ended == null && !OPEN_RUN.includes(t.runState)) n++;
  for (const r of db.slotRuns()) if (!slotNamed(r.slot, known)) n++;
  n += db.slotRowsLeft();
  if (!sent.length) n++;
  return n;
}
const slotNamed = (slot, known) => {
  const place = String(slot).replace(/\+goes$/, '');
  return place === 'local' || place === 'remote' || place === 'here' || (place.startsWith('burst:') && known.has(cellName(place.slice(6))));
};
