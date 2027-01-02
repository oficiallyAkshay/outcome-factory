// The record of what a build left open, a leaf (it imports no engine file) so the router reads it too.
// What a build did not finish, stored on its ticket for the review of its outcome: a note whose body holds
// { missing: [{ part, state, repo }], findings: [{ key, title, text, repo }] }. Each agent step of a run has its own record, and the newest
// one of a step counts. A step that leaves nothing writes an empty record only over an earlier one, so a finished part is not reported again.
const MISSING = 'missing:', NOTHING = Object.freeze({ missing: [], findings: [] });
const recordsOf = (db, id) => db.entries(id, 'note').filter(e => e.key?.startsWith(MISSING) && e.body?.run);
export function recordMissing(db, id, { run, step }, { missing = [], findings = [] }) {
  const all = recordsOf(db, id), last = all.filter(e => e.body.run === run && e.body.step === step).at(-1)?.body, had = missingOf(db, id);
  const empty = !missing.length && !findings.length;
  if (empty && !had.missing.length && !had.findings.length) return false;
  if (last && JSON.stringify([last.missing, last.findings]) === JSON.stringify([missing, findings])) return false;
  const said = [...missing.map(m => m.part), ...findings.map(f => f.title)];
  return !!db.addEntry({ ticket: id, kind: 'note', key: `${MISSING}${id}:${run}:${all.length + 1}`,
    body: { text: empty ? 'Nothing is left open now.' : `Left open, for the review of the outcome: ${said.join('; ')}`.slice(0, 1500), run, step, missing, findings } });
}
// Whether a record leaves work open. A part with the state live is a check the build handed over: the review reads it, and alone it is no open part.
export const leftOpen = m => m.missing.some(p => p.state !== 'live') || m.findings.length > 0;
// The record of the ticket's last run that wrote one: { missing, findings }, each step's newest, with the key and the time of the newest entry (`at`, `time`).
export function missingOf(db, id) {
  const all = recordsOf(db, id), last = all.at(-1);
  if (!last) return { ...NOTHING, at: null, time: null };
  const steps = new Map(all.filter(e => e.body.run === last.body.run).map(e => [e.body.step, e.body]));
  return { missing: [...steps.values()].flatMap(b => b.missing ?? []), findings: [...steps.values()].flatMap(b => b.findings ?? []), at: last.key, time: last.at };
}
