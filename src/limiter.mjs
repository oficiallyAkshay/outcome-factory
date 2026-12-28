// The engine's one limiter for writes to a service that limits them. A leaf: it imports no engine file, it keeps its state in
// the engine database (the `db` it is given) and it gives a turn in one transaction. The words a held step shows are the caller's.
//
// A service is one row of settings, and a new service is only a new row:
//   perMinute, perHour  the most turns the service gets in a minute and in an hour, all its kinds of writes together
//   slow                a slower pace for the kinds that need one: { kind: { gap, max, carry, min } } (ms apart; after a refusal the gap
//                       grows by half, up to max, and each pass brings it back a little, but never below one step slower than the gap
//                       that was refused (that floor falls one step for each 6 hours with no refusal); carry: how much of a quiet
//                       stretch's unused time the next turns may use, so a small crowd after quiet goes out at once, never closer than min apart)
//   rank                a run asks with a rank: 'urgent' takes the first turn still ahead, 'bulk' goes after the others that ask
//                       within BULK_LATE (it waits only for those, so it never stops); every other run goes in the order it asked
//   apart               the kinds the service does not count with the others: each goes at once and takes no room in the caps; a wait
//                       after a refusal holds them too
//   wait                after a refusal no write goes out until a wait ends: { first, max } (ms), doubled on each refusal;
//                       then one run tries first and the others go on when it passes
// The caps are a ceiling for the account, not the pace: the pace of a slow kind keeps the factory well under them.
export const SERVICES = {
  // GitHub names no number for new pull requests; it allows 80 content requests a minute and 500 an hour for the account, on
  // all endpoints together, and less on some. Live, 2026-12-23: it refused after 44 in an hour, though 72 had passed before.
  // Live, 2026-12-25: it took 82 in an hour with no refusal.
  github: {
    perMinute: 60, perHour: 450,
    // GitHub's 500 an hour are requests to its API and its website. A push goes over git, not the API: 100 of the 336 turns of one busy
    // hour (2026-12-25) were pushes, room that merges and pull requests waited for.
    apart: ['git.push'],
    // 60 s apart is 60 an hour; carrying 3 turns over a quiet stretch keeps the most in any hour at 64, under the 82 it took. A refusal
    // slows it by half again by itself, so a day on which GitHub allows less costs one short wait.
    slow: { 'pr.new': { gap: 60_000, max: 4 * 60_000, carry: 3 * 60_000, min: 10_000 } },
    wait: { first: 5 * 60_000, max: 30 * 60_000 },
    // A job that has taken `after` turns in the hour goes behind the others: each turn past that waits `step` ms more, up to `max`.
    // It is only later, never stopped, and a job's key is `job:<run>:<id>` (cell/receiver/outgoing.mjs): the run is its crowd.
    crowd: { after: 20, step: 2_000, max: 60_000 },
    // When the hour is nearly used, the turns still ahead of the kinds with no pace of their own are given out by kind: a merge asks as
    // if it asked `late` ms earlier than a new pull request, and those than the rest. The rest is only ever
    // `rest` later than the first, so it waits at most about an hour more than its own ask (a kind's late is never over an hour).
    priority: { late: { 'pr.merge': 0, 'pr.new': 30 * 60_000 }, rest: 45 * 60_000 },
  },
};

import { MINUTE, HOUR, clock } from './time.mjs';
// A turn its run did not take in this time is given up (the run was stopped).
const TURN_STALE = HOUR;
// The limiter's tables keep rows this long (its readers look back days, never more).
export const KEEP = 7 * 24 * HOUR;
// One of a kind with no pace of its own is given up sooner, and its room goes back to the caps: its asker went another way (the pull
// request merged, the checks ran again). In one busy hour 90 of the 399 turns the cap counted were of this sort (live, 2026-12-25).
const TURN_LEFT = 5 * MINUTE;
// A refused gap is forgotten one step at a time, each after this long with no refusal.
const CALM = 6 * HOUR;
// How soon a run that waits for the trying run looks again, and how long a try counts before its run is taken to be lost.
export const LOOK = 30_000, TRIAL_STALE = 5 * MINUTE;

// A bulk run's turn is ordered as if it asked this much later; an urgent run's as if it asked a day earlier (turns last an hour at most).
export const BULK_LATE = 30 * MINUTE, URGENT_EARLY = 24 * HOUR;
const orderKey = t => (t.asked ?? t.at) + (t.rank === 'urgent' ? -URGENT_EARLY : t.rank === 'bulk' ? BULK_LATE : 0);

const key = service => `limiter:${service}`;
const row = (rows, service) => { const r = rows[service]; if (!r) throw new Error(`No limiter row for the service ${service}`); return r; };
function read(db, service) {
  let s; try { s = db.kvJson(key(service)); } catch { /* none yet */ }
  return { wait: 0, until: 0, trial: null, gaps: {}, floor: {}, next: {}, last: {}, turns: {}, stamps: [], ...s };
}
const write = (db, service, s) => db.kvJson(key(service), s);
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
// A clock that went back leaves times far ahead of now: none stands for longer than the longest wait or the hour of the caps.
function mend(r, s, now) {
  const far = now + HOUR;
  for (const [id, t] of Object.entries(s.turns)) if (t.at > far) delete s.turns[id];
  for (const k of Object.keys(s.next)) if (s.next[k] > far) s.next[k] = far;
  for (const k of Object.keys(s.last)) if (s.last[k] > far) s.last[k] = now;
  s.stamps = s.stamps.filter(x => x <= far);
  if (s.until > now + r.wait.max) s.until = now + r.wait.max;
  if (s.trial && s.trial.at > now) s.trial = { ...s.trial, at: now };
}

// The turns still ahead of the kinds with no pace of their own are given out again over the same times, by kind first (a merge,
// a new pull request, the rest), then by when they asked. A kind with a pace of its own keeps its times. Returns this run's time.
function byKind(r, s, run, at, now) {
  const late = t => r.priority.late[t.kind] ?? r.priority.rest;
  const ahead = Object.entries(s.turns).filter(([, t]) => t.at > now && !r.slow?.[t.kind]);
  if (ahead.length < 2) return at;
  const times = ahead.map(([, t]) => t.at).sort((a, b) => a - b);
  ahead.sort((a, b) => (a[1].asked ?? a[1].at) + late(a[1]) - ((b[1].asked ?? b[1].at) + late(b[1])) || a[1].at - b[1].at)
    .forEach(([id, t], i) => { s.turns[id] = { ...t, at: times[i] }; });
  return s.turns[run]?.at ?? at;
}

const turn = (db, service, r, kind, run, rank = 'normal') => db.tx(() => {
  const s = read(db, service), now = db.now(), slow = r.slow?.[kind];
  mend(r, s, now);
  for (const [id, t] of Object.entries(s.turns)) {
    if (now - t.at <= (r.slow?.[t.kind] ? TURN_STALE : TURN_LEFT)) continue;
    delete s.turns[id];
    const i = s.stamps.indexOf(t.at);
    if (i >= 0) s.stamps.splice(i, 1);
  }
  s.stamps = s.stamps.filter(x => x > now - HOUR);
  if (now - (s.pruned ?? 0) > HOUR) { s.pruned = now; db.limitPrune(now - KEEP); } // the tables only grow otherwise
  for (const [c, xs] of Object.entries(s.crowds ?? {})) if (!xs.some(x => x > now - HOUR)) delete s.crowds[c];
  if (r.apart?.includes(kind)) { delete s.turns[run]; write(db, service, s); record(db, service, kind, 'turn'); return null; }
  let at = s.turns[run]?.at;
  if (at === undefined) {
    const crowd = r.crowd && crowdOf(run), made = crowd ? (s.crowds?.[crowd]?.filter(x => x > now - HOUR).length ?? 0) : 0;
    const late = made >= (r.crowd?.after ?? Infinity) ? Math.min(r.crowd.max, (made - r.crowd.after + 1) * r.crowd.step) : 0;
    // The unused time of a quiet stretch carries over, a little: the turn may come `carry` before the pace says, never before now
    // and never less than `min` after the last one. A crowd's late turn goes after all of that.
    const tat = s.next[kind] ?? 0;
    at = fit(r, s.stamps, Math.max(now, tat - (slow?.carry ?? 0), (s.last[kind] ?? 0) + (slow?.min ?? 0)) + late);
    if (crowd) { s.crowds = { ...s.crowds }; s.crowds[crowd] = [...(s.crowds[crowd] ?? []).filter(x => x > now - HOUR), now]; }
    if (!late) { // a crowd's late turn leaves the pace of the others alone
      s.next[kind] = Math.max(tat, at) + gapOf(r, s, kind);
      s.last[kind] = Math.max(s.last[kind] ?? 0, at);
    }
    s.stamps.push(at); s.stamps.sort((a, b) => a - b);
    s.turns[run] = { at, kind, asked: now, rank };
    if (slow) db.limitAsk(service, kind, run, now);
    // The turns still ahead of this kind are given out again by rank, then by when they asked, over the same times:
    // an urgent run takes the first, a bulk run the last.
    const ahead = Object.entries(s.turns).filter(([, t]) => t.kind === kind && t.at > now);
    if (ahead.length > 1 && ahead.some(([, t]) => t.rank && t.rank !== 'normal')) {
      const times = ahead.map(([, t]) => t.at).sort((a, b) => a - b);
      ahead.sort((a, b) => orderKey(a[1]) - orderKey(b[1]) || a[1].at - b[1].at).forEach(([id, t], i) => { s.turns[id] = { ...t, at: times[i] }; });
      at = s.turns[run].at;
    }
  }
  if (at > now && r.priority) at = byKind(r, s, run, at, now);
  const go = at <= now;
  if (go) delete s.turns[run];
  write(db, service, s);
  if (go) record(db, service, kind, 'turn');
  return go ? null : { kind: 'pace', at };
});

// The switch of the config, `limiter.enabled`, kept in the database so every process of the engine reads the same one: off takes no
// paced turn. A wait the service itself asked for by refusing a write holds in both states.
const SWITCH = 'limiter:enabled';
// A switch that is off names who, why and until when (`limiter.off` in the config), kept beside it. With no end named it ends after
// OFF_DEFAULT, and never later than OFF_MAX after it was switched off. At the end the limiter is on again by itself, and the same
// config line does not switch it off a second time: that takes a new line (a different by, why or until) or a switch on first.
export const OFF = 'limiter:off', OFF_ALARM = 'limiter:off';
export const OFF_DEFAULT = 3 * HOUR, OFF_MAX = 12 * HOUR;
const offOf = db => { try { return db.kvJson(OFF) ?? null; } catch { return null; } };
export function isEnabled(db) {
  try {
    if (db.kvJson(SWITCH) !== false) return true;
    const o = offOf(db);
    return !!o && o.until <= db.now();
  } catch { return true; }
}
export function setEnabled(db, on, off = {}) {
  if (on !== false) { if (db.kvJson(SWITCH) === false || offOf(db)) { db.kvJson(SWITCH, true); db.kvJson(OFF, null); } watchSwitch(db); return; }
  const now = db.now(), by = String(off.by ?? '').trim() || 'not named', why = String(off.why ?? '').trim() || 'not given';
  const asked = Date.parse(off.until ?? '');
  const sig = [by, why, off.until ?? ''].join('|'), o = offOf(db);
  if (!(o && o.sig === sig)) { // a new line of the config: a new off record
    db.kvJson(OFF, { by, why, sig, since: now, until: Math.min(now + OFF_MAX, Number.isFinite(asked) ? asked : now + OFF_DEFAULT) });
  }
  if (db.kvJson(SWITCH) !== false) db.kvJson(SWITCH, false);
  watchSwitch(db);
}
// One alarm while the limiter is off: who, why, since when and until when, and (from the hourly write audit) each write that took no
// turn. Cleared when the limiter is on. Called when the switch moves and by each pass of the audit.
export function watchSwitch(db, writes = []) {
  if (isEnabled(db)) { db.clearAlarm?.(OFF_ALARM); return; }
  const o = offOf(db); if (!o) return;
  const at = t => clock(t, { now: db.now() });
  const named = writes.length ? ` Writes with no turn: ${writes.slice(0, 8).map(w => `${w.repo} ${w.type} ${w.id}`).join('; ')}${writes.length > 8 ? `; and ${writes.length - 8} more` : ''}.` : '';
  const text = `The write limiter is off: switched off by ${o.by} since ${at(o.since)}, because ${o.why}. It comes on again at ${at(o.until)}.${named}`;
  // The same words already stand: the switch has not changed, so this is no new raise (each start, config read and audit pass calls here).
  if (db.alarmRows?.().some(r => r.key === OFF_ALARM && r.count > 0 && r.text === text)) return;
  db.alarm?.({ key: OFF_ALARM, text });
}

// Before the write: null when this run may go, else { kind: 'wait'|'pace', at, why? } (the caller words the hold).
// paced: false is a write that takes no turn (an update of what is already there); a shared wait still holds it.
export function hold(db, service, kind, run, { paced = true, rows = SERVICES, rank = 'normal' } = {}) {
  const r = row(rows, service);
  return db.tx(() => {
    const s = read(db, service), now = db.now();
    mend(r, s, now);
    if (!s.wait) { // no refusal is on record
      if (!paced) return null;
      if (isEnabled(db)) return turn(db, service, r, kind, run, rank);
      record(db, service, kind, 'turn'); // off: it goes at once, and is still counted
      return null;
    }
    if (now < s.until) return { kind: 'wait', at: s.until };
    if (s.trial && s.trial.run !== run && now - s.trial.at < TRIAL_STALE) return { kind: 'wait', at: now + LOOK, why: 'another run tries first' };
    write(db, service, { ...s, trial: { run, at: now } });
    return null;
  });
}

// After the write, with its result: 'pass', 'refused' (the service's limit) or 'other' (any other fault: recorded with its kind and `cause`).
// A refusal returns { kind: 'wait', at } to hold the step; the rest return null.
// sent: false is a write that never left this machine (our own push check refused it): its turn goes back to the caps.
// after: the wait in ms the service itself named (Retry-After); the wait is never shorter than that, and never longer than the row's longest.
export function settle(db, service, kind, run, result, { rows = SERVICES, after = 0, cause = '', sent = true } = {}) {
  const r = row(rows, service);
  return db.tx(() => {
    const s = read(db, service), now = db.now(), slow = r.slow?.[kind];
    mend(r, s, now);
    if (result === 'pass') {
      record(db, service, kind, 'pass');
      if (slow) db.limitOpened(service, kind, run);
      if (s.wait) { s.wait = 0; s.until = 0; s.trial = null; if (slow) s.next[kind] = Math.max(s.next[kind] ?? 0, now + gapOf(r, s, kind) + (slow.carry ?? 0)); } // the try that passed was a turn too
      if (slow) {
        // The gap never goes below one step (1.5x) slower than the gap that was refused. The floor steps down one step for each long run without a refusal.
        const f = s.floor[kind];
        if (f && now - f.at >= CALM) { f.gap /= 1.5; f.at = now; if (f.gap < slow.gap) delete s.floor[kind]; }
        const low = Math.max(slow.gap, s.floor[kind] ? Math.min(slow.max, s.floor[kind].gap * 1.5) : 0);
        if (gapOf(r, s, kind) > low) s.gaps[kind] = Math.max(low, gapOf(r, s, kind) * .95);
      }
      write(db, service, s);
      return null;
    }
    if (result === 'other') db.limitFault(service, kind, run, cause || 'unknown');
    if (result !== 'refused') {
      // The caps count turns, not runs, so the newest one spent stands for this one.
      const spent = sent || r.apart?.includes(kind) ? -1 : s.stamps.findLastIndex(x => x <= now);
      if (spent >= 0) s.stamps.splice(spent, 1);
      if (s.trial?.run === run) s.trial = null; else if (spent < 0) return null;
      write(db, service, s);
      return null;
    }
    record(db, service, kind, 'refusal');
    // The wait doubles only on the refusal of the run that tried after it ended; a late refusal of a run that asked before the first one came back changes nothing.
    const named = Number.isFinite(after) && after > 0 ? Math.min(r.wait.max, after) : 0;
    const wait = !s.wait ? (named || r.wait.first) : s.trial?.run === run ? Math.max(named, Math.min(r.wait.max, s.wait * 2)) : s.wait;
    const fresh = !s.wait || s.trial?.run === run || s.until <= now;
    // The service's own time is kept to when it is longer than ours; a late refusal of a run that asked early only lengthens it, never shortens it.
    const until = fresh ? now + wait : Math.max(s.until, now + named);
    const next = { ...s, wait, until, trial: null };
    // Once for each refusal that sets a wait: the pace of every slow kind is half as slow again, and every turn is taken back, so no crowd goes out when the wait ends.
    if (!s.wait || s.trial?.run === run) {
      next.floor = { ...s.floor };
      for (const [k, v] of Object.entries(r.slow ?? {})) { next.floor[k] = { gap: gapOf(r, s, k), at: now }; next.gaps[k] = Math.min(v.max, gapOf(r, s, k) * 1.5); }
      next.next = Object.fromEntries(Object.entries(r.slow ?? {}).map(([k, v]) => [k, until + (v.carry ?? 0)])); next.last = {}; next.turns = {}; // no turn is carried over a refusal
    }
    write(db, service, next);
    return { kind: 'wait', at: until };
  });
}

// A run that ends or is lost gives its turn back: its time goes from the caps and from the pace of its kind, so the runs behind it move up.
// A turn the run already used (it went out) is spent and stays. Returns whether a turn was given back.
// A turn is keyed by the run itself or, for a job's write, by `job:<run>:<id>`: both go back.
export function release(db, service, run, { rows = SERVICES } = {}) {
  const r = row(rows, service);
  const ofRun = k => k === run || k.startsWith(`job:${run}:`);
  return db.tx(() => {
    const s = read(db, service);
    let gave = false;
    for (const id of Object.keys(s.turns).filter(ofRun)) {
      const t = s.turns[id];
      db.limitUnask(service, id); // an ask that never opened is no wait to count
      delete s.turns[id];
      const i = s.stamps.indexOf(t.at); if (i >= 0) s.stamps.splice(i, 1);
      const same = Object.values(s.turns).filter(x => x.kind === t.kind);
      if (same.length) s.next[t.kind] = Math.max(...same.map(x => x.at + gapOf(r, s, t.kind)));
      else delete s.next[t.kind];
      gave = true;
    }
    db.limitUnask(service, run);
    if (s.trial && ofRun(s.trial.run)) s.trial = null;
    write(db, service, s);
    return gave;
  });
}
