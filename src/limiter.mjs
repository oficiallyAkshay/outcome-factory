// The engine's one limiter for writes to a service that limits them. A leaf: it imports no engine file, it keeps its state in
// the engine database (the `db` it is given) and it gives a turn in one transaction. The words a held step shows are the caller's.
//
// A service is one row of settings, and a new service is only a new row:
//   perMinute, perHour  the most turns the service gets in a minute and in an hour, all its kinds of writes together
//   slow                a slower pace for the kinds that need one: { kind: { gap, max } } (ms apart; after a refusal the gap
//                       grows by half, up to max, and each pass brings it back a little)
//   wait                after a refusal no write goes out until a wait ends: { first, max } (ms), doubled on each refusal;
//                       then one run tries first and the others go on when it passes
// The caps are a ceiling for the account, not the pace: the pace of a slow kind keeps the factory well under them.
export const SERVICES = {
  // GitHub names no number for new pull requests; it allows 80 content requests a minute and 500 an hour for the account, on
  // all endpoints together, and less on some. Live, 2026-12-23: it refused after 44 in an hour, though 72 had passed before.
  github: {
    perMinute: 60, perHour: 400,
    slow: { 'pr.new': { gap: 72_000, max: 4 * 60_000 } },
    wait: { first: 5 * 60_000, max: 30 * 60_000 },
    // A job that has taken `after` turns in the hour goes behind the others: each turn past that waits `step` ms more, up to `max`.
    // It is only later, never stopped, and a job's key is `job:<run>:<id>` (adapters/agent/gh-shim.mjs): the run is its crowd.
    crowd: { after: 20, step: 2_000, max: 60_000 },
  },
};

const MINUTE = 60_000, HOUR = 60 * MINUTE;
// A turn its run did not take in this time is given up (the run was stopped).
const TURN_STALE = HOUR;
// How soon a run that waits for the trying run looks again, and how long a try counts before its run is taken to be lost.
export const LOOK = 30_000, TRIAL_STALE = 5 * MINUTE;

const key = service => `limiter:${service}`;
const row = (rows, service) => { const r = rows[service]; if (!r) throw new Error(`No limiter row for the service ${service}`); return r; };
function read(db, service) {
  let s; try { s = JSON.parse(db.kv(key(service))); } catch { /* none yet */ }
  return { wait: 0, until: 0, trial: null, gaps: {}, next: {}, turns: {}, stamps: [], ...s };
}
const write = (db, service, s) => db.kv(key(service), JSON.stringify(s));
const gapOf = (r, s, kind) => s.gaps[kind] ?? r.slow?.[kind]?.gap ?? 0;
const record = (db, service, kind, event) => db.limitLog(service, kind, event);

// The first time at or after `from` that keeps the stamps within the caps of the row.
function fit(r, stamps, from) {
  let t = from; // only the caps hold it: a turn is never put behind the queue of a slow kind (a merge waits for no new pull request)
  for (let i = 0; i < 1000; i++) {
    let moved = false;
    for (const [span, cap] of [[MINUTE, r.perMinute], [HOUR, r.perHour]]) {
      if (!Number.isFinite(cap)) continue;
      const inside = stamps.filter(x => x > t - span && x <= t);
      if (inside.length >= cap) { t = inside[inside.length - cap] + span; moved = true; }
    }
    if (!moved) return t;
  }
  return t;
}

// This run's turn: null when it is now, else { kind: 'pace', at } to wait until then. A run keeps the turn it was given.
const crowdOf = run => /^job:([^:]+):/.exec(String(run))?.[1] ?? null;
const turn = (db, service, r, kind, run) => db.tx(() => {
  const s = read(db, service), now = db.now();
  for (const [id, t] of Object.entries(s.turns)) if (now - t.at > TURN_STALE) delete s.turns[id];
  s.stamps = s.stamps.filter(x => x > now - HOUR);
  for (const [c, xs] of Object.entries(s.crowds ?? {})) if (!xs.some(x => x > now - HOUR)) delete s.crowds[c];
  let at = s.turns[run]?.at;
  if (at === undefined) {
    const crowd = r.crowd && crowdOf(run), made = crowd ? (s.crowds?.[crowd]?.filter(x => x > now - HOUR).length ?? 0) : 0;
    const late = made >= (r.crowd?.after ?? Infinity) ? Math.min(r.crowd.max, (made - r.crowd.after + 1) * r.crowd.step) : 0;
    at = fit(r, s.stamps, Math.max(now, s.next[kind] ?? 0) + late);
    if (crowd) { s.crowds = { ...s.crowds }; s.crowds[crowd] = [...(s.crowds[crowd] ?? []).filter(x => x > now - HOUR), now]; }
    if (!late) s.next[kind] = at + gapOf(r, s, kind); // a crowd's late turn leaves the pace of the others alone
    s.stamps.push(at); s.stamps.sort((a, b) => a - b);
  }
  const go = at <= now;
  if (go) delete s.turns[run]; else s.turns[run] = { at, kind };
  write(db, service, s);
  if (go) record(db, service, kind, 'turn');
  return go ? null : { kind: 'pace', at };
});

// Before the write: null when this run may go, else { kind: 'wait'|'pace', at, why? } (the caller words the hold).
// paced: false is a write that takes no turn (an update of what is already there); a shared wait still holds it.
export function hold(db, service, kind, run, { paced = true, rows = SERVICES } = {}) {
  const r = row(rows, service), s = read(db, service), now = db.now();
  if (!s.wait) return paced ? turn(db, service, r, kind, run) : null; // no refusal is on record
  if (now < s.until) return { kind: 'wait', at: s.until };
  if (s.trial && s.trial.run !== run && now - s.trial.at < TRIAL_STALE) return { kind: 'wait', at: now + LOOK, why: 'another run tries first' };
  write(db, service, { ...s, trial: { run, at: now } });
  return null;
}

// After the write, with its result: 'pass', 'refused' (the service's limit) or 'other' (any other fault).
// A refusal returns { kind: 'wait', at } to hold the step; the rest return null.
export function settle(db, service, kind, run, result, { rows = SERVICES } = {}) {
  const r = row(rows, service);
  return db.tx(() => {
    const s = read(db, service), now = db.now(), slow = r.slow?.[kind];
    if (result === 'pass') {
      record(db, service, kind, 'pass');
      if (s.wait) { s.wait = 0; s.until = 0; s.trial = null; if (slow) s.next[kind] = Math.max(s.next[kind] ?? 0, now + gapOf(r, s, kind)); } // the try that passed was a turn too
      if (slow && gapOf(r, s, kind) > slow.gap) s.gaps[kind] = Math.max(slow.gap, gapOf(r, s, kind) * .95);
      write(db, service, s);
      return null;
    }
    if (result !== 'refused') { if (s.trial?.run === run) write(db, service, { ...s, trial: null }); return null; }
    record(db, service, kind, 'refusal');
    // The wait doubles only on the refusal of the run that tried after it ended; a late refusal of a run that asked before the first one came back changes nothing.
    const wait = !s.wait ? r.wait.first : s.trial?.run === run ? Math.min(r.wait.max, s.wait * 2) : s.wait;
    const until = !s.wait || s.trial?.run === run || s.until <= now ? now + wait : s.until;
    const next = { ...s, wait, until, trial: null };
    // Once for each refusal that sets a wait: the pace of every slow kind is half as slow again, and every turn is taken back, so no crowd goes out when the wait ends.
    if (!s.wait || s.trial?.run === run) {
      for (const [k, v] of Object.entries(r.slow ?? {})) next.gaps[k] = Math.min(v.max, gapOf(r, s, k) * 1.5);
      next.next = {}; next.turns = {}; next.stamps = s.stamps.filter(x => x <= now);
    }
    write(db, service, next);
    return { kind: 'wait', at: until };
  });
}
