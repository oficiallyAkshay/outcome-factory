// What the engine does with a proof's state (src/proof-typed.mjs proofState): it marks the line. A red proof (not met, a check-in
// that misses after the target held, or one that could not be read) is explained by the why step of its proof check
// (src/proof-why.mjs), which alone files for it: nothing here files a ticket or asks the owner.
// The mark is stored on the line (db.markLine): { state (src/proof-typed.mjs STATES), reason, since (when counting began), from (the
// check-in the count restarted after: src/proof-typed.mjs countedOf), lock (the count of open build tickets under the line, while its proof is locked:
// src/proof-look.mjs lockOn) }. A locked line is never due; once unlocked, its count starts from that moment, and check-ins made
// before it never count. A line with a proof waits for another line's proof by its proof-met trigger, never by an After row.
import { proofState, countedOf, restartOf, sourceText } from './proof-typed.mjs';
import { lockOn, ticketsUnder } from './proof-look.mjs';
import { fixesDone, meets, valueOf, checkInOf } from './proof-typed.mjs';
import { PROOF_MET } from './proof-schedule.mjs';
import { tickMet } from './outcomes.mjs';
import { heldUntil } from './due.mjs';
import { closeAnswered } from './proof-remove.mjs';
export { lockOn };

// When the last build ticket under line l was done, and how many are: { done, merged? }. `merged` is set when the count of done
// tickets grows, so a cancelled ticket is no merge, and an edit of the proof keeps it (src/db.mjs recount). A mark from before this
// had none: it takes the newest done ticket's own time.
export function mergeOf(db, outcome, l, now) {
  const done = fixesDone(ticketsUnder(db, outcome, l.line), l.line), n = done.length, m = l.mark;
  if (m?.done == null) {
    if (!n) return {};
    const at = Math.max(...done.map(t => t.updated).filter(Number.isFinite));
    return { done: n, merged: Number.isFinite(at) ? at : now };
  }
  return { done: n, ...(n > m.done ? { merged: now } : m.merged != null ? { merged: m.merged } : {}) };
}

// The state of line l's proof now, from its counted check-ins (those after the one its count restarted after) and its lock. This is the
// close gate: a proof is met only when its count meets the target, no holding build ticket is open and a good reading
// began after the last build ticket under the line was done. Until then it waits, and the reason names what is missing. The two sides
// run at the same time: an open ticket never stops, hides or restarts the count, and only a bad reading sets it to 0.
// A waiting state says what it waits on (`waitsOn`): 'tickets', 'last-check' and 'date' here, the rest from proofState. A line's date
// is no state: a proof waits for as long as it takes.
export function stateOf(db, outcome, l, lock, now) {
  if (lock.locked) return { state: 'locked', reason: `waits for ${lock.waitsFor} build ticket${lock.waitsFor > 1 ? 's' : ''} under it to be done` };
  const held = heldUntil(l.text, now);
  const checkIns = countedOf(l, db.checkIns(outcome, l.line));
  const s = l.state === 'met' && !held ? { state: 'met', reason: l.mark?.state === 'met' ? l.mark.reason : 'a review met the line' }
    : proofState(l.proof, checkIns, now);
  if (s.state === 'met' && l.state !== 'met') {
    if (lock.holding > 0) return { state: 'waiting', waitsOn: 'tickets', reason: `${s.reason}; the line closes when its ${lock.holding} build ticket${lock.holding > 1 ? 's are' : ' is'} done` };
    const { merged } = mergeOf(db, outcome, l, now);
    // A check an agent judged carries the time of the work it read (a merge), which is before its ticket was marked done: it counts from when it began.
    const readAt = (x, c) => (l.proof.source?.type === 'judged-text' ? Math.max(c.made, x.began ?? -Infinity) : c.made);
    if (merged != null && !checkIns.some(x => { const c = checkInOf(x); return c?.kind === 'value' && readAt(x, c) > merged && meets(l.proof.target, valueOf(l.proof.target, c.value)); }))
      return { state: 'waiting', waitsOn: 'last-check', reason: `${s.reason}; the line closes at the first good reading after its last build ticket was done` };
  }
  // A line that runs until a date is never met before it: a good check-in keeps it at wait, a bad one shows as it does.
  return held && s.state === 'met' ? { state: 'waiting', waitsOn: 'date', reason: `the line runs until ${new Date(held).toISOString().slice(0, 10)}; ${s.reason}` } : s;
}

// The state of each proof line of an outcome, by line number: the engine's decision a review's line result never moves.
export function lineStates(db, outcome, now = db.now()) {
  const out = new Map();
  for (const l of db.lines(outcome)) if (l.proof) out.set(l.line, stateOf(db, outcome, l, lockOn(db, outcome, l), now));
  return out;
}

// Each proof line of an outcome, after its check-ins are kept and on the engine's tick: its mark. adapters and rules are kept for the
// callers' shape; nothing is filed here.
export async function proveLines(db, outcome) {
  const now = db.now();
  for (const l of db.lines(outcome)) {
    if (!l.proof) continue;
    const lock = lockOn(db, outcome, l), s = stateOf(db, outcome, l, lock, now);
    // An open build ticket never stops, hides or restarts the count: `from` and `since` move only when the proof's
    // source or machine changes, or a met line opens again, never when a ticket opens or closes. `lock` is the count of open tickets.
    const from = restartOf(l), since = l.mark?.since ?? now, merge = mergeOf(db, outcome, l, now);
    const mark = { state: s.state, reason: s.reason, since, ...(from != null ? { from } : {}), ...(lock.waitsFor > 0 ? { lock: lock.waitsFor } : {}), ...merge };
    if (JSON.stringify(mark) !== JSON.stringify(l.mark)) db.markLine(outcome, l.line, mark);
  }
}

// Closes each line of an outcome whose proof is met: the line's state (db.judgeLines), and the "proof met" event. `lines` limits it to
// those line numbers, `saw` gives what the reader of a line saw. Returns the closed line numbers.
export function closeMet(db, id, run, { lines = null, saw = () => null } = {}) {
  const closing = db.lines(id).filter(l => l.proof && l.mark?.state === 'met' && l.state !== 'met' && (!lines || lines.includes(l.line)) && stateOf(db, id, l, lockOn(db, id, l), db.now()).state === 'met');
  if (!closing.length) return [];
  db.tx(() => {
    db.judgeLines(id, run, closing.map(l => {
      const last = countedOf(l, db.checkIns(id, l.line)).filter(x => x.value != null).at(-1), words = saw(l.line) ?? last?.saw;
      return { line: l.line, state: 'met', value: last ? String(last.value) : null, evidence: `its proof met its target (${sourceText(l.proof)})${words ? `: ${words}` : ''}`, method: l.method ?? null };
    }));
    for (const l of closing) db.addEvent({ key: `engine:${PROOF_MET}:${id}:${l.key ?? `#${l.line}`}`, source: 'engine', type: PROOF_MET, ticket: id, payload: { line: l.line, ...(l.key ? { key: l.key } : {}) } }, { handled: true });
  });
  return closing.map(l => l.line);
}

// On each tick: the proof lines of every watched outcome, so a lock that opened or an until date that passed shows with no check. A line
// whose stored check-ins already meet its proof closes here too: a met proof is never due, so no check would ever close it.
export async function proofLooks(db, adapters = {}) {
  const ids = new Set();
  for (const [id, lines] of db.watched()) if (lines.some(l => l.proof)) ids.add(id);
  // A line opened again whose mark still says met reads as met, so nothing would check it: its mark is read again too.
  for (const [id, lines] of db.proofLines()) if (lines.some(l => l.state === 'open' && l.mark?.state === 'met')) ids.add(id);
  // A line that runs until a date and was closed before it goes back to wait by itself.
  for (const [id, lines] of db.proofLines()) {
    const early = lines.filter(l => l.proof && l.state === 'met' && heldUntil(l.text, db.now()) !== null).map(l => l.line);
    if (early.length && db.ticket(id)?.intent === 'open') { db.reopenLines(id, early); ids.add(id); }
  }
  // A line whose proof the owner removed is met by his recorded answer, with no check (src/proof-remove.mjs).
  for (const id of db.removedLines().keys()) if (closeAnswered(db, id).length) { ids.add(id); }
  for (const id of ids) {
    if (db.ticket(id)?.intent !== 'open') continue;
    await proveLines(db, id);
    if (closeMet(db, id, `${id}#met-${db.now()}`).length) await tickMet(db, db.ticket(id), adapters);
  }
}
