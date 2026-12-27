// A step that asks for an ability no machine has, on a ticket whose pull request is open. Waiting in silence there left a failed check
// unanswered for hours, so the ticket never waits for it: the agent gets one more start with the names that exist, and if it asks again
// the ticket holds as any landing holds (the checks wake it), and one alarm per ability names every ticket that waits for it.
import { PLACES, lacking, hasOpenPull } from './needs.mjs';

// The condition a held ticket waits on: src/landing.mjs MERGE_WAIT (a test pins them equal; an adapter may import only leaves).
export const HOLD_ON = 'merge';
export const ASKED = 'noability-asked:', WAITERS = 'no-ability:';
// The names of `names` that no place has.
export const unknownOf = (remote, names) => names.filter(n => Object.keys(PLACES).every(p => lacking(remote, p, [n]).length));
const offered = remote => [...new Set(Object.values(remote?.has ?? {}).flat())].filter(n => !n.startsWith('repo:'));
const list = (db, key) => { try { return JSON.parse(db.kv(key) ?? '[]'); } catch { return []; } };

// The one alarm of a need that no machine has: it names every ticket that waits for it, and the list is kept in WAITERS. `keep` is a ticket
// that stays on the list though it is not over. An empty list clears the alarm (src/no-host.mjs).
export function raiseWaiting(db, n, ids, keep = null) {
  const waiting = [...new Set(ids)].filter(id => { const t = db.ticket(id); return id === keep || (t && t.stage !== 'done'); });
  if (!waiting.length) { db.kvDelete(`${WAITERS}${n}`); db.clearAlarm?.(`no-ability:${n}`); return waiting; }
  db.kv(`${WAITERS}${n}`, JSON.stringify(waiting));
  db.alarm({ key: `no-ability:${n}`, text: `No machine has ${n}. These tickets wait for it: ${waiting.join(', ')}.` });
  return waiting;
}
export const waitersOf = (db, n) => list(db, `${WAITERS}${n}`);

// { send } the first time a ticket asks for these names: the text for the agent. { hold } when it asks again: the alarms are raised.
export function meetUnknown(db, ticket, remote, names, why = '') {
  const asked = list(db, `${ASKED}${ticket}`);
  if (names.some(n => !asked.includes(n))) {
    db.kv(`${ASKED}${ticket}`, JSON.stringify([...new Set([...asked, ...names])]));
    const have = offered(remote);
    return { send: `No machine has ${names.join(', ')}${why ? `, which you asked for because: ${String(why).slice(0, 500)}` : ''}. The abilities that exist: ${have.length ? have.join(', ') : 'none'}. Go on with the work, using only those, or end with a result that does not need an ability.` };
  }
  for (const n of names) raiseWaiting(db, n, [...list(db, `${WAITERS}${n}`), ticket], ticket);
  return { hold: true };
}
