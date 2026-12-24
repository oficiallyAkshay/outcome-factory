// An unread proof backs off and files one fix. A proof code cannot read is tried again, but never every few minutes for the same
// cause: each next read waits twice as long as the one before, up to a day (an unread read of a line is kept with a reason `code`,
// and the cause is that code, never the words: src/stage.mjs faultOf only turns the numbers of an old reason with no code into one
// mark). After the second unread read for one cause, exactly one open fix ticket names the cause and the machine, also when the cause
// is the machine and not the repository. A cause that clears (clearUnread) makes each line it held due at once.
import { faultOf } from './stage.mjs';
import { writeFix } from './fixes.mjs';
import { recheckOn } from './proof-look.mjs';

const DAY = 86_400_000;
export const UNREAD_FIX_AFTER = 2;
// The reason codes of the causes in the machine and its checkouts, not in a repository.
export const MACHINE_CODES = new Set(['other-machine', 'checkout-dirty', 'checkout-behind', 'script-missing', 'option-unreleased']);
const unreadOf = c => c.unread === true || typeof c.unread === 'string';
const OPTION_REFUSED = /ERR_PARSE_ARGS_UNKNOWN_OPTION|Unknown option '--|place it at the end of the command after '--'|at parseArgs \(node:/;
export const causeOf = c => c.code ?? (OPTION_REFUSED.test(String(c.reason ?? c.unread)) ? 'option-unreleased' : faultOf(c.reason ?? c.unread));
const readOf = ins => ins.filter(c => typeof c.skipped !== 'string' && !c.manual);

// The newest run of unread check-ins that share one cause: { cause, n, last } (last: when the newest was read), or null.
export function unreadRun(ins) {
  const list = readOf(ins);
  let n = 0, cause = null, last = null;
  for (let i = list.length - 1; i >= 0 && unreadOf(list[i]); i--) {
    const c = causeOf(list[i]);
    if (cause != null && c !== cause) break;
    cause = c; n += 1;
    last ??= Number.isFinite(list[i].began) ? list[i].began : list[i].made;
  }
  return n ? { cause, n, last } : null;
}

// The earliest time a Clock line with an unread run is read again: twice the wait of the read before it, never past a day (a clock
// longer than a day is kept). Null when the line has no unread run or no clock.
export function backoffAt(ins, period) {
  const run = unreadRun(ins);
  if (!run || !period) return null;
  return run.last + Math.max(period, Math.min(period * 2 ** run.n, DAY));
}

// The cause is gone (a checkout moved, a script landed): each line whose newest unread cause it is is read again at once.
export function clearUnread(db, cause) {
  for (const [outcome, lines] of db.proofLines()) for (const l of lines) {
    if (l.proof && unreadRun(db.checkIns(outcome, l.line))?.cause === cause) recheckOn(db, outcome, l);
  }
}

// After the second unread read of one cause: one open fix ticket for the cause and the machine, filed under the outcome. Returns its id
// or null (the run is shorter, or the line is not under an open check).
export async function fileUnreadFix(db, adapters, outcome, l, run, machine) {
  const u = unreadRun(db.checkIns(outcome, l.line));
  if (!u || u.n < UNREAD_FIX_AFTER) return null;
  const last = readOf(db.checkIns(outcome, l.line)).at(-1), machineCause = MACHINE_CODES.has(u.cause);
  const { id } = await writeFix(db, adapters, 'unread', { outcome, l, run, cause: u.cause, machine, machineCause, reason: last.reason ?? String(last.unread) });
  return id;
}
