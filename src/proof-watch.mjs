// What the engine does with a proof line's state (src/proof.mjs lineState): it marks it. A red proof (failed, late, unread) is
// explained by the why step of its proof check (src/proof-why.mjs), which alone files for it: nothing here files a ticket or asks the
// owner. A Proof row the engine cannot read is one alarm, and the line's mark is left as it was. An answer of the proof check the
// engine cannot read goes back to its session, then stores an unread check-in (src/proof-read.mjs).
// The mark is stored on the line (db.markLine): { state, count, needed, reason, since (when counting began), from (the reading the
// count restarted after, when one failed), waits (the After lines it waits for), lock (the count of open build tickets under the line,
// while its proof is locked: src/proof-look.mjs lockOn) }. A waiting or locked line is never due, fails or turns late; once neither,
// its count starts from that moment, and check-ins made before it never count.
import { lineState, lateAt } from './proof.mjs';
import { faultOf } from './stage.mjs';
import { clearFaults, waitsOn, lockOn, FAULT } from './proof-look.mjs';
export { clearFaults, waitsOn, lockOn };

const lineId = l => l.key ?? `#${l.line}`;
// When a line's clock for late starts: the reading its count restarted after, or when counting began if that is later (a line that
// stopped waiting for its After lines counts from then).
const clockFrom = (from, since) => (from == null ? since : since == null ? from : Math.max(from, since));
const LATE = 'prooflate:';
const faultKey = (outcome, l, kind, text) => `${FAULT}${outcome}:${lineId(l)}:${kind}:${faultOf(text)}`;

// The Proof rows of an outcome's lines that the engine cannot read, one { line, key, text } each.
export function rowFaults(lines, outcome) {
  return lines.filter(l => l.proof?.reason).map(l => { const text = `line ${l.line}'s Proof row cannot be read: ${l.proof.reason}`; return { line: l.line, key: faultKey(outcome, l, 'row', text), text }; });
}

// The state of each proof line of an outcome whose Proof row reads, by line number: lineState of its counted samples (those after the
// reading its count restarted after), the engine's decision a review's line result never moves.
export function lineStates(db, outcome, now = db.now()) {
  const out = new Map(), all = db.lines(outcome);
  for (const l of all) {
    if (!l.proof || l.proof.reason) continue;
    const waits = waitsOn(l, all), lock = lockOn(db, outcome, l);
    if (waits.length || lock.locked) { out.set(l.line, waitMark(l, waits, lock, now)); continue; }
    const from = l.mark?.from ?? null;
    out.set(l.line, lineState(l.proof, db.checkIns(outcome, l.line).filter(x => from == null || x.made > from), now, { since: clockFrom(from, l.mark?.since ?? now) }));
  }
  return out;
}

// Each proof line of an outcome, after its check-ins are kept and on the engine's tick: its mark. Lines in `skip` keep their mark.
// resumed: when the engine last came out of a pause. adapters and rules are kept for the callers' shape; nothing is filed here.
export async function proveLines(db, outcome, adapters = {}, rules = {}, { skip = new Set(), resumed = 0 } = {}) {
  const now = db.now();
  for (const l of db.lines(outcome)) {
    if (!l.proof || l.proof.reason || skip.has(l.line)) continue;
    clearFaults(db, outcome, l, 'row');
    // Marks as they stand now: a line met earlier in this pass is done.
    const waits = waitsOn(l, db.lines(outcome)), lock = lockOn(db, outcome, l);
    if (waits.length || lock.locked) { markWaiting(db, outcome, l, waits, lock, now); continue; }
    // The line's count begins when its last After line is done and its last build ticket is done: readings made before never count.
    const since = l.mark?.waits || l.mark?.lock ? now : l.mark?.since ?? now;
    const from = l.mark?.from ?? null;
    const counted = db.checkIns(outcome, l.line).filter(x => from == null || x.made > from);
    // A met line is never checked again, so it never turns late (live, 2026-12-19: a line met before its Proof row was written was
    // marked late and filed a fix ticket).
    const s = lineState(l.proof, counted, now, { since: clockFrom(from, since), resumed, paused: l.state === 'met' });
    const mark = { state: s.state, count: s.count, needed: s.needed, reason: s.reason, since, ...(from != null ? { from } : {}) };
    if (JSON.stringify(mark) !== JSON.stringify(l.mark)) db.markLine(outcome, l.line, mark);
  }
  // A late question of the earlier late path (Keep watching or Stop watching) closes with no answer needed: the why step of the proof
  // check explains a late line now.
  const q = db.openQuestion(outcome);
  if (q?.body?.missed && db.keyed(LATE + outcome + ':').some(x => x.round === q.round)) {
    db.tx(() => {
      db.addEntry({ ticket: outcome, kind: 'note', round: q.round, key: `settled:${outcome}:${q.round}`, body: { text: `Question ${q.round} is closed with no answer needed: the proof check explains a late proof now.` } });
      db.refreshStage(outcome);
    });
  }
}

// The mark of a line that waits for its After lines (waits) or is locked by open build tickets under it (lock).
function waitMark(l, waits, lock, now) {
  const why = [waits.length ? `line${waits.length > 1 ? 's' : ''} ${waits.join(', ')}` : null,
    lock.locked ? `${lock.waitsFor} build ticket${lock.waitsFor > 1 ? 's' : ''} under it` : null].filter(Boolean).join(' and ');
  return { state: 'needs proof', count: 0, needed: lineState(l.proof, [], now).needed, reason: `waits for ${why} to be done`,
    ...(waits.length ? { waits } : {}), ...(lock.locked ? { lock: lock.waitsFor } : {}) };
}

function markWaiting(db, outcome, l, waits, lock, now) {
  const made = db.checkIns(outcome, l.line).map(x => x.made).filter(Number.isFinite);
  const from = made.length ? Math.max(...made, l.mark?.from ?? -Infinity) : l.mark?.from ?? null;
  const mark = { ...waitMark(l, waits, lock, now), since: l.mark?.since ?? now, ...(from != null ? { from } : {}) };
  if (JSON.stringify(mark) !== JSON.stringify(l.mark)) db.markLine(outcome, l.line, mark);
}

const proven = (db, id, lines) => db.ticket(id)?.intent === 'open' && lines.some(l => l.proof && !l.proof.reason);

// On each tick: the proof lines of every watched outcome, so a line turns late with no look to notice it.
export async function proofLooks(db, adapters = {}, rules = {}, resumed = 0) {
  for (const [id, lines] of db.watched()) if (proven(db, id, lines)) await proveLines(db, id, adapters, rules, { resumed });
}

// The earliest time a Clock proof line of a watched outcome turns late, for the controller's timer; null when none will.
export function proofDue(db, now = db.now(), resumed = 0) {
  const due = [];
  for (const [id, lines] of db.watched()) {
    if (!proven(db, id, lines)) continue;
    for (const l of lines) {
      if (!l.proof || l.proof.reason || !l.mark || l.mark.waits || l.mark.lock || l.mark.state === 'late' || l.mark.state === 'met' || l.state === 'met') continue;
      const from = l.mark.from ?? null;
      const t = lateAt(l.proof, db.checkIns(id, l.line).filter(x => from == null || x.made > from), { since: clockFrom(from, l.mark.since), resumed });
      if (t != null && t > now) due.push(t);
    }
  }
  return due.length ? Math.min(...due) : null;
}
