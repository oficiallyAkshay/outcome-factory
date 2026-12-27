// The log's two readers: the planted refusal the engine runs every 30 minutes through the live guard, and the one number of
// `outcome-factory alarms check retries` (docs/reference/alarms.md). Neither raises an alarm the owner sees or sends an alert.
import { guarded, drop, refusedKey, SKIPPED } from './refused-call.mjs';
import { planted, prune } from '../adapters/outbound.mjs';

export const PLANTED_EVERY_HOURS = 0.5;
const NAME = 'planted-refusal', TARGET = 'self-check';

// A made-up call answered 403, with no network, goes through the guard twice. The guard must stop the second try. The result is logged.
export async function plantedRefusal(db, { log = m => console.log(`${new Date().toISOString()} ${m}`) } = {}) {
  let calls = 0;
  const call = async () => { calls++; throw Object.assign(new Error('planted check answered 403'), { status: 403 }); };
  const ask = () => guarded(db, { name: NAME, target: TARGET, settings: null, named: true, quiet: true }, call);
  let stopped = false;
  try {
    const first = await ask(), second = await ask();
    stopped = first === SKIPPED && second === SKIPPED && calls === 1;
  } finally { drop(db, NAME, TARGET); }
  planted({ db }, stopped ? 'stopped' : 'tried again');
  log(`planted refusal: the second try was ${stopped ? 'stopped' : 'NOT stopped'} (${calls} call${calls === 1 ? '' : 's'} made)`);
  prune(db, db.now());
  return stopped;
}

// Settles each call whose last log row is a refusal with no standing alarm naming the call and the answer (run with the planted check):
//  - the call is still held refused (the guard skips it): the alarm was lost, so it is raised again, naming the call and the answer;
//  - the call is no longer made (its hold is gone: the target left the settings): a closing row is written, a 'good' row that says why.
// Returns the number settled.
export function settleRefused(db) {
  const last = new Map();
  for (const r of db.outboundLogs({ since: 0 })) {
    if (r.call === 'planted-refusal') continue;
    const k = `${r.call}\u0000${r.target}`;
    if (r.event === 'refused' && r.answer !== '401') last.set(k, r); else if (r.event === 'good') last.delete(k);
  }
  let n = 0;
  for (const r of last.values()) {
    if (standing(db.alarms?.() ?? [], r)) continue;
    if (db.kv(`refusal:${r.call}:${r.target}`) != null) db.alarm({ key: refusedKey(r.call, r.target), text: `${r.call} of ${r.target} was refused: answered ${r.answer}. Give the permission or fix the setting. The engine asks again after a settings change, its next start or Try again.` });
    else closeRefused(db, r.call, r.target, 'call stopped');
    n++;
  }
  return n;
}
// The closing row of a refused call: its alarm recovered, or the call is no longer made. The retries check counts nothing past it.
export function closeRefused(db, call, target, why) {
  try { db.outboundLog({ call, target, event: 'good', why }); } catch { /* the log is a courtesy */ }
}
const standing = (alarms, last) => alarms.some(a => (a.key === refusedKey(last.call, last.target) || String(a.text).includes(last.call)) && String(a.text).includes(String(last.answer)));

// One number, read from the log; it changes nothing.
//  - the refused answers past the first for each call, target and sign-in since the call's last allowed retry or good answer (a 401 is never counted);
//  - 1 for each call still refused (no good answer since) with no standing alarm that names the call and the answer;
//  - 1 when no planted refusal in the last hour was stopped on its second try, and always while the engine is paused.
export function retriesCount(db, { paused = false } = {}) {
  const now = db.now(), rows = db.outboundLogs({ since: 0 });
  const groups = new Map();
  for (const r of rows) {
    if (r.call === 'planted-refusal') continue;
    const k = `${r.call}\u0000${r.target}`;
    (groups.get(k) ?? groups.set(k, []).get(k)).push(r);
  }
  const alarms = db.alarms?.() ?? [];
  let past = 0, bare = 0;
  for (const [, list] of groups) {
    const seen = new Map();
    let last = null, window = 0; // window: the refused answers past the first since the last allowed retry
    for (const r of list) {
      if (r.event === 'refused') {
        if (r.answer === '401') continue;
        const n = (seen.get(r.signIn) ?? 0) + 1; seen.set(r.signIn, n);
        if (n > 1) window++;
        last = r;
      } else if (r.event === 'allowed') { seen.clear(); window = 0; }
      else if (r.event === 'good') { seen.clear(); window = 0; last = null; }
    }
    past += window;
    if (last) {
      if (!standing(alarms, last)) bare++;
    }
  }
  const hour = rows.some(r => r.event === 'planted' && r.answer === 'stopped' && r.at >= now - 3600_000);
  return past + bare + (paused || !hour ? 1 : 0);
}
