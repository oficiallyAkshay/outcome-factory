// The old placement marks are gone: where a ticket may run is decided at each ask from the sheet of each machine and the tries
// (src/may-host.mjs), and nothing is stored about it. dropOldMarks removes what earlier versions stored; checkOldMarks is
// `outcome-factory slots check --old-marks`.
import { STAYWHY, BOUND } from '../adapters/agent/remote.mjs';
import { splitSlot } from './db.mjs';
import { ENGINE, OTHER } from './sheets.mjs';
import { needLog, knownNeed } from './needs.mjs';

// Rows of the intake table that earlier versions wrote to keep a ticket on one machine, and the stays value of a run's slot.
export const OLD_ROWS = ['here:', 'heremeta:', 'heretry:', 'versions:', 'nocell:'];
const STAYS_VALUE = 'here';
const DAY_MS = 86_400_000;
// A job command's refusal of --secret-env, in the words it gave.
const SECRET_FLAG = /unknown (?:argument|option|flag)s?:?\s*['"`]?--secret-env\b/i;

// At start: deletes each old row, and gives a run whose slot holds the stays value no place and a stay reason (a run with a reason
// stays here). Returns how many it removed; a second start finds none.
export function dropOldMarks(db) {
  let n = 0;
  for (const p of OLD_ROWS) for (const k of db.kvKeys(p)) { db.kvDelete(k); n++; }
  for (const r of db.slotRuns()) {
    const id = r.id;
    if (splitSlot(r.slot).place !== STAYS_VALUE) continue;
    db.kvDelete(`place:${id}`);
    if (db.kv(`${STAYWHY}${id}`) === null) db.kv(`${STAYWHY}${id}`, 'it stays on this machine');
    n++;
  }
  // A run kept here because its rule files could not be built is placed anew: that failure passes, and the mark had no end.
  for (const k of db.kvKeys(STAYWHY)) if (String(db.kv(k)).startsWith('the pack could not be built')) { db.kvDelete(k); db.kvDelete(`cell:moved:${k.slice(STAYWHY.length)}`); n++; }
  // A run kept and bound here because a job command refused --secret-env (the sign-ins its repository grants) is placed anew: that
  // command now gets the job without them (adapters/agent/remote.mjs remoteCall). Live, 2026-12-27: 46 such runs stood in line here.
  for (const k of db.kvKeys(STAYWHY)) if (SECRET_FLAG.test(String(db.kv(k)))) { const id = k.slice(STAYWHY.length); db.kvDelete(k); db.kvDelete(`${BOUND}${id}`); db.kvDelete(`cell:moved:${id}`); n++; }
  // The same refusal was also kept as a lacked try of the whole ticket, which bars every place with that sheet (src/may-host.mjs):
  // the runs freed above stood in line for this machine alone beside free slots elsewhere (live, 2026-12-27: 34 tickets).
  for (const t of db.lackedAll()) if (SECRET_FLAG.test(String(t.why ?? '')) && db.tryLackOver(t.id)) n++;
  return n;
}

// ---- The second table of what a try needs. It reads raw facts, the log of a ticket's need row included, and never calls needsOf (src/needs.mjs), so a fault in one table
// is seen by the other. Names only: what a sheet has for each name is NEED_FIELD.
const JOB_NEEDS = { review: ['board-data'], 'proof-check': ['board-data'] };
const NEED_FIELD = { 'signed-in-browser': 'browser', 'board-data': 'board' };
const WORK = 'work'; // a need a step gave: its row is cleared once the step ends, so neither table counts it

// The `needs` of the steps of a job's runbook and of the runbooks it reaches through workflow steps (the setting `runbooks`).
function runbookNeeds(runbooks, id, seen = new Set()) {
  if (!runbooks || seen.has(id) || !Object.hasOwn(runbooks, id)) return [];
  seen.add(id);
  return (runbooks[id].steps ?? []).flatMap(s => (s.kind === 'workflow' ? runbookNeeds(runbooks, s.workflow, seen) : s.needs ?? []));
}

// The names a try of `run` needed, from: the repository grant of the settings, the job of the run, the labels `needs:<name>` of the
// ticket, and the notes a step wrote before the try (`needs:<ticket>:<names>`).
export function derivedNeeds(db, t, { settings = {} } = {}) {
  const ticket = (t.ticket && db.ticket(t.ticket)) || {}, out = new Set();
  if (ticket.repo && (settings.railwayOnly ?? []).includes(ticket.repo)) out.add(`repo:${ticket.repo}`);
  for (const n of settings.repoNeeds?.[ticket.repo] ?? []) out.add(n);
  // The job of the ticket: the engine reads the needs of the job a try belongs to from its ticket, so a side run (a proof check, a
  // review) of a ticket of another job is tried with that job's needs.
  for (const n of JOB_NEEDS[ticket.job] ?? []) out.add(n);
  for (const n of runbookNeeds(settings.runbooks, ticket.job)) out.add(n);
  for (const l of ticket.labels ?? []) if (/^needs:\S/.test(l)) out.add(l.slice('needs:'.length));
  // Each note holds the whole list a step gave so far, so the newest note before the try is the list; a person's answer after it ends the need.
  // The log of the row says it exactly; a ticket with no log has only its notes.
  const log = needLog(db, t.ticket);
  if (log?.length && log[0].at <= t.start) {
    for (const n of log.filter(x => x.at <= t.start).at(-1).needs) out.add(n);
    return known(out);
  }
  const notes = db.entries(t.ticket, 'note').filter(e => String(e.key).startsWith(`needs:${t.ticket}:`) && e.at < t.start).sort((a, b) => a.at - b.at);
  const last = notes[notes.length - 1];
  if (last && !db.entries(t.ticket, 'answer').some(a => a.at > last.at && a.at < t.start)) for (const n of String(last.key).slice(`needs:${t.ticket}:`.length).split(',')) if (n) out.add(n);
  return known(out);
}
// A name off the list of needs holds no ticket (src/needs.mjs drops it), so it is no need of a try either.
const known = names => new Set([...names].filter(n => n !== WORK && knownNeed(n)));

// Does the sheet cover the names? repo:<key> is in sheet.repos; a name with a field is that flag; any other name is no claim of a sheet.
const covers = (sheet, names) => [...names].every(n => (n.startsWith('repo:') ? (sheet.repos ?? []).includes(n.slice(5)) : NEED_FIELD[n] ? sheet[NEED_FIELD[n]] === true : true));
const sheetOf = (rows, machine, hash) => { try { const r = rows.find(x => x.machine === machine && x.hash === hash); return r ? JSON.parse(r.body) : null; } catch { return null; } };

// `outcome-factory slots check --old-marks`: one number, the sum of four counts.
//   (1) old rows on the board, runs whose slot is the stays value, and place or goes rows left in the intake table
//   (2) tries of the last 24 hours whose recorded needs differ from the second table, or whose recorded sheet does not meet it
//   (3) 1 when a waiting or ready ticket needs, by the second table, what a machine with a free slot lacks, and the refusal table
//       holds no row of the last 24 hours
//   (4) 1 when no try was recorded in the last 24 hours
// The recorded needs are what the engine's own derivation (src/needs.mjs needsOf) wrote into each try; the second table is this module's.
// settings: { railwayOnly, repoNeeds } of the settings file. free: the machines that have a free slot now (default: each machine that has a sheet).
export function checkOldMarks(db, { settings = {}, free = null, now = db.now() } = {}) {
  const since = now - DAY_MS, rows = db.sheetRows();
  let n = 0;
  for (const p of OLD_ROWS) n += db.kvKeys(p).length;
  n += db.slotRuns().filter(r => splitSlot(r.slot).place === STAYS_VALUE).length + db.slotRowsLeft();
  const tries = db.triesFrom(since);
  for (const t of tries) {
    const want = derivedNeeds(db, t, { settings }), had = new Set((t.needs ?? []).filter(x => x !== WORK));
    const sheet = sheetOf(rows, t.machine, t.sheet);
    if (want.size !== had.size || [...want].some(x => !had.has(x)) || (t.sheet && sheet && !covers(sheet, want))) n++;
  }
  const machines = free ?? [...new Set(rows.map(r => r.machine))].concat(rows.some(r => r.machine === ENGINE) ? [] : [ENGINE]);
  if (!db.refusalRows().some(r => r.last >= since)) {
    const mayBe = db.tickets().filter(t => ['new', 'ready', 'waiting'].includes(t.stage) && t.job);
    const lacksSome = t => {
      const want = derivedNeeds(db, { ticket: t.id, run: null, start: now }, { settings });
      return machines.some(m => { const s = sheetOf(rows, m, rows.find(r => r.machine === m)?.hash); return s && !covers(s, want); });
    };
    if (mayBe.some(lacksSome)) n++;
  }
  if (!tries.length) n++;
  return n;
}
export { ENGINE };
