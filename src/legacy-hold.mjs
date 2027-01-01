// The legacy hold: a Done-when line with no proof, from before every line got one. Delete this file once old outcomes are refiled.
// A held line is open (not met), not removed (the owner took no proof off it), not settled, has no proof, and sits on an open outcome.
// While a line is held nothing runs for it: no ticket that serves it starts, no review of its outcome starts, and nothing judges it.
// Nothing errors, closes or is lost: the hold lifts by itself once the line gets a proof.
import { CLOSED_STAGE } from './stage.mjs';

export const HELD_CODE = 'refile';

const open = o => !!o && !CLOSED_STAGE.includes(o.stage);
const heldLine = l => !l.proof && !l.removed && !l.settled && l.state !== 'met';

// The numbers of an outcome's held lines (empty for a closed outcome).
export const heldLines = (db, outcome) => (open(outcome) ? db.lines(outcome.id).filter(heldLine).map(l => l.line) : []);

// The words a person reads for held lines.
export const heldText = lines => `needs refiling: line${lines.length > 1 ? 's' : ''} ${lines.join(', ')} ${lines.length > 1 ? 'have' : 'has'} no proof`;

// The hold of ticket t, as a hold reason of src/router.mjs holdReason, or null. An outcome's review waits while any of its lines is
// held; a ticket under an outcome waits while a line it serves is held. A ticket with its own run open is never held here: the hold
// stops new starts, never a run that goes on. get reads a ticket by id. memo keeps the held lines of each outcome for one pass over the
// board, so a board of thousands of tickets reads each outcome's lines once, not once for every ticket under it.
export function legacyHold(db, t, get = id => db.ticket(id), memo = null) {
  const held = o => { if (!memo) return heldLines(db, o); if (!memo.has(o.id)) memo.set(o.id, heldLines(db, o)); return memo.get(o.id); };
  const serves = [t.line].flat().filter(Number.isInteger);
  const lines = t.job === 'review' ? [...held(t)] : [];
  if (!lines.length && t.parent && serves.length) { const parent = get(t.parent); if (parent) lines.push(...held(parent).filter(n => serves.includes(n))); }
  if (!lines.length || db.openRuns().some(r => r.ticket === t.id)) return null;
  return { code: HELD_CODE, text: heldText(lines), lines };
}

// The words for one line of an outcome, or null: the line view of the API shows them.
// A build ticket's own Done-when list is its filer's and holds nothing, so only an outcome's line says it (as src/line-proof.mjs newLines).
export const lineHeldText = (outcome, l) => (open(outcome) && (!outcome.parent || outcome.job === 'review') && heldLine(l) ? heldText([l.line]) : null);
