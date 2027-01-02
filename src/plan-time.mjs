// The time rules of the throughput plan (src/throughput.mjs): the soonest a Done-when line's proof can be met, and the time that follows
// a word in the engine's own sentences. Pure: data in, data out. Optimistic: the next check-in passes, an awaited event comes at once,
// and a proof that must hold for days starts to hold at its first check-in. So every time is "from", never a promise.
import { HOUR } from './time.mjs';

const UNIT_MS = { minutes: 6e4, hours: HOUR, days: 864e5 };
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const OWN = String.raw`(\d{1,2}):(\d\d) ([AP])M(?: on (\d{1,2}) (${MONTHS.join('|')})(?: (\d{4}))?)?`;
const OLD = String.raw`(\d{4}-\d\d-\d\d) (\d\d:\d\d)|(\d\d:\d\d) UTC`;

// The time that follows `lead` (a regex source) in the engine's own words, in ms; null when there is none. Two forms: UTC
// ("2026-12-28 17:56", "17:56 UTC") and the engine's own zone ("12:14 PM", "12:14 PM on 29 Dec", "... on 2 Jan 2027").
export function engineTime(text, lead, now = Date.now()) {
  const m = new RegExp(`${lead}(?:${OWN}|${OLD})`).exec(String(text ?? ''));
  if (!m) return null;
  const [, hour, min, half, day, month, year, date, time, bare] = m;
  if (date) return Date.parse(`${date}T${time}Z`) || null;
  const at = new Date(now);
  if (bare) {
    at.setUTCHours(+bare.slice(0, 2), +bare.slice(3), 0, 0);
    return at - now < -12 * HOUR ? +at + 864e5 : +at;
  }
  if (day) at.setFullYear(year ? +year : at.getFullYear(), MONTHS.indexOf(month), +day);
  at.setHours((+hour % 12) + (half === 'P' ? 12 : 0), +min, 0, 0);
  if (!day && at - now > 23 * HOUR) at.setDate(at.getDate() - 1);
  return +at;
}

// Hours to the next check-in: a clock counts from the last one; an event can come now.
function nextCheck(t, last, now) {
  if (t?.type !== 'clock') return 0;
  if ('every' in t) { const step = t.every * (UNIT_MS[t.unit] ?? UNIT_MS[`${t.unit}s`] ?? UNIT_MS.days); return last ? Math.min(step, Math.max(0, last + step - now)) / HOUR : 0; }
  const [h, m] = String(t.at ?? '0:0').split(':').map(Number), d = new Date(now), day = DAYS.indexOf(String(t.day ?? '').toLowerCase());
  d.setHours(h, m, 0, 0); while (d <= now || (day >= 0 && d.getDay() !== day)) d.setDate(d.getDate() + 1);
  return (d - now) / HOUR;
}

// { at }: hours from now, for a proof that is already read. { after }: hours from the end of the line's tickets, for one that starts then.
// building: the outcome still has open tickets.
export function lineProof(l, now, building) {
  if (l.state === 'met' || l.mark?.state === 'met' || !l.proof) return { after: 0 }; // with no proof the review closes the line
  const hold = l.proof.window ? l.proof.window.count * UNIT_MS[l.proof.window.unit] / HOUR : 0;
  if (hold >= 24 * 365) return { after: 0 }; // it must hold a year or more: it never ends, so no plan waits for it, also once its hold runs
  const until = engineTime(l.mark?.reason, 'until ', now);
  if (until != null) return { at: Math.max(0, (until - now) / HOUR) };
  return building && l.mark?.state !== 'waiting' ? { after: hold } : { at: nextCheck(l.proof.trigger, l.at, now) + hold };
}
