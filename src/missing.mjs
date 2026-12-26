// The read of what a build left open (src/build-findings.mjs recordMissing writes it). It stands alone, so the router can read it: the
// module that writes it imports the filing code, which imports the router.
export const MISSING = 'missing:';
const NOTHING = Object.freeze({ missing: [], findings: [] });
export const recordsOf = (db, id) => db.entries(id, 'note').filter(e => e.key?.startsWith(MISSING) && e.body?.run);
// The record of the ticket's last run that wrote one: { missing, findings }, each step's newest, with the key of the newest entry (`at`).
export function missingOf(db, id) {
  const all = recordsOf(db, id), last = all.at(-1);
  if (!last) return { ...NOTHING, at: null };
  const steps = new Map(all.filter(e => e.body.run === last.body.run).map(e => [e.body.step, e.body]));
  return { missing: [...steps.values()].flatMap(b => b.missing ?? []), findings: [...steps.values()].flatMap(b => b.findings ?? []), at: last.key };
}
