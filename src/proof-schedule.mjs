// The proof scheduler: plain code on the engine's tick that decides when a proof is due, and lists the outcomes with due proofs.
// Starting the session that checks them is not done here; a check that ends calls checkEnded.
//   - Only unlocked proofs of open outcomes count. A proof is locked while a build ticket under its line is open (the engine's one
//     lock rule, src/proof-look.mjs lockOn); it unlocks when the last one is done, and the unlock time is kept (a ticket filed under
//     the line later locks it again).
//   - Clock: due when its clock time comes, counted from the unlock ("every 2 hours" is due 2, 4, 6 hours after the unlock).
//   - Event: due when its typed event (src/proof-typed.mjs EVENTS) arrives after the proof's last check. The events are what the
//     engine already stores: the tracker's pull (ticket done), GitHub (pull request merged, CI finished, release published), its own
//     runs (run ended) and the two the engine writes here and in src/db.mjs (proof met, report landed). A proof with a lock waits for
//     the later of the two: an event that came while it was locked makes it due at the unlock.
//   - A proof whose why step filed a build ticket under its line (src/proof-why.mjs) is due at once when that ticket is done.
//   - One pending check for each outcome: a proof that falls due while its outcome's check is pending adds nothing.
// A typed proof's trigger is read as it is; a Proof row's trigger (src/proof.mjs) is read as the same: its Clock schedule, and an
// Event whose name is a typed event (`Event pr-merged`, `Event proof-met:<line key>`). Any other event name is not scheduled here.
import { EVENTS } from './proof-typed.mjs';
import { nextClock } from './proof.mjs';
import { lockOn, recheckDue, rechecked } from './proof-look.mjs';

export const PROOF_MET = 'proof.met', REPORT_LANDED = 'report.landed';
const PENDING = 'proofsched:pending:', UNLOCK = 'proofsched:unlock:', LAST = 'proofsched:last:';
const lid = (outcome, l) => `${outcome}:${l.key ?? `#${l.line}`}`;
const ENDED = new Set(['done', 'failed', 'cancelled', 'superseded']);

// A stored event as a typed event name, or null. A ticket read from the tracker as closed is a ticket done.
export function typedEvent(ev) {
  switch (ev.type) {
    case 'ticket.upsert': return ev.payload?.intent === 'closed' ? 'ticket-done' : null;
    case 'pr.merged': return 'pr-merged';
    case 'check.finished': return 'ci-finished';
    case 'release.published': return 'release-published';
    case PROOF_MET: return 'proof-met';
    case REPORT_LANDED: return 'report-landed';
    default: return null;
  }
}

// A line's trigger as { clock: <a src/proof.mjs schedule> } or { event, line? }, or null when it has none the scheduler reads.
export function triggerOf(l) {
  // The typed trigger first: a Proof row shape stored before it kept a chain's line has no line (`Event proof-met`).
  const t = l.proof?.reason ? null : l.typed?.trigger ?? l.proof?.trigger;
  if (!t) return null;
  if (t.type === 'clock') return { clock: 'every' in t ? { every: t.every, unit: t.unit.replace(/s$/, ''), at: null, day: null } : { every: t.day ? 7 : 1, unit: 'day', at: t.at, day: t.day ?? null } };
  if (t.type === 'event') return EVENTS.includes(t.event) ? { event: t.event, ...(t.line ? { line: t.line } : {}) } : null;
  if (t.type === 'Clock') return { clock: t.schedule };
  if (t.type === 'Event') {
    const [name, line] = String(t.event).split(':');
    if (!EVENTS.includes(name) || (name === 'proof-met') !== !!line) return null;
    return { event: name, ...(line ? { line } : {}) };
  }
  return null;
}

// The first clock time after `after` (the last check, or null), counted from the unlock.
export function clockAt(s, unlock, after = null) {
  if (s.at) return nextClock(s, Math.max(unlock, after ?? -Infinity));
  const step = nextClock(s, 0);
  return unlock + step * (after == null || after < unlock ? 1 : Math.floor((after - unlock) / step) + 1);
}

const met = l => l.state === 'met' || l.mark?.state === 'met';
const open = (db, id) => { const t = db.ticket(id); return t?.intent === 'open' && t.stage !== 'done'; };
const num = v => (v == null ? null : Number(v));

// The unlock time of each scheduled line of an open outcome (null while locked), kept in the store.
function unlockOf(db, outcome, l, now) {
  const key = UNLOCK + lid(outcome, l);
  if (lockOn(db, outcome, l).locked) { if (db.kv(key) !== null) db.kvDelete(key); return null; }
  if (db.kv(key) === null) db.kv(key, String(now));
  return num(db.kv(key));
}

// Whether an event that wakes trigger `t` arrived after `since`: in the store for the outcome or a ticket under it (a release, for any
// ticket), or a run of one of them that ended.
function heard(db, outcome, ids, t, since) {
  if (t.event === 'run-ended') return ids.some(id => db.runsOf(id).some(r => ENDED.has(r.state) && r.ended > since));
  return db.eventsOf(t.event === 'release-published' ? null : ids, since).some(ev => typedEvent(ev) === t.event
    && (t.event !== 'proof-met' || (ev.ticket === outcome && [ev.payload?.key, String(ev.payload?.line)].includes(t.line))));
}

// One pass, on each tick: a proof-met event for each met line, then each open outcome's due proofs. An outcome with due proofs and no
// pending check gets one. Returns the checks this pass added, [{ outcome, at, lines }].
export function scheduleProofs(db, now = db.now()) {
  const added = [];
  for (const [outcome, lines] of db.proofLines()) {
    if (!open(db, outcome)) continue;
    for (const l of lines) if (met(l) && l.proof && !l.proof.reason)
      db.addEvent({ key: `engine:${PROOF_MET}:${lid(outcome, l)}`, source: 'engine', type: PROOF_MET, ticket: outcome, payload: { line: l.line, ...(l.key ? { key: l.key } : {}) } }, { handled: true });
  }
  for (const [outcome, lines] of db.proofLines()) {
    if (!open(db, outcome)) continue;
    const kids = db.children(outcome), ids = [outcome, ...kids.map(c => c.id)], due = [];
    for (const l of lines) {
      const t = triggerOf(l);
      if (!t || met(l)) continue;
      const unlock = unlockOf(db, outcome, l, now);
      if (unlock == null) continue;
      const last = num(db.kv(LAST + lid(outcome, l)));
      // A proof whose why step filed a build ticket under its line is checked again as soon as that ticket is done (src/proof-why.mjs).
      if (recheckDue(db, outcome, l) || (t.clock ? clockAt(t.clock, unlock, last) <= now : heard(db, outcome, ids, t, last ?? -Infinity))) due.push(l);
    }
    if (!due.length || db.kv(PENDING + outcome) !== null) continue;
    db.tx(() => {
      for (const l of due) { db.kv(LAST + lid(outcome, l), String(now)); rechecked(db, outcome, l); }
      db.kv(PENDING + outcome, JSON.stringify({ at: now, lines: due.map(l => l.line) }));
    });
    added.push({ outcome, at: now, lines: due.map(l => l.line) });
  }
  return added;
}

// The scheduler's output: each outcome with a pending check, [{ outcome, at, lines }], oldest first.
export function dueProofs(db) {
  return db.kvKeys(PENDING).map(k => ({ outcome: k.slice(PENDING.length), ...JSON.parse(db.kv(k)) })).sort((a, b) => a.at - b.at);
}

// The check of an outcome ended: its proofs may fall due again.
export const checkEnded = (db, outcome) => db.kvDelete(PENDING + outcome);

// The earliest clock time after now of an unlocked, unmet Clock proof of an open outcome with no pending check, for the engine's
// timer; null when none.
export function proofClockDue(db, now = db.now()) {
  let at = null;
  for (const [outcome, lines] of db.proofLines()) {
    if (!open(db, outcome) || db.kv(PENDING + outcome) !== null) continue;
    for (const l of lines) {
      const t = triggerOf(l), unlock = num(db.kv(UNLOCK + lid(outcome, l)));
      if (!t?.clock || met(l) || unlock == null) continue;
      const next = clockAt(t.clock, unlock, num(db.kv(LAST + lid(outcome, l))));
      if (next > now && (at == null || next < at)) at = next;
    }
  }
  return at;
}
