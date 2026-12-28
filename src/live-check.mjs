// The last live check of a build: a look at the live system that only the engine machine can make (a screen of the app, a read of the
// live factory, a test on the live board). A build runs anywhere and never waits on this machine for it. It ships its code and names
// the check in `leftOut` with the state "live". Once its steps are done, the merge included, the run waits at the step LIVE, holds no
// slot, and its ticket gets a proof check (src/proof-read.mjs), a side job of the engine machine. The ticket is done only when each
// check was seen. One seen wrong, or one that could not be made, goes back to the build with what was seen.
import { time } from './until.mjs';
import { ENGINE_MACHINE } from './proof-typed.mjs';
import { fromOwner } from './inputs.mjs';
import { lookThing, readersOf } from './moot.mjs';

export const LIVE = 'live-check', LIVE_ROUNDS = 3;
const LIVE_TRIES = 3, UNREAD_WAIT_MS = 30 * 60_000, UNREAD_ROUNDS = 48, NOT_YET_MS = 6 * 3600_000, NOT_YET_MAX_MS = 72 * 3600_000, SAFETY_MS = 60 * 60_000, AGAIN_MS = 60_000, PENDING = 'proofsched:pending:'; // PENDING: src/proof-schedule.mjs
const ANSWER = 'livecheck:'; // livecheck:<run>:<round> = [{ part, seen, saw }]

// The live checks a done result hands over.
export const liveParts = out => (out?.status === 'done' && Array.isArray(out.leftOut) ? [...new Set(out.leftOut.filter(e => e?.state === 'live' && !e.ticket).map(e => String(e.part ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean))] : []);

// A live part is one yes or no question about what is already true, so its text is a question. A part that is not one asks someone to
// DO a step (set a flag, run a probe): the proof check only looks, so it would answer "not yet" at every look and nothing would ever do
// the step (live, 2026-12-27: two tickets waited 6 hours at a time for a step on the engine machine that nobody ran). The shape of
// the answer decides, never a word of the ticket.
export const liveDoes = out => liveParts(out).filter(p => !/\?$/.test(p));
export const DOES_BACK = parts => `Your result hands over a step to do as a live check: ${parts.map(p => `"${p.slice(0, 300)}"`).join('; ')}. A live check is one yes or no question about what is already true, and its text ends with a question mark: the check on the engine machine only looks, it never does a step, so nothing would ever do this one. Do the step in this run. When it must run on the engine machine, end blocked with "needs": ["engine"] (a name of the list of machine abilities you were given), and the engine runs this step there. Then name in "leftOut" with the state "live" only a question about the result of the step. Send the whole RESULT line again.`;

// What the live checks declare they need of a machine, by the names of src/places.json (a field of the leftOut entry, never its words):
// "needs": ["engine"] for a check that reads the live engine, ["desktop-app"] for an app installed there. A check that declares none is
// made on any machine whose sheet reports what a proof check needs.
export const liveNeeds = out => (out?.status === 'done' && Array.isArray(out.leftOut) ? [...new Set(out.leftOut.filter(e => e?.state === 'live' && !e.ticket).flatMap(e => (Array.isArray(e.needs) ? e.needs : [])).filter(n => typeof n === 'string' && n.trim()).map(n => n.trim()))] : []);

const pendingOf = (db, id) => { try { return JSON.parse(db.kv(PENDING + id) ?? 'null'); } catch { return null; } };
const answerOf = (db, run, round) => { try { return JSON.parse(db.kv(`${ANSWER}${run}:${round}`) ?? 'null'); } catch { return null; } };

// The due proofs of a check of live parts, in the shape of a judged proof (src/proof-read.mjs proofsDue).
export const liveDue = (ticket, live) => live.parts.map((part, i) => ({ line: i + 1, text: part, live: true, target: 'yes', readOn: ENGINE_MACHINE, method: null,
  source: { type: 'judged-text', text: `the live system, now that the change of ${ticket.id} is merged`, question: part } }));

// The proof check of a run's live parts is asked for: the next tick starts it (src/controller.mjs startProofChecks). False while another
// check of the ticket is pending.
function askLive(db, ticket, live) {
  const now = pendingOf(db, ticket.id);
  if (now) return now.live?.run === live.run && now.live.round === live.round;
  db.kv(PENDING + ticket.id, JSON.stringify({ at: db.now(), lines: live.parts.map((_, i) => i + 1), live }));
  return true;
}

// What the check read, by the line number of liveDue: { value } or { unread, reason }. The answer ends the wait of the run that asked (liveAnswered).
export function liveRead(db, ticketId, live, got) {
  const rows = live.parts.map((part, i) => { const c = got.get(i + 1) ?? { unread: true }; const notYet = c.notYet === true && c.noEvent !== true && (c.unread === true || Number(c.value) !== 1); return { part, unread: c.unread === true && c.ended !== true && !notYet && c.noEvent !== true, ...(notYet ? { notYet: true, ...(c.watches != null ? { watches: c.watches } : {}) } : {}), seen: c.unread !== true && Number(c.value) === 1, saw: String((c.unread === true ? `not checked: ${c.reason ?? 'no reason given'}` : c.saw) ?? '').slice(0, 500) }; });
  db.tx(() => {
    db.kv(`${ANSWER}${live.run}:${live.round}`, JSON.stringify(rows));
    db.kvDelete(PENDING + ticketId);
    db.addEntry({ ticket: ticketId, kind: 'note', key: `live-check:${live.run}:${live.round}`, body: { text: `The live check on the engine machine: ${rows.map(r => `${r.seen ? 'seen' : 'not seen'}: ${r.part}${r.saw ? ` (${r.saw})` : ''}`).join('; ')}` } });
  });
}

// A check whose run ended with nothing read is asked again, LIVE_TRIES times in all: it is never lost. After that it reads as not checked.
export function liveFailed(db, d) {
  const tries = (d.live.tries ?? 0) + 1;
  if (tries < LIVE_TRIES) db.kv(PENDING + d.outcome, JSON.stringify({ at: d.at, lines: d.lines, live: { ...d.live, tries } }));
  else liveRead(db, d.outcome, d.live, new Map(d.lines.map(n => [n, { unread: true, ended: true, reason: `the proof check ended ${tries} times before it read anything` }])));
}

// Does the run that asked still wait? A cancelled ticket or an ended run needs no check.
export const liveWanted = (db, t, live) => t?.intent !== 'cancelled' && ['running', 'waiting', 'interrupted'].includes(db.run(live.run)?.state);

const BACK = rows => `Your change is merged, and its live check on the engine machine did not pass. ${rows.map(r => `"${r.part}": ${r.saw || 'it was not so'}`).join('; ')}. Find the cause and fix it: start from the newest main (git fetch origin, then git reset --hard origin/main: your commits are on main) and commit the fix, which goes out as a second change on this ticket. Name the same live check in "leftOut" again, with the state "live". When the check itself cannot be made, say so in a question to the owner.`;

// Has the check answered the run that waits at this step (src/controller.mjs ended)?
export const liveAnswered = (db, held) => !!held?.output?.live && answerOf(db, held.output.live.run, held.output.live.round) !== null;

// What a "not yet" answer waits for. Each such row must name it in `watches`, as a look-again does (src/moot.mjs lookThing): a ticket, a
// pull request, a release, a process, or a time within 24 hours with its reason in `saw`. A time counts once for each part (`timed`):
// when it passed and the part is still not true, the next answer must name one of the four, or the work goes back to the build.
// Null `fault` says it is valid: { hold, thing, timed }. The field decides, never a word of the ticket.
async function namedWaits(db, rows, was, ticket, readers) {
  const things = [], timed = [...(was.timed ?? [])];
  for (const r of rows) {
    const w = await lookThing(db, r.watches, { readers, ticket: db.ticket(ticket.id) ?? ticket, reason: r.saw });
    const why = w.fault ?? (w.gone ? `what it names has ended (${w.gone})` : w.thing.type === 'time' && timed.includes(r.part) ? 'its time was used already, and the part is still not so: name a ticket, pull request, release or process, or say it is not so' : null);
    if (why) return { fault: `"not yet" gave no valid thing it waits for (${why})` };
    if (w.thing.type === 'time') timed.push(r.part);
    things.push(w.thing);
  }
  const times = things.filter(t => t.type === 'time').map(t => t.at), other = things.find(t => t.type !== 'time');
  return { hold: Math.min(...times, ...(other ? [db.now() + NOT_YET_MS] : [])), ...(other ? { thing: other } : {}), timed: [...new Set(timed)] };
}

// The end of a run whose build named live checks: null when each was seen (or none was named), { state } while it waits or goes back to
// its build, { fail } after LIVE_ROUNDS checks that did not pass.
export async function liveCheck(db, { run, runbook, ticket, outputs, scope = '', adapters = {}, rules = {} }) {
  const step = runbook.steps.findLast(s => s.kind === 'agent' && liveParts(outputs[s.id]).length);
  if (!step) return null;
  const sid = `${scope}${runbook.id}/${LIVE}`, prior = db.step(run, sid), was = prior?.output?.live ?? null;
  if (prior?.state === 'done') return null;
  // The answer ends this wait (liveAnswered); the time is a safety look, or the next ask while another check of the ticket is pending.
  const waits = live => db.tx(() => {
    db.setStep(run, sid, 'waiting', { live, until: time(db.now() + (askLive(db, ticket, live) ? SAFETY_MS : AGAIN_MS)) });
    return { state: 'waiting', step: sid };
  });
  if (prior?.state !== 'waiting' || !was) return waits({ run, round: Number(db.kv(`${ANSWER}${run}`) ?? 0) + 1, parts: liveParts(outputs[step.id]), needs: liveNeeds(outputs[step.id]), since: db.now() });
  // A check told that the thing it looks for has not happened yet is looked at again later: the build has nothing to fix.
  // An instruction of the owner ends the hold at once: the build runs again and reads it (src/inputs.mjs fromOwner).
  const heard = was.hold > db.now() && db.entries(ticket.id).some(e => fromOwner(e) && e.at >= (was.heldAt ?? was.hold - NOT_YET_MS));
  if (heard) {
    db.tx(() => {
      db.kvDelete(`${ANSWER}${run}:${was.round}`);
      db.setStep(run, sid, 'redo');
      for (const s of runbook.steps.slice(runbook.steps.indexOf(step))) db.setStep(run, `${scope}${runbook.id}/${s.id}`, 'redo');
    });
    return { state: 'waiting', step: `${scope}${runbook.id}/${step.id}`, redo: step.id };
  }
  // A hold that waits for a ticket, pull request, release or process ends when it ends (src/moot.mjs sets `moot`), or at its time.
  // A hold stored before the answer named a thing ends at its time; its next check is asked under this rule.
  if (was.hold > db.now() && !prior.output?.moot) return db.tx(() => { db.setStep(run, sid, 'waiting', { live: was, ...(was.thing ? { thing: was.thing } : {}), until: time(was.hold) }); return { state: 'waiting', step: sid }; });
  const rows = answerOf(db, run, was.round);
  if (!rows) return waits({ ...was, hold: 0, thing: null }); // the hold ended (by its time or its thing): ask again
  let bad = rows.filter(r => !r.seen);
  if (bad.length && bad.every(r => r.notYet) && db.now() - (was.since ?? db.now()) < NOT_YET_MAX_MS) {
    const named = await namedWaits(db, bad, was, ticket, readersOf({ db, adapters, rules }));
    if (!named.fault) {
      const { hold, thing, timed } = named, heldAt = db.now();
      return db.tx(() => {
        db.kvDelete(`${ANSWER}${run}:${was.round}`);
        db.setStep(run, sid, 'waiting', { live: { ...was, hold, heldAt, timed, thing: thing ?? null }, ...(thing ? { thing } : {}), until: time(hold) });
        return { state: 'waiting', step: sid };
      });
    }
    // An ordinary failed check: it goes back to its build now, with what was seen and why the wait was refused.
    bad = bad.map(r => ({ ...r, notYet: false, saw: `${r.saw || 'it was not so'} (${named.fault})` }));
  }
  db.kv(`${ANSWER}${run}`, String(was.round));
  // A check that could not be made (for example, the release it asks about is not installed yet) is no result: the build cannot fix it
  // and was.round of it does not count toward the fail. The run looks again every 30 minutes, for a day at most.
  const unreadKey = `${ANSWER}${run}:unread`, unread = Number(db.kv(unreadKey) ?? 0);
  if (bad.length && bad.every(r => r.unread) && unread < UNREAD_ROUNDS) {
    db.kv(unreadKey, String(unread + 1));
    db.setStep(run, sid, 'waiting', { live: { ...was, round: was.round + 1 }, until: time(db.now() + UNREAD_WAIT_MS) });
    return { state: 'waiting', step: sid };
  }
  if (!bad.length) { db.setStep(run, sid, 'done', { live: was, saw: rows }); return null; }
  db.tx(() => {
    db.addEntry({ ticket: ticket.id, kind: 'instruction', key: `live-check:${run}:${sid}:${was.round}`, body: { text: BACK(bad) } });
    db.setStep(run, sid, 'redo');
    for (const s of runbook.steps.slice(runbook.steps.indexOf(step))) db.setStep(run, `${scope}${runbook.id}/${s.id}`, 'redo');
  });
  const to = `${scope}${runbook.id}/${step.id}`;
  if ((was.round - unread) % LIVE_ROUNDS === 0) return { fail: `the live check did not pass ${LIVE_ROUNDS} times: ${bad.map(r => `${r.part} (${r.saw})`).join('; ')}`, step: to };
  return { state: 'waiting', step: to, redo: step.id };
}
