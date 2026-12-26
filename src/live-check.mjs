// The last live check of a build: a look at the live system that only the engine machine can make (a screen of the app, a read of the
// live factory, a test on the live board). A build runs anywhere and never waits on this machine for it. It ships its code and names
// the check in `leftOut` with the state "live". Once its steps are done, the merge included, the run waits at the step LIVE, holds no
// slot, and its ticket gets a proof check (src/proof-read.mjs), a side job of the engine machine. The ticket is done only when each
// check was seen. One seen wrong, or one that could not be made, goes back to the build with what was seen.
import { time } from './until.mjs';
import { ENGINE_MACHINE } from './proof-typed.mjs';

export const LIVE = 'live-check', LIVE_ROUNDS = 3;
const LIVE_TRIES = 3, LIVE_LATER = 8, LATER_MS = 30 * 60_000, SAFETY_MS = 60 * 60_000, AGAIN_MS = 60_000, PENDING = 'proofsched:pending:'; // PENDING: src/proof-schedule.mjs
const ANSWER = 'livecheck:', LATER = 'livelater:'; // livecheck:<run>:<round> = [{ part, seen, unread?, saw }]; livelater:<run>:<round> = times it was put off

// The live checks a done result hands over.
export const liveParts = out => (out?.status === 'done' && Array.isArray(out.leftOut) ? [...new Set(out.leftOut.filter(e => e?.state === 'live' && !e.ticket).map(e => String(e.part ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean))] : []);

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
  const rows = live.parts.map((part, i) => { const c = got.get(i + 1) ?? { unread: true }; return { part, seen: c.unread !== true && Number(c.value) === 1, ...(c.unread === true && c.hard !== true ? { unread: true } : {}), saw: String((c.unread === true ? `not checked: ${c.reason ?? 'no reason given'}` : c.saw) ?? '').slice(0, 500) }; });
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
  else liveRead(db, d.outcome, d.live, new Map(d.lines.map(n => [n, { unread: true, hard: true, reason: `the proof check ended ${tries} times before it read anything` }])));
}

// Does the run that asked still wait? A cancelled ticket or an ended run needs no check.
export const liveWanted = (db, t, live) => t?.intent !== 'cancelled' && ['running', 'waiting', 'interrupted'].includes(db.run(live.run)?.state);

const BACK = rows => `Your change is merged, and its live check on the engine machine did not pass. ${rows.map(r => `"${r.part}": ${r.saw || 'it was not so'}`).join('; ')}. Find the cause and fix it: start from the newest main (git fetch origin, then git reset --hard origin/main: your commits are on main) and commit the fix, which goes out as a second change on this ticket. Name the same live check in "leftOut" again, with the state "live". When the check itself cannot be made, say so in a question to the owner.`;

// Has the check answered the run that waits at this step (src/controller.mjs ended)?
export const liveAnswered = (db, held) => !!held?.output?.live && answerOf(db, held.output.live.run, held.output.live.round) !== null;

// The end of a run whose build named live checks: null when each was seen (or none was named), { state } while it waits or goes back to
// its build, { fail } after LIVE_ROUNDS checks that did not pass.
export function liveCheck(db, { run, runbook, ticket, outputs, scope = '' }) {
  const step = runbook.steps.findLast(s => s.kind === 'agent' && liveParts(outputs[s.id]).length);
  if (!step) return null;
  const sid = `${scope}${runbook.id}/${LIVE}`, prior = db.step(run, sid), was = prior?.output?.live ?? null;
  if (prior?.state === 'done') return null;
  // The answer ends this wait (liveAnswered); the time is a safety look, or the next ask while another check of the ticket is pending.
  const waits = (live, holdMs = 0) => db.tx(() => {
    db.setStep(run, sid, 'waiting', { live, until: time(db.now() + (holdMs || (askLive(db, ticket, live) ? SAFETY_MS : AGAIN_MS))) });
    return { state: 'waiting', step: sid };
  });
  if (prior?.state !== 'waiting' || !was) return waits({ run, round: Number(db.kv(`${ANSWER}${run}`) ?? 0) + 1, parts: liveParts(outputs[step.id]) });
  const rows = answerOf(db, run, was.round);
  if (!rows) return was.askAt > db.now() ? waits(was, was.askAt - db.now()) : waits({ ...was, askAt: undefined });
  const bad = rows.filter(r => !r.seen);
  // A check that could not be made (its reading was not possible yet, such as a process too young for a 5-minute reading) has nothing
  // for the build to fix: it is asked again later on the same round, LIVE_LATER times in all, and goes back only after that.
  const later = Number(db.kv(`${LATER}${run}:${was.round}`) ?? 0);
  if (bad.length && bad.every(r => r.unread) && later < LIVE_LATER) {
    db.tx(() => {
      db.kv(`${LATER}${run}:${was.round}`, String(later + 1));
      db.kvDelete(`${ANSWER}${run}:${was.round}`);
      db.setStep(run, sid, 'waiting', { live: { ...was, askAt: db.now() + LATER_MS }, until: time(db.now() + LATER_MS) });
    });
    return { state: 'waiting', step: sid };
  }
  db.kv(`${ANSWER}${run}`, String(was.round));
  if (!bad.length) { db.setStep(run, sid, 'done', { live: was, saw: rows }); return null; }
  db.tx(() => {
    db.addEntry({ ticket: ticket.id, kind: 'instruction', key: `live-check:${run}:${sid}:${was.round}`, body: { text: BACK(bad) } });
    db.setStep(run, sid, 'redo');
    for (const s of runbook.steps.slice(runbook.steps.indexOf(step))) db.setStep(run, `${scope}${runbook.id}/${s.id}`, 'redo');
  });
  const to = `${scope}${runbook.id}/${step.id}`;
  if (was.round % LIVE_ROUNDS === 0) return { fail: `the live check did not pass ${LIVE_ROUNDS} times: ${bad.map(r => `${r.part} (${r.saw})`).join('; ')}`, step: to };
  return { state: 'waiting', step: to, redo: step.id };
}
