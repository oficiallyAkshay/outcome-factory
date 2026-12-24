// `outcome-factory stops --hours <n> --cold`: one number, read only (docs/reference/stops.md). A saved entry of a ticket is cold when the
// ticket started again after it and no `resumed` entry of that start names it with `holds: true` and a handover with all five parts, or when a session of the stopped run was cut off on its machine and the start neither continued it (`how: session`) nor gave a reason (`why`), plus
// 1 when the test stop did not start again from its saved work whole in the last 24 hours. With no flag, `stops --hours <n>` prints the table.
import { handoverWhole } from '../adapters/agent/resume.mjs';
import { selfTestResumed } from './stops-unsaved.mjs';

const HOUR = 3_600_000;

// Whether the stopped run of a saved entry left a session on the machine of its stop that no answer ended (adapters/agent/resume.mjs cutSession).
const cutOnMachine = (sessions, proofs, s) => sessions.some(x => x.ticket === s.ticket && x.body.run === s.body.run && x.body.machine === s.body.machine
  && !proofs.some(p => p.ticket === s.ticket && p.body?.sessionId === x.body.sessionId && (!p.body.isError || /^error_/.test(p.body.subtype ?? ''))));

// The saved entries of the last `hours`, each with how its next start went: 'session', 'handover', 'cold' (started, not resumed whole) or
// 'pending' (the ticket has not started again).
export function savedStarts(db, hours = 24) {
  const from = db.now() - hours * HOUR;
  const rows = kind => db.raw.prepare('SELECT key, ticket, body, at FROM entries WHERE kind=? ORDER BY rowid').all(kind).map(r => ({ ...r, body: JSON.parse(r.body) }));
  const resumed = rows('resumed'), sessions = rows('session'), proofs = rows('proof');
  return rows('saved').filter(s => s.at >= from).map(s => {
    const mine = resumed.filter(r => r.body.saved === s.key);
    const good = mine.find(r => r.body.holds === true && handoverWhole(r.body.handover));
    const started = mine.length > 0 || db.raw.prepare('SELECT 1 FROM runs r WHERE r.ticket=? AND r.started>? AND EXISTS (SELECT 1 FROM steps x WHERE x.run=r.id) LIMIT 1').get(s.ticket, s.at);
    // A session of the stopped run was cut off on its machine, and the start did not continue it and gave no reason: cold as well.
    const lost = good && good.body.how !== 'session' && !good.body.why && cutOnMachine(sessions, proofs, s);
    return { ...s, how: lost ? 'cold' : good ? good.body.how : started ? 'cold' : 'pending' };
  });
}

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
