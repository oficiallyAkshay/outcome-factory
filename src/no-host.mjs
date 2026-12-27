// A ticket that no known machine can host is held with its need named: its card says it (src/place.mjs needWhy) and one alarm per
// need name lists every held ticket. The decision is src/may-host.mjs noHost; the alarm is the one of src/no-ability.mjs, so a ticket that
// asks for an ability from an open pull request and one held at the start wait on the same alarm. The alarm clears when no ticket waits.
import { needsOf, hasOpenPull } from './needs.mjs';
import { noHost } from './may-host.mjs';
import { SIDE_JOBS } from './job-kinds.mjs';
import { inputsHash } from './tries.mjs';
import { WAITERS, raiseWaiting, waitersOf } from './no-ability.mjs';

const OPEN = ['new', 'ready', 'waiting'];
// Reads each open ticket once and sets the alarms. Returns { <need>: [ticket ids] } of the tickets held for it now.
export function holdNoHost(db, remote) {
  const held = {};
  if (!remote) return held;
  for (const t of db.tickets()) {
    if (!OPEN.includes(t.stage) || !t.job || SIDE_JOBS.has(t.job)) continue;
    const needs = needsOf(db, t, remote);
    if (!needs.length) continue;
    const got = noHost(db, { id: null, ticket: t.id, step: null, needs, inputs: inputsHash(db, t) }, { remote });
    if (got.held) for (const n of got.needs) (held[n] ??= []).push(t.id);
  }
  // A ticket that waits through an open pull request (src/no-ability.mjs meetUnknown) stays on the list of its need; any other
  // ticket on a list that is no longer held leaves it, and a list with no ticket clears its alarm.
  const names = new Set([...Object.keys(held), ...db.kvKeys(WAITERS).map(k => k.slice(WAITERS.length))]);
  for (const n of names) raiseWaiting(db, n, [...(held[n] ?? []), ...waitersOf(db, n).filter(id => hasOpenPull(db, id))]);
  return held;
}
