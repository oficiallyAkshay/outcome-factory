// Keeps the front process up. When it dies, the engine starts it again within 2 seconds. When it dies 3 times in a minute, the engine
// raises one alarm that says why and goes on trying with a growing wait (1 s, 2 s, 4 s, up to 1 minute). The engine never answers on
// the port itself (a first start that fails ends the engine, so a port in use is no silent loop): a window that is open keeps its page while the front process is away.
import { sleep } from './time.mjs';
import { backoff } from './until.mjs';
import { writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';

// The file in the board state that holds each difference of the last bad or healed reading.
export const DIFFERENCES_FILE = 'reader-differences.json';
export function writeDifferences(stateDir, r, at = Date.now()) {
  if (!stateDir || !Array.isArray(r?.list) || !r.list.length) return false;
  const file = join(stateDir, DIFFERENCES_FILE);
  try { writeFileSync(`${file}.tmp`, JSON.stringify({ at: new Date(at).toISOString(), healed: !!r.healed, count: r.differences ?? r.list.length, differences: r.list }, null, 1)); renameSync(`${file}.tmp`, file); return true; } catch { return false; }
}

const LIMIT = 3, WINDOW_MS = 60_000, AGAIN_MS = 500, MAX_WAIT_MS = 60_000, QUIET_MS = 5 * 60_000;

// What the engine knows of one death: the exit code or signal, and the last memory and fault the front process reported (`front.cause()`).
export function deathCause(code, signal, front) {
  const c = front?.cause?.() ?? {};
  const mb = n => `${Math.round(n / 1048576)} MB`;
  const parts = [signal ? `signal ${signal}` : `exit code ${code ?? 'none'}`];
  if (c.memory) parts.push(`last memory ${mb(c.memory.rss)} resident, ${mb(c.memory.heapUsed)} heap, reported ${Math.round(((c.now ?? Date.now()) - c.memory.at) / 1000)} s before`);
  if (c.fault) parts.push(`last fault: ${String(c.fault).slice(0, 200)}`);
  return parts.join('; ');
}

export function watchFront({ start, alarm, clear = () => {}, log = () => {}, now = Date.now, wait = sleep, stopped = () => false, firstFails = null, quietMs = QUIET_MS }) {
  const deaths = [];
  let alarmed = false, tries = 0, first = true;
  const state = { front: null };
  // An alarm the deaths raised ends once the front process has stayed up for quietMs: it is no standing fault.
  let quiet = null;
  const quietLater = () => { clearTimeout(quiet); quiet = setTimeout(() => { if (alarmed && !stopped() && now() - (deaths.at(-1) ?? 0) >= quietMs) { alarmed = false; try { clear('engine:front-dies'); } catch { /* the next quiet spell tries again */ } } }, quietMs); quiet.unref?.(); };
  // Starts the front process, again and again with a growing wait until one runs or the engine ends.
  const launch = async () => {
    for (;;) {
      if (stopped()) return null;
      const was = first; first = false;
      try { const f = await start(); if (f) { watch(f); return f; } } catch { /* the next try */ }
      if (was && firstFails) { firstFails(); return null; } // the very first start fails: the engine ends, as with a port that cannot be bound
      state.front = null;
      await wait(backoff(++tries, 1000, MAX_WAIT_MS));
    }
  };
  const watch = front => {
    state.front = front;
    front.child.once('exit', async (code, signal) => {
      if (stopped()) return;
      const cause = deathCause(code, signal, front);
      try { log(`front process died: ${cause}`); } catch { /* a log that fails changes nothing */ }
      const t = now();
      deaths.push(t);
      while (deaths.length && t - deaths[0] > WINDOW_MS) deaths.shift();
      state.front = null;
      const over = deaths.length >= LIMIT;
      if (!over) { alarmed = false; tries = 0; }
      else if (!alarmed) { alarmed = true; alarm({ key: 'engine:front-dies', text: `the front process died ${deaths.length} times in a minute (last: ${cause}), so the engine tries again with a growing wait until it stays up` }); quietLater(); }
      await wait(over ? backoff(++tries, 1000, MAX_WAIT_MS) : AGAIN_MS);
      await launch();
    });
  };
  return { watch, launch, state };
}

// One live reading from the front process. It is kept. A bad one raises one alarm and stops one route only: the front process drops its kept
// answers of the ticket list (src/front.mjs reading), so the engine answers that list until the next reads are kept again. The front process
// is not ended and the `reader` change is not switched off: the other routes (questions, config, stats, runs, lanes, next) keep their
// answers, because the held board of the sample is the ticket list and no other route.
// `judged()` says whether the stream carries each moved row (the `changes` change is on). While it does not, a window learns of a moved row
// only from a `board` signal and the held board of the sample cannot equal a full read; the kept answers of the reader never come from the
// stream, so that difference is no fault of the reader and is not judged.
// A change a fault switched off comes back by itself once the fault is gone: its passed record is valid, no owner override is off and no
// difference from a full read stands against it. Runs on a timer, so an idle board with no live reading still recovers. Each change it
// switches on ends its alarm. Gives the changes it switched on.
export function reviveOff({ guard, clear = () => {} }) {
  const back = [];
  for (const c of ['changes']) {
    try { if (guard.mayTurnOn?.(c)) { guard.turnOn(c); clear(`trial:${c}`); back.push(c); } else if (guard.active?.(c)) clear(`trial:${c}`); } catch { /* the next look tries again */ } // a change that is on has no fault to show: an alarm an older engine left ends
  }
  return back;
}

export function keepReading({ guard = {}, alarm, clear = () => {}, log = () => {}, judged = () => true, stateDir = null }, r) {
  writeDifferences(stateDir, r); // every difference by route, ticket and field, judged or not
  // The changes stream a fault switched off (a lock in an older engine, or a fault long gone) comes back at the next reading, when its passed record is valid and no
  // difference from a full read stands against it: the window's reads need its moved rows, and nothing else ever switched it on again. Its alarm ends with it.
  try { if (guard.mayTurnOn?.('changes')) { guard.turnOn('changes'); clear('trial:changes'); } } catch { /* the next reading tries again */ }
  // Each difference is a line of the engine log (at most 100 a reading, the file holds the rest), not only the count.
  if (Array.isArray(r?.list)) for (const d of r.list.slice(0, 100)) log(`reader difference: ${d.route} ${d.ticket} ${d.field} held ${d.held} full ${d.full}`);
  // While `changes` is off the held board of the sample cannot equal a full read, so the difference is no fault of the reader.
  if (!judged()) return false;
  if (r.ok) {
    try { clear('trial:reader'); } catch { /* the next good reading clears it */ } // a good reading ends the alarm of a bad one
    return false;
  }
  alarm({ key: 'trial:reader', text: `the reader's held board differs from a full read: ${r.detail}` });
  return true;
}

// A trial a database lock failed is tried again once its short rest is over, never a day later: the change comes back by itself within minutes and
// its alarm ends. Single flight; gives the change it switched on, or null. `trials` maps a change to its quick trial.
export async function retryLocked({ guard, trials, clear = () => {} }) {
  for (const [c, quick] of Object.entries(trials)) {
    const e = guard.entry(c);
    if (!guard.lockPending?.(c) || e.override === 'off' || guard.active(c) || guard.rests(c)) continue;
    try { if (await guard.revive(c, quick) === 'new') { clear(`trial:${c}`); return c; } } catch { /* the next look tries again */ }
  }
  return null;
}
