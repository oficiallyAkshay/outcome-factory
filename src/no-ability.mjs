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

// { send } the first time a ticket asks for these names: the text for the agent. { hold } when it asks again: the alarms are raised.
export function meetUnknown(db, ticket, remote, names, why = '') {
  const asked = list(db, `${ASKED}${ticket}`);
  if (names.some(n => !asked.includes(n))) {
    db.kv(`${ASKED}${ticket}`, JSON.stringify([...new Set([...asked, ...names])]));
    const have = offered(remote);
    return { send: `No machine has ${names.join(', ')}${why ? `, which you asked for because: ${String(why).slice(0, 500)}` : ''}. The abilities that exist: ${have.length ? have.join(', ') : 'none'}. Go on with the work, using only those, or end with a result that does not need an ability.` };
  }
  for (const n of names) {
    const waiting = [...new Set([...list(db, `${WAITERS}${n}`), ticket])].filter(id => { const t = db.ticket(id); return id === ticket || (t && t.stage !== 'done'); });
    db.kv(`${WAITERS}${n}`, JSON.stringify(waiting));
    db.alarm({ key: `no-ability:${n}`, text: `No machine has ${n}. These tickets wait for it, each with an open pull request that a failed check wakes: ${waiting.join(', ')}.` });
  }
  return { hold: true };
}
