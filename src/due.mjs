// A Done-when line's date, a leaf the database can load (the kernel imports only leaves): no engine file is imported here.
import { DAY } from './time.mjs';

// A line's date (ms): the date in its own words, else null (a line has no date of its own accord). The words are an ISO date (the end
// of that day, UTC), or "within N days" or "within N weeks" from when the line was stored.
export function dueOf(text, stored) {
  const iso = /\b(\d{4}-\d{2}-\d{2})\b/.exec(text ?? '');
  const end = iso && Date.parse(`${iso[1]}T23:59:59.999Z`);
  if (Number.isFinite(end)) return end;
  const m = /\bwithin\s+(\d+)\s+(day|week)s?\b/i.exec(text ?? '');
  if (m) return stored + Number(m[1]) * (m[2].toLowerCase() === 'week' ? 7 : 1) * DAY;
  return null;
}

// The date a line runs until ("Rounds keep running until 2027-12-19"), as the end of that day in ms, while `now` is before it; else null.
// A line like this is a schedule, never met before its date: the proof mark and a review both read it here (src/proof-watch.mjs
// stateOf, src/watch.mjs judgedRows).
export function heldUntil(text, now) {
  const end = untilOf(text);
  return end != null && now < end ? end : null;
}

// The date a line runs until, as the end of that day in ms, whether or not it has passed; else null. The scheduler reads the proof once
// when it passes (src/proof-schedule.mjs namedDue).
export function untilOf(text) {
  const m = /\buntil\s+(\d{4}-\d{2}-\d{2})\b/i.exec(text ?? '');
  const end = m && Date.parse(`${m[1]}T23:59:59.999Z`);
  return Number.isFinite(end) ? end : null;
}
