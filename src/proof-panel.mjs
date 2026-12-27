// What a step's proof panel says beside its state: a pure leaf (src/proof-typed.mjs typedView hands it what it has read). Each value is
// a fact for the reader: none sets a state, files anything or asks anything.
import { dueOf } from './due.mjs';
import { DAY } from './time.mjs';

// What a waiting proof waits on: proofState gives the first three, the close gate (src/proof-watch.mjs stateOf) the others.
export const WAITS = ['first-check', 'target', 'window', 'tickets', 'last-check', 'date'];
export const STALLED_DAYS = 14;

// Null unless the proof waits. `given`: what the caller's gate said. Else what the check-ins say (`proven`, proofState's result), and a
// count that is complete but still waits holds on its open tickets, else on one good check after the last merge.
export function waitsOn(state, { given = null, proven = null, waitsFor = 0 } = {}) {
  if (state !== 'waiting') return null;
  if (WAITS.includes(given)) return given;
  return proven?.waitsOn ?? (waitsFor > 0 ? 'tickets' : 'last-check');
}

// The oldest value of the present source, when there are two or more: { value, made, beforeWork }. `values`: [{ value, made }], oldest
// first. beforeWork: it was read before the first build ticket under the line was done (`firstDone`, ms), or none is done.
export function baseline(values, firstDone = null) {
  if (values.length < 2) return null;
  const { value, made } = values[0];
  return { value, made, beforeWork: !Number.isFinite(firstDone) || made < firstDone };
}

// { since, days } when a proof that waits on its target has read the same value for STALLED_DAYS or more, over two readings or more;
// else null. since: when the present value was first read.
export function stalled(values, waits, now) {
  if (waits !== 'target' || !values.length) return null;
  let first = values.length - 1;
  while (first > 0 && values[first - 1].value === values.at(-1).value) first -= 1;
  const since = values[first].made, days = Math.floor((now - since) / DAY);
  return values.length - first >= 2 && days >= STALLED_DAYS ? { since, days } : null;
}

// The date the step's own words hold (src/due.mjs dueOf: an ISO date, or "within N days or weeks" from when it was stored), else null.
export function goalDate(text, stored) {
  const at = dueOf(text, stored);
  return Number.isFinite(at) ? at : null;
}
