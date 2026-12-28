// A run that has waited more than 48 hours is let go (the ticket "End a run that has waited 48 hours"). The age counts from the ticket's
// first wait since a person or an outside event last changed it: a new wait, a new look or a new run does not reset it. Let go means: the
// work is saved (a `saved:` entry), the run ends withdrawn with the cause `age`, and the ticket keeps its open question. A wait with no
// question gets one question that names what it waited for, since when, and what the engine reads now; one that only waited for a time to
// pass starts again with no question. The answer starts a new run from the saved work (src/runner.mjs orphanAsk). When the named thing changes so the question is moot, the engine closes it with a note and the
// ticket starts again. A run that only waits for its own open pull request, with no failing check and no conflict, is kept.
// Each step is written so that the next tick completes it once: the save first, then the end and its marker in one write, then the question.
import { fromOwner } from './inputs.mjs';
import { describe, thingFault } from './thing.mjs';
import { readThing, SLOW } from './moot.mjs';
import { HOUR } from './time.mjs';

export { HOUR };
export const LIMIT_MS = 48 * HOUR;
export const CHECK_KEY = 'oldwait:check', CHECK_EVERY_MS = 60_000;
export const firstKey = ticket => `oldwait:first:${ticket}`;    // kv: { change, at } the first wait since the last change
export const markKey = run => `oldwait:${run}`;                 // entry kind `oldwait`: the run that was let go
export const askKey = run => `oldwait:ask:${run}`;              // kv: the round asked, 'kept' (an open question was kept), 'closed' or 'none'
export const readKeyOf = run => `oldwait:read:${run}`;          // kv: the last time the thing of a question was read
export const exemptKey = run => `oldwait:exempt:${run}`;        // kv: { at } the last time the run was found to wait for its healthy pull request
export const CLOSED = run => `oldwait:closed:${run}`;           // the key of the note that closes the question

// The latest time a person or an outside event changed the ticket: its reopen, an answer or note of his, a pull request event, or the
// engine's closing note of an age question (the age starts again from it).
// The latest time a person changed the ticket: its reopen, an answer or note of his, or the engine's closing note of an age question.
export function changeAt(db, id) {
  let at = db.ticket(id)?.opened ?? 0;
  for (const e of db.entries(id)) if ((fromOwner(e) || String(e.key ?? '').startsWith('oldwait:closed:')) && e.at > at) at = e.at;
  return at;
}
// The latest pull request event of each ticket (an outside event), read only when a wait is old enough to be let go.
export const eventTimes = db => new Map(db.raw.prepare(`SELECT ticket, max(at) a FROM events WHERE type LIKE 'pr.%' GROUP BY ticket`).all().map(r => [r.ticket, r.a]));

// The age record of a ticket that waits: the first wait since his last change, kept so a new wait or a new run never resets it. A wait
// that began before the engine kept this record counts from the time its step began. A tick that changes nothing writes nothing.
export function firstWait(db, id, waitAt) {
  const change = changeAt(db, id);
  let was = null;
  try { was = db.kvJson(firstKey(id)); } catch { /* none */ }
  const rec = !was || was.change !== change ? { change, at: Math.max(waitAt, change) } : { change, at: Math.min(was.at, Math.max(waitAt, change)) };
  if (!was || was.change !== rec.change || was.at !== rec.at) db.kvJson(firstKey(id), rec);
  return rec;
}

const wholeSaved = (db, run) => db.raw.prepare(`SELECT body FROM entries WHERE kind='saved' AND ticket=(SELECT ticket FROM runs WHERE id=?)`).all(run).some(r => JSON.parse(r.body).run === run && JSON.parse(r.body).whole === true);

// A run that waits for its own pull request, which is open with no failing check and no conflict, is no old wait. A read that fails keeps it.
async function exempt(db, r, held, readers) {
  const t = held.output?.thing;
  if (t?.type !== 'pull-request' || !readers.prHealth || t.number !== db.pr(r.id)) return false;
  try {
    const v = await readers.prHealth(t.repo, t.number);
    return !v || (v.state === 'open' && !v.failing && !v.conflicting);
  } catch { return true; }
}

const since = at => new Date(at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

// What the engine reads now about the thing a wait named, in one sentence.
async function readNow(db, t, readers) {
  const res = await readThing(db, t, readers);
  return res.state === 'open' ? `The engine reads ${describe(t)} as still open.` : res.state === 'gone' ? `The engine reads ${describe(t)} as gone: ${res.why}.` : `The engine cannot read ${describe(t)} now (${res.why}).`;
}

// One pass. `save(run)` keeps the work and returns true when a whole `saved` entry exists for it. `askOwner(ticket, q)` asks the question and
// returns its round. Returns { read, kept, failed, ended, asked, closed }. The pass is recorded each time (at most once a minute).
export async function oldWaitCheck(db, { readers = {}, save = async () => true, askOwner = () => null, live = new Set() } = {}) {
  const now = db.now(), out = { read: 0, kept: 0, failed: 0, ended: [], asked: [], closed: [] };
  let events = null; // read at the first waiting run, once for the pass
  for (const r of db.runsIn('waiting')) {
    if (live.has(r.id)) continue;
    const held = db.waitingStep(r.id);
    if (!held || held.output?.unapproved) continue; // a look nothing approved waits for the owner, however long
    out.read++;
    const rec = firstWait(db, r.ticket, held.at);
    if (now - rec.at <= LIMIT_MS) continue;
    if (now - Math.max(rec.at, (events ??= eventTimes(db)).get(r.ticket) ?? 0) <= LIMIT_MS) continue; // an outside event since then starts the age again
    if (await exempt(db, r, held, readers)) { db.kvJson(exemptKey(r.id), { at: now }); out.kept++; continue; }
    // The save comes first: a save that fails leaves the run waiting, and the next tick tries again.
    let whole = false;
    try { whole = await save(r); } catch { whole = false; }
    if (!whole) { out.failed++; continue; }
    const moved = db.tx(() => {
      if (!db.moveRun(r.id, ['waiting'], 'cancelled', { reason: 'withdrawn', by: 'age', stop: { reason: 'age', on: [] } })) return false;
      db.addEntry({ ticket: r.ticket, kind: 'oldwait', key: markKey(r.id), body: { run: r.id, sid: held.id, thing: held.output?.thing ?? null, since: rec.at, asked: held.output?.asked ?? null, picks: !!held.output?.picks } });
      return true;
    });
    if (!moved) continue;
    db.kvDelete(`savedSig:${r.id}`); // the save after the cut: the stop and its save are then in order (src/stops-unsaved.mjs)
    try { await save(r); } catch { /* the sweep saves it again */ }
    out.ended.push(r.id);
  }
  for (const m of db.raw.prepare(`SELECT ticket, body FROM entries WHERE kind='oldwait' ORDER BY rowid`).all()) {
    const b = JSON.parse(m.body), done = db.kv(askKey(b.run));
    if (done === 'closed' || done === 'none') continue;
    const t = db.ticket(m.ticket);
    if (!t) { db.kv(askKey(b.run), 'none'); continue; }
    if (done == null) {
      if (t.intent !== 'open') { db.kv(askKey(b.run), 'none'); continue; }
      const open = db.openQuestion(m.ticket);
      if (open) { db.kv(askKey(b.run), 'kept'); continue; } // the question stays: nothing is asked twice
      if (db.entries(m.ticket, 'answer').some(a => a.at > (db.run(b.run)?.ended ?? 0)) || db.entries(m.ticket, 'note').some(e => e.key === CLOSED(b.run))) { db.kv(askKey(b.run), 'none'); continue; }
      // A wait for a time names nothing a person could change, and its only answer was to start again: the engine does that itself.
      if (!b.thing || thingFault(b.thing) || b.thing.type === 'time') {
        db.tx(() => {
          db.addEntry({ ticket: m.ticket, kind: 'note', key: CLOSED(b.run), body: { text: `${m.ticket} waited for a time to pass since ${since(b.since)}, over 48 hours, so it starts again from its saved work.` } });
          db.refreshStage(m.ticket);
        });
        db.kv(askKey(b.run), 'closed');
        out.closed.push({ ticket: m.ticket, round: null });
        continue;
      }
      const named = describe(b.thing);
      const now_ = await readNow(db, b.thing, readers);
      const round = askOwner(m.ticket, {
        text: `Should ${m.ticket} start again after its long wait?`,
        body: `The run of ${m.ticket} waited for ${named} since ${since(b.since)}. That is over 48 hours, so the run ended and its work is saved. ${now_}`,
        choices: [{ label: 'Start again', description: `${m.ticket} starts a new run from its saved work now.` }],
        suggestion: 'Start again: the new run reads the main branch as it is now.',
        evidence: `${now_} The wait began ${since(b.since)}.`,
      });
      if (round != null) { db.kv(askKey(b.run), String(round)); out.asked.push({ ticket: m.ticket, round }); }
      continue;
    }
    if (done === 'kept') continue;
    // The question this pass asked closes by itself when the thing it named changed so that the question is moot (no answer in his name).
    const q = db.openQuestion(m.ticket);
    if (!q || q.round !== Number(done) || !b.thing || thingFault(b.thing) || b.thing.type === 'time') continue;
    if (SLOW.includes(b.thing.type) && Number(db.kv(readKeyOf(b.run))) > now - HOUR) continue;
    db.kv(readKeyOf(b.run), String(now));
    const res = await readThing(db, b.thing, readers);
    if (res.state !== 'gone') continue;
    db.tx(() => {
      db.addEntry({ ticket: m.ticket, kind: 'note', round: q.round, key: `settled:${m.ticket}:${q.round}`, body: { text: `Question ${q.round} is closed with no answer needed: ${describe(b.thing)} changed (${res.why}), so ${m.ticket} starts again from its saved work.` } });
      db.addEntry({ ticket: m.ticket, kind: 'note', key: CLOSED(b.run), body: { text: `The age wait of ${b.run} ended: ${res.why}.` } });
      db.refreshStage(m.ticket);
    });
    db.kv(askKey(b.run), 'closed');
    out.closed.push({ ticket: m.ticket, round: q.round });
  }
  if (!db.kv(CHECK_KEY) || now - Number(db.kv(CHECK_KEY)) >= CHECK_EVERY_MS) db.kv(CHECK_KEY, String(now));
  return out;
}

// `outcome-factory stops --old-waits` (docs/reference/stops.md). Read only. The goal is 0.
//   waiting:  runs that wait more than 48 hours and are not exempt (not found waiting for a healthy pull request in the last 2 hours);
//   unfinished: runs ended by age with no whole `saved` entry, or with no open question, answer or closing note;
//   notStarted: runs ended by age whose question was answered more than 1 hour ago, that the start plan would place, with no new run;
//   idle: 1 when the age check did not run in the last 2 hours.
export function oldWaitParts(db, now = db.now(), placed = new Set()) {
  const p = { waiting: 0, unfinished: 0, notStarted: 0, idle: 0 };
  let events = null;
  for (const r of db.runsIn('waiting')) {
    const held = db.waitingStep(r.id);
    if (!held || held.output?.unapproved) continue;
    let rec = null;
    try { rec = db.kvJson(firstKey(r.ticket)); } catch { /* none */ }
    const change = changeAt(db, r.ticket), from0 = rec && rec.change === change ? Math.min(rec.at, Math.max(held.at, change)) : Math.max(held.at, change);
    if (now - from0 <= LIMIT_MS) continue;
    const from = Math.max(from0, (events ??= eventTimes(db)).get(r.ticket) ?? 0);
    if (now - from <= LIMIT_MS) continue;
    let ex = null;
    try { ex = db.kvJson(exemptKey(r.id)); } catch { /* none */ }
    if (ex?.at > now - 2 * HOUR) continue;
    p.waiting++;
  }
  for (const m of db.raw.prepare(`SELECT ticket, body FROM entries WHERE kind='oldwait'`).all()) {
    const b = JSON.parse(m.body), run = db.run(b.run);
    if (!run) continue;
    const t = db.ticket(m.ticket);
    const answered = db.entries(m.ticket, 'answer').filter(a => a.at > (run.ended ?? 0));
    const closed = db.entries(m.ticket, 'note').some(e => e.key === CLOSED(b.run));
    if (!wholeSaved(db, b.run) || (t?.intent === 'open' && !db.openQuestion(m.ticket) && !answered.length && !closed)) { p.unfinished++; continue; }
    const at = answered[0]?.at ?? null;
    if (at != null && at < now - HOUR && placed.has(m.ticket) && !db.runsOf(m.ticket).some(x => x.started > at)) p.notStarted++;
  }
  if (!(Number(db.kv(CHECK_KEY)) > now - 2 * HOUR)) p.idle = 1;
  return p;
}
export const oldWaitCount = (db, now, placed) => Object.values(oldWaitParts(db, now, placed)).reduce((a, b) => a + b, 0);
