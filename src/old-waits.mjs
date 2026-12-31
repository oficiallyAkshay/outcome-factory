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
import { HOUR, clock } from './time.mjs';

export { HOUR };
export const LIMIT_MS = 48 * HOUR;
export const CHECK_KEY = 'oldwait:check', CHECK_EVERY_MS = 60_000;
export const firstKey = ticket => `oldwait:first:${ticket}`;    // kv: { change, at } the first wait since the last change
export const markKey = run => `oldwait:${run}`;                 // entry kind `oldwait`: the run that was let go
export const askKey = run => `oldwait:ask:${run}`;              // kv: the round asked, 'kept' (an open question was kept), 'closed' or 'none'
export const readKeyOf = run => `oldwait:read:${run}`;          // kv: the last time the thing of a question was read
export const exemptKey = run => `oldwait:exempt:${run}`;        // kv: { at } the last time the run was found to wait for its healthy pull request
export const retryKey = run => `oldwait:retry:${run}`;        // kv: the time before which a save that was not whole is not tried again
export const SAVE_RETRY_MS = 10 * 60_000;
export const CLOSED = run => `oldwait:closed:${run}`;           // the key of the note that closes the question

// The latest time a person changed the ticket: its reopen, an answer or note of his, or the engine's closing note of an age question.
export function changeAt(db, id) {
  const opened = db.ticket(id)?.opened ?? 0;
  // Kept until an entry of a kind that can count is written: a pass that finds nothing new reads nothing here.
  const kept = db.viewMemo('changeAt', ['answer', 'note', 'instruction'].map(k => `entries:${k}`), () => new Map()), key = `${id}\n${opened}`;
  if (!kept.has(key)) kept.set(key, newestOwn(db, id, opened));
  return kept.get(key);
}
// Only the kinds that can count (the closing note is a note), newest first, up to the first that does: every waiting run asks at each
// pass, and a ticket's saved work is large to parse. Only an answer's body says whose it is.
function newestOwn(db, id, opened) {
  const rows = db.raw.prepare(`SELECT kind, key, CASE kind WHEN 'answer' THEN body END AS body, at FROM entries
    WHERE ticket=? AND kind IN ('answer','note','instruction') AND at>? ORDER BY at DESC`).iterate(id, opened);
  for (const r of rows) if (r.key.startsWith('oldwait:closed:') || fromOwner({ ...r, body: r.body && JSON.parse(r.body) })) return r.at;
  return opened;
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

const since = (at, now) => clock(at, { day: true, now });

// One pass. `save(run)` keeps the work and returns true when a whole `saved` entry exists for it. Returns { read, kept, failed, ended, asked, closed }. The pass is recorded each time (at most once a minute).
export async function oldWaitCheck(db, { readers = {}, save = async () => true, live = new Set() } = {}) {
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
    // A wait for a ticket that is still open goes on waiting for it as its blocker: no end, no question (src/runner.mjs holds the step on it).
    const th = held.output?.thing;
    if (th?.type === 'ticket' && !thingFault(th) && (await readThing(db, th, readers)).state === 'open') { out.kept++; continue; }
    // The save comes first: a save that fails leaves the run waiting, and the next tick tries again.
    // A save that is not whole waits 10 minutes before the next try: the run was tried at every pass, and each try wrote a record (one ticket
    // held 18,877 of them, 2026-12-30).
    if (now < Number(db.kv(retryKey(r.id)) ?? 0)) { out.failed++; continue; }
    let whole = false;
    try { whole = await save(r); } catch { whole = false; }
    if (!whole) { db.kv(retryKey(r.id), String(now + SAVE_RETRY_MS)); out.failed++; continue; }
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
      // A long wait never asks the owner to start the run again: a question with one choice is no call. The run starts again from its
      // saved work by rule; a wait that named a hand step of his asked him in src/runner.mjs.
      db.tx(() => {
        db.addEntry({ ticket: m.ticket, kind: 'note', key: CLOSED(b.run), body: { text: `${m.ticket} waited${b.thing && !thingFault(b.thing) && b.thing.type !== 'time' ? ` for ${describe(b.thing)}` : ' for time to pass'} since ${since(b.since, now)}, over 48 hours, so it starts again from its saved work.` } });
        db.refreshStage(m.ticket);
      });
      db.kv(askKey(b.run), 'closed');
      out.closed.push({ ticket: m.ticket, round: null });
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
