// The one place a promise sleep is written, and the shared time constants.
export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

// Resolve after `ms`. `unref` lets the process exit while the timer is pending; `.stop()` clears the timer.
export function sleep(ms, { unref = false } = {}) {
  let t;
  let end;
  const p = new Promise(done => { end = done; t = setTimeout(done, ms); if (unref) t.unref?.(); });
  p.stop = () => clearTimeout(t); // clears the timer; the promise never settles
  p.wake = () => { clearTimeout(t); end(); }; // cuts the wait short: the promise resolves now

  return p;
}
