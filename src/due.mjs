// A Done-when line's date, a leaf the database can load (the kernel imports only leaves): no engine file is imported here.
const DAY = 86_400_000;

// A line's date (ms): an ISO date in its text (the end of that day, UTC), or "within N days" or "within N weeks" from when it was
// stored, else the day it was stored plus `days`.
export function dueOf(text, stored, days) {
  const iso = /\b(\d{4}-\d{2}-\d{2})\b/.exec(text ?? '');
  const end = iso && Date.parse(`${iso[1]}T23:59:59.999Z`);
  if (Number.isFinite(end)) return end;
  const m = /\bwithin\s+(\d+)\s+(day|week)s?\b/i.exec(text ?? '');
  if (m) return stored + Number(m[1]) * (m[2].toLowerCase() === 'week' ? 7 : 1) * DAY;
  return stored + days * DAY;
}
