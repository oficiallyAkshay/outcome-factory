// Lifetime counts of what this engine holds, for `GET /api/stats`. Numbers and fixed words only: nothing a person wrote.
import { KINDS } from './error-kind.mjs';

// The longest path through `next`, counted in tickets. A ticket already on the path ends it, so a loop cannot run on.
function longest(ids, next) {
  const seen = new Map(), path = new Set();
  const walk = id => {
    if (seen.has(id)) return seen.get(id);
    if (path.has(id)) return 0;
    path.add(id);
    const n = 1 + next(id).reduce((m, x) => Math.max(m, walk(x)), 0);
    path.delete(id);
    seen.set(id, n);
    return n;
  };
  return ids.reduce((m, id) => Math.max(m, walk(id)), 0);
}

// The counts of the tables an agent's act or step never writes are kept until one of them is written (db.viewMemo): each app page
// reads the stats after every agent step, and counting the whole board each time was a fifth of the engine's busy time with 3 jobs
// (2026-12-20). The run counts are read each time: a run's act is a write to runs.
export function totals(db, workstreams) {
  const board = db.viewMemo ? db.viewMemo('totals', ['tickets', 'lines', 'entries', 'alarms'], () => boardTotals(db)) : boardTotals(db);
  const runs = Object.fromEntries(db.raw.prepare('SELECT state k, count(*) n FROM runs GROUP BY state').all().map(r => [r.k, r.n]));
  const { tickets, outcomes, done_when_lines, graph, questions, errors, alarms } = board;
  return {
    tickets, outcomes, done_when_lines, graph, workstreams, questions,
    runs: { total: Object.values(runs).reduce((a, b) => a + b, 0), done: runs.done ?? 0, failed: runs.failed ?? 0, cancelled: runs.cancelled ?? 0 },
    errors: { ...errors },
    alarms,
  };
}

function boardTotals(db) {
  const rows = sql => db.raw.prepare(sql).all();
  const by = (sql, word = k => k) => Object.fromEntries(rows(sql).map(r => [word(r.k), r.n]));
  const count = sql => rows(sql)[0].n;
  const tickets = rows('SELECT id, parent, blockers, stage, job FROM tickets');
  const known = new Map(tickets.map(t => [t.id, t]));
  // An outcome is a parent of other tickets, or a ticket of the review job (src/proof-check.mjs openOutcomes): a ticket that has lines and is neither is not counted.
  const parents = new Set(tickets.map(t => t.parent));
  const heads = new Set([...parents, ...rows('SELECT DISTINCT outcome k FROM lines').map(r => r.k).filter(id => known.get(id)?.job === 'review')].filter(id => known.has(id)));
  const lines = by('SELECT state k, count(*) n FROM lines GROUP BY state', k => k.replace(' ', '_'));
  const errors = {};
  for (const r of rows(`SELECT body FROM entries WHERE kind='finding'`)) {
    const { kind } = JSON.parse(r.body);
    if (KINDS.includes(kind)) errors[kind.replace('-', '_')] = (errors[kind.replace('-', '_')] ?? 0) + 1;
  }
  const ids = [...known.keys()];
  return {
    tickets: { filed: tickets.length, done: tickets.filter(t => t.stage === 'done').length, stopped: tickets.filter(t => t.stage === 'stopped').length },
    outcomes: { filed: heads.size, completed: [...heads].filter(id => known.get(id).stage === 'done').length },
    done_when_lines: { total: Object.values(lines).reduce((a, b) => a + b, 0), met: lines.met ?? 0, not_met: lines.not_met ?? 0, open: lines.open ?? 0 },
    graph: {
      depth: longest(ids, id => (known.has(known.get(id).parent) ? [known.get(id).parent] : [])),
      blocker_chain: longest(ids, id => JSON.parse(known.get(id).blockers).filter(b => known.has(b))),
    },
    questions: {
      asked: count(`SELECT count(*) n FROM entries WHERE kind='question'`),
      answered: count(`SELECT count(*) n FROM (SELECT DISTINCT ticket, round FROM entries WHERE kind='answer')`),
    },
    errors,
    alarms: count(`SELECT count(*) n FROM alarms WHERE count>0 AND text<>''`),
  };
}
