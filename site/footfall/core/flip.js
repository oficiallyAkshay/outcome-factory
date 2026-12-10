// The flip rules (plan section 6). Pure functions: a count under its threshold yields the floor and never its value.

// flippedAt: the saved flip date for the metric, or undefined. Returns what may be shown.
// twoRun: omitted, a count at or over showAt flips at once (a first run, or a ledger-fed count). Given as { pending }, the
// two-run rule applies: the first run at or over showAt records `pending` (today) and shows the floor; a run on a later date flips.
export function evaluateFlip({ kind, value }, showAt, flippedAt, today, twoRun) {
  if (kind === 'label') return { shown: true, display: value, value };
  if (flippedAt) return { shown: true, display: String(value), value, flipped_at: flippedAt };
  if (!(value > 0 && value >= showAt)) return { shown: false, display: `< ${showAt}` };
  if (!twoRun || (twoRun.pending && twoRun.pending < today)) return { shown: true, display: String(value), value, flipped_at: today };
  return { shown: false, display: `< ${showAt}`, pending: twoRun.pending || today };
}

// An entry is fresh while its date is at most `staleAfterDays` days before today.
export function isFresh(asOf, staleAfterDays, today) {
  const days = (Date.parse(today) - Date.parse(asOf)) / 86400000;
  return days <= staleAfterDays;
}
