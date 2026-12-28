// The last live check of a build: a look at the live system that only the engine machine can make (a screen of the app, a read of the
// live factory, a test on the live board). A build runs anywhere and never waits on this machine for it. It ships its code and names
// the check in `leftOut` with the state "live". The ticket closes when its work merges: the run no longer waits at a live check step.
// The line's proof reads the live system after the close (src/proof-schedule.mjs wakes it once). A run that waited here when the engine
// updated ends as done at start (src/until.mjs endOldHolds), and a check asked before then still runs and records what it saw.
import { ENGINE_MACHINE } from './proof-typed.mjs';

const PENDING = 'proofsched:pending:'; // src/proof-schedule.mjs
const ANSWER = 'livecheck:'; // livecheck:<run>:<round> = [{ part, seen, saw }]

// The live checks a done result hands over.
export const liveParts = out => (out?.status === 'done' && Array.isArray(out.leftOut) ? [...new Set(out.leftOut.filter(e => e?.state === 'live' && !e.ticket).map(e => String(e.part ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean))] : []);

// A live part is one yes or no question about what is already true, so its text is a question. A part that is not one asks someone to
// DO a step (set a flag, run a probe): the proof check only looks, so it would answer "not yet" at every look and nothing would ever do
// the step (live, 2026-12-27: two tickets waited 6 hours at a time for a step on the engine machine that nobody ran). The shape of
// the answer decides, never a word of the ticket.
export const liveDoes = out => liveParts(out).filter(p => !/\?$/.test(p));
export const DOES_BACK = parts => `Your result hands over a step to do as a live check: ${parts.map(p => `"${p.slice(0, 300)}"`).join('; ')}. A live check is one yes or no question about what is already true, and its text ends with a question mark: the check on the engine machine only looks, it never does a step, so nothing would ever do this one. Do the step in this run. When it must run on the engine machine, end blocked with "needs": ["engine"] (a name of the list of machine abilities you were given), and the engine runs this step there. Then name in "leftOut" with the state "live" only a question about the result of the step. Send the whole RESULT line again.`;

// The due proofs of a check of live parts asked before the update, in the shape of a judged proof (src/proof-read.mjs proofsDue).
export const liveDue = (ticket, live) => live.parts.map((part, i) => ({ line: i + 1, text: part, live: true, target: 'yes', readOn: ENGINE_MACHINE, method: null,
  source: { type: 'judged-text', text: `the live system, now that the change of ${ticket.id} is merged`, question: part } }));

// What a check asked before the update read, by the line number of liveDue: { value } or { unread, reason }. It is kept as a note on the
// ticket; no run waits for it any more.
export function liveRead(db, ticketId, live, got) {
  const rows = live.parts.map((part, i) => { const c = got.get(i + 1) ?? { unread: true }; return { part, unread: c.unread === true, seen: c.unread !== true && Number(c.value) === 1, saw: String((c.unread === true ? `not checked: ${c.reason ?? 'no reason given'}` : c.saw) ?? '').slice(0, 500) }; });
  db.tx(() => {
    db.kv(`${ANSWER}${live.run}:${live.round}`, JSON.stringify(rows));
    db.kvDelete(PENDING + ticketId);
    db.addEntry({ ticket: ticketId, kind: 'note', key: `live-check:${live.run}:${live.round}`, body: { text: `The live check on the engine machine: ${rows.map(r => `${r.seen ? 'seen' : 'not seen'}: ${r.part}${r.saw ? ` (${r.saw})` : ''}`).join('; ')}` } });
  });
}

// The end of a run whose build named live checks: always null, the step is done. A build's live parts no longer park its run: a hold
// of 6 hours for "not yet", a look every 30 minutes for an unread check and a send-back after a failed one kept tickets open for days
// after their work merged. The line's proof reads the live parts after the close, over and above its own clock.
export const liveCheck = async () => null;
