// The one place a promise sleep is written, the shared time constants, and the one clock text a person reads.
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

// A time as a person reads it: the machine's own time zone (TZ, when set), 12-hour, "12:14 PM". The day is added when it is not the day
// of `now`, or always with `day` (a text that stands for a date): "12:14 PM on 29 Dec", with the year when it is not this year. Stored
// times, API fields and log line stamps stay as they are. `zone` is for a caller that names another zone.
const formats = new Map();
function partsOf(ms, zone) {
  const key = zone ?? process.env.TZ ?? '';
  let f = formats.get(key);
  if (!f) formats.set(key, f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hour12: true, year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }));
  return Object.fromEntries(f.formatToParts(new Date(ms)).map(p => [p.type, p.value]));
}
export function clock(ms, { day = false, now = Date.now(), zone } = {}) {
  const at = partsOf(ms, zone), today = partsOf(now, zone), time = `${at.hour}:${at.minute} ${at.dayPeriod}`;
  if (!day && at.day === today.day && at.month === today.month && at.year === today.year) return time;
  return `${time} on ${at.day} ${at.month}${at.year === today.year ? '' : ` ${at.year}`}`;
}
// What clock() writes, for code that compares two texts and must not tell them apart by their times.
export const CLOCK_TEXT = /\b\d{1,2}:\d{2} [AP]M\b(?: on \d{1,2} [A-Z][a-z]{2}\b(?: \d{4})?)?/g;
export const sameClock = text => String(text ?? '').replace(CLOCK_TEXT, '#:#');
