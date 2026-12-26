// The guard of a timed call that a refusal can stop (it lives beside the alarm leaf src/engine-alarm.mjs, which adapters import and so
// stays free of engine imports). It raises the same kind of engine alarm: engine:refused:<name>:<target>.
import { createHash } from 'node:crypto';
import { isStopFault } from './error-kind.mjs';
import { allowed, within } from '../adapters/outbound.mjs';

// A refused call is made once. A call answered "permission refused" or "not found" for a thing the settings name cannot succeed on
// a retry, so a timed pass goes through `guarded` with its name, its target (the repository or the tracker item) and its inputs: a
// hash of the settings it reads, the id of this engine start and the sign-in it uses. After a stop fault (src/error-kind.mjs) the
// inputs are stored and the call is skipped for that target while they stay the same. It never reopens on a timer. It is called
// once again when the inputs differ, when `forget` is called (the engine's own write that makes or changes the thing named, and
// POST /api/alarms/:key/retry), or at the engine's next start. A success clears the alarm; a new refusal counts from 1 again.
export const SKIPPED = Symbol('refused call skipped');
export const START_ID = `${process.pid}-${Date.now().toString(36)}`;
const STORE = 'refusal:', PARTS = 'refusalparts:', REFUSED = 'refused:';
export const refusedKey = (name, target) => `engine:refused:${name}:${target}`;
const digest = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);
const releasers = new Set();
// A holder of refusals the guard cannot see (the kernel's lent sign-in memory) is told when a refusal is allowed again.
export const onRelease = fn => { releasers.add(fn); return () => releasers.delete(fn); };
const release = () => { for (const f of releasers) try { f(); } catch {} };
const inflight = new Map(); // name:target -> the call in hand: two passes at once make one call

// Forget one refusal so the next pass calls once. True when one was held.
export function forget(db, name, target, why = 'forgotten') {
  try { const held = db.kvDelete(`${STORE}${name}:${target}`); db.kvDelete(`${PARTS}${name}:${target}`); release(); if (held) allowed({ db, call: name, target }, why); return held; } catch { return false; }
}
// A planted check's hold goes with no row: it is no refusal of a real call.
export function drop(db, name, target) { try { db.kvDelete(`${STORE}${name}:${target}`); db.kvDelete(`${PARTS}${name}:${target}`); } catch {} }
// The same by the alarm's key (POST /api/alarms/:key/retry). False when the key is no refused alarm that stands.
export function retryRefused(db, key) {
  const k = String(key);
  if (!k.startsWith(`engine:${REFUSED}`) || !db.alarmed(k).count) return false;
  const id = k.slice(`engine:${REFUSED}`.length), at = id.indexOf(':');
  try { forget(db, id.slice(0, at), id.slice(at + 1), 'try again'); } catch {}
  return true;
}
// The closing row of a call that is no longer made: its last refusal in the log is closed.
function close(db, name, target) {
  try { if (db.outboundLogs({ call: name }).filter(r => r.target === target && ['refused', 'good'].includes(r.event)).at(-1)?.event === 'refused') db.outboundLog({ call: name, target, event: 'good', why: 'call stopped' }); } catch {}
}
// A target taken out of the settings has no refusal: its alarm and its stored inputs go.
export function pruneRefused(db, name, targets) {
  const keep = new Set([...targets].map(t => `${name}:${t}`)), head = `${STORE}${name}:`;
  try {
    for (const k of db.kvKeys(head)) if (!keep.has(k.slice(STORE.length))) { db.kvDelete(k); db.kvDelete(`${PARTS}${k.slice(STORE.length)}`); db.clearAlarm(`engine:${REFUSED}${k.slice(STORE.length)}`, { force: true }); close(db, name, k.slice(STORE.length + name.length + 1)); }
  } catch {}
}

// `call({ login })` is made with the pool's lent sign-in first when the engine holds one (`lender`), and its error says which it used
// (`e.signIn`: 'lent' or 'login'). A refusal with a lent sign-in is made once more with the login in the same attempt; when that
// succeeds nothing is raised. Returns the call's value, or SKIPPED when the call was refused (now or before): the caller counts
// that target as not read. Any other error is thrown as before.
export async function guarded(db, { name, target, settings = null, signIn = 'login', lender = false, named = false, start = START_ID, quiet = false, log = m => console.error(m) }, call) {
  const id = `${name}:${target}`, store = `${STORE}${id}`, parts = { settings: digest(settings ?? null), start: digest(start), signIn: digest(signIn) }, hash = digest({ settings, start, signIn });
  let retried = false; // a refusal was held and the inputs differ: this is the same call made again
  try {
    const held = db.kv(store);
    if (held === hash) return SKIPPED;
    retried = held != null;
    // A refusal is held and the inputs differ: the call is allowed again, and the log says what allowed it.
    if (held != null && !quiet) {
      release();
      const was = JSON.parse(db.kv(`${PARTS}${id}`) ?? 'null');
      allowed({ db, call: name, target }, !was ? 'inputs changed' : was.start !== parts.start ? 'engine start' : was.settings !== parts.settings ? 'settings changed' : 'sign-in changed');
    }
  } catch {}
  if (inflight.has(id)) return inflight.get(id);
  const run = (async () => {
    let held;
    try { held = await within({ name, target }, () => call({ login: false })); } catch (first) {
      let e = first;
      if (!isStopFault(e, { named })) throw e;
      if (lender && e.signIn !== 'login') {
        try { held = await within({ name, target }, () => call({ login: true })); e = null; } catch (second) { if (!isStopFault(second, { named })) throw second; e = second; }
      }
      if (e) {
        const untried = lender && e.signIn === 'login' && !e.lentTried, answer = String(e.message ?? e).slice(0, 300) + (e.status && !String(e.message ?? '').includes(String(e.status)) ? ` (answered ${e.status})` : '');
        try {
          db.kv(store, hash); db.kv(`${PARTS}${id}`, JSON.stringify(parts));
          const text = `${name} of ${target} was refused: ${answer}. ${untried ? 'The engine holds another sign-in for this kind of call that was not tried. ' : ''}Give the permission or fix the setting. The engine asks again after a settings change, its next start or Try again.`;
          // The same answer to a call made again (an engine start, a settings change) is no new refusal: the alarm that stands keeps its count.
          const same = retried && db.alarms().some(a => a.key === refusedKey(name, target) && a.text === text);
          if (!quiet && !same) db.alarm({ key: refusedKey(name, target), text });
        } catch (w) { log(`refused call ${id} not stored: ${w.message}`); throw e; }
        return SKIPPED;
      }
    }
    try { db.kvDelete(store); db.kvDelete(`${PARTS}${id}`); db.clearAlarm(refusedKey(name, target), { force: true }); } catch {} // a good answer
    return held;
  })().finally(() => inflight.delete(id));
  inflight.set(id, run);
  return run;
}
