// `outcome-factory stops --hours <n> --cold`: one number, read only (docs/reference/stops.md). A saved entry of a ticket is cold when the
// ticket started again after it and no `resumed` entry of that start names it with `holds: true` and a handover with all five parts, or when a session of the stopped run was cut off on its machine and the start neither continued it (`how: session`) nor gave a reason (`why`), plus
// 1 when the test stop did not start again from its saved work whole in the last 24 hours. With no flag, `stops --hours <n>` prints the table.
import { handoverWhole, cutSessionOf } from '../adapters/agent/resume.mjs';
import { selfTestResumed } from './stops-unsaved.mjs';
import { HOUR, clock } from './time.mjs';


// Whether the stopped run of a saved entry left a session on the machine of its stop that no answer ended (adapters/agent/resume.mjs cutSession).
const cutOnMachine = (sessions, proofs, s) => cutSessionOf(sessions.filter(x => x.ticket === s.ticket), proofs.filter(p => p.ticket === s.ticket), { machine: s.body.machine, runs: [s.body.run], before: s.at }).length > 0;

// The saved entries of the last `hours`, each with how its next start went: 'session', 'handover', 'cold' (started, not resumed whole) or
// 'pending' (the ticket has not started again).
export function savedStarts(db, hours = 24) {
  const from = db.now() - hours * HOUR;
  const rows = kind => db.raw.prepare('SELECT key, ticket, body, at FROM entries WHERE kind=? ORDER BY rowid').all(kind).map(r => ({ ...r, body: JSON.parse(r.body) }));
  const resumed = rows('resumed'), sessions = rows('session'), proofs = rows('proof');
  return rows('saved').filter(s => s.at >= from).map(s => {
    const mine = resumed.filter(r => r.body.saved === s.key);
    const good = mine.find(r => (r.body.holds === true || r.body.heldNot) && handoverWhole(r.body.handover));
    const started = mine.length > 0 || db.raw.prepare('SELECT 1 FROM runs r WHERE r.ticket=? AND r.started>? AND EXISTS (SELECT 1 FROM steps x WHERE x.run=r.id) AND r.id NOT LIKE \'%#proof-%\' LIMIT 1').get(s.ticket, s.at);
    // A session of the stopped run was cut off on its machine, and the start did not continue it and gave no reason: cold as well.
    const lost = good && good.body.how !== 'session' && !good.body.why && cutOnMachine(sessions, proofs, s);
    return { ...s, how: lost ? 'cold' : good ? good.body.how : started ? 'cold' : 'pending' };
  });
}

// When the whole-handover fix (pull request 1065) was merged: a saved entry written before it may start cold for that reason alone.
export const FIX_MERGED_AT = Date.parse('2026-12-24T18:16:53Z');

// Each fix's merge time and the missing parts it covers: a cold row is 'after the fix' only when the fix that covers its missing part merged first.
export const COLD_FIXES = [
  { pr: 1065, at: FIX_MERGED_AT, covers: ['no resumed record', 'handover part missing', 'session dropped with no reason'] },
  { pr: 1710, at: Date.parse('2026-12-27T12:14:57Z'), covers: ['saved work not held, no reason'] },
];
const fixOf = part => COLD_FIXES.find(f => f.covers.includes(part)) ?? COLD_FIXES[0];

// What a cold start lacks, from the `resumed` entries that name the saved entry.
function missing(db, s) {
  const mine = db.entries(s.ticket, 'resumed').filter(r => r.body.saved === s.key);
  if (!mine.length) return 'no resumed record';
  if (mine.some(r => !handoverWhole(r.body.handover))) return 'handover part missing';
  if (mine.some(r => r.body.holds !== true && !r.body.heldNot)) return 'saved work not held, no reason';
  return 'session dropped with no reason';
}

// One row for each cold start of the window: ticket, saved time, whether the entry predates the fix, what is missing.
export function coldList(db, hours = 24) {
  return savedStarts(db, hours).filter(s => s.how === 'cold').map(s => { const part = missing(db, s), fix = fixOf(part); return { ticket: s.ticket, key: s.key, at: s.at, predatesFix: s.at < fix.at, fix: fix.pr, missing: part }; });
}

export const coldRows = (db, hours = 24) => coldList(db, hours).map(r => `${r.ticket}  ${clock(r.at, { day: true })}  ${r.predatesFix ? 'before the fix' : 'after the fix'}  ${r.missing}`);

export const coldCount = (db, hours = 24) => savedStarts(db, hours).filter(s => s.how === 'cold').length + (selfTestResumed(db) ? 0 : 1);

// The table: stops by cause with the build hours and tokens of the stopped runs, and how many were resumed by session, by handover or not at all.
export function stopsTable(db, hours = 24) {
  const all = savedStarts(db, hours), by = new Map();
  for (const s of all) {
    const c = by.get(s.body.cause ?? 'unknown') ?? { stops: 0, minutes: 0, tokens: 0 };
    c.stops++; c.minutes += Number(s.body.minutes) || 0; c.tokens += Number(s.body.tokens) || 0;
    by.set(s.body.cause ?? 'unknown', c);
  }
  const n = how => all.filter(s => s.how === how).length;
  const lines = [['cause', 'stops', 'build hours', 'tokens'], ...[...by].sort((a, b) => b[1].stops - a[1].stops).map(([k, c]) => [k, c.stops, (c.minutes / 60).toFixed(1), c.tokens])];
  const total = [...by.values()].reduce((a, c) => ({ stops: a.stops + c.stops, minutes: a.minutes + c.minutes, tokens: a.tokens + c.tokens }), { stops: 0, minutes: 0, tokens: 0 });
  lines.push(['total', total.stops, (total.minutes / 60).toFixed(1), total.tokens]);
  const wide = lines[0].map((_, i) => Math.max(...lines.map(l => String(l[i]).length)));
  const out = lines.map(l => l.map((v, i) => String(v).padEnd(wide[i])).join('  ').trimEnd());
  out.push('', `resumed by session: ${n('session')}`, `resumed by handover: ${n('handover')}`, `not resumed: ${n('cold') + n('pending')}`);
  return out.join('\n');
}
