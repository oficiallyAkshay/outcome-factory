// The local board: tickets live in the engine's own database, so no outside tracker is needed.
// It is the tracker when a config names none (or names kind "local").
//   create  files a child ticket under its parent as <parent>-<n>, with the parent's repo. A child is a gate when
//           it says so (kind 'gate') or its title matches one of gateTitles (regular expressions, none by default).
//   comment keeps the engine's report on the ticket as a finding entry.
//   unblock takes a blocker off a ticket (a closed outcome releases the tickets it held).
//   tick    ticks a met Done-when line in the ticket's text.
//   pull    has nothing to bring in: a person adds work with addGoal (src/outcomes.mjs: the goal command or POST /api/goals).
import { tickLine } from '../../src/stage.mjs';

// The next free id of the form <prefix>-<n>, counting the tickets already under that prefix.
export function nextId(db, prefix, taken = () => false) {
  const mine = t => t.id.startsWith(`${prefix}-`) && /^\d[^-]*$/.test(t.id.slice(prefix.length + 1));
  let n = db.tickets().filter(mine).length + 1;
  while (db.ticket(`${prefix}-${n}`) || taken(`${prefix}-${n}`)) n++;
  return `${prefix}-${n}`;
}

// A child ticket of `parent`, shaped for db.upsertTicket.
export function childTicket(db, { title, body = null, parent, blockers = [], job = 'build', kind = 'work' }) {
  const p = parent ? db.ticket(parent) : null;
  return { id: nextId(db, parent ?? 'T'), source: 'local', title, body: body ?? null, parent: parent ?? null, blockers,
    job: kind === 'gate' ? null : job, kind, outcome: p?.outcome ?? parent ?? null, repo: p?.repo ?? null };
}

export function local({ db, gateTitles = [], parentJob = 'review', defaultJob = 'build' }) {
  if (!db) throw new Error('the local board needs the work database');
  const gates = gateTitles.map(x => new RegExp(x));
  return {
    // The same board over another handle: a job builds its adapters on its fenced handle (db.forRun), so a board write
    // from a run that was taken over is refused like every other write of that job.
    forDb: h => local({ db: h, gateTitles, parentJob, defaultJob }),
    name: 'local', parentJob, defaultJob, // the config's job names; the controller, the review filing step and the goal command read them
    async pull() { return []; },
    async comment(id, text) { db.addEntry({ ticket: id, kind: 'finding', body: { text, by: 'engine' } }); },
    async create(t) {
      const kind = t.kind === 'gate' || gates.some(r => r.test(t.title ?? '')) ? 'gate' : 'work';
      return db.upsertTicket(childTicket(db, { job: defaultJob, ...t, kind })); // fileChild keeps the key's 'made' record
    },
    async unblock(blocker, id) {
      const t = db.ticket(id);
      if (t?.blockers.includes(blocker)) db.upsertTicket({ id, source: t.source, blockers: t.blockers.filter(b => b !== blocker) });
    },
    async tick(id, line, text) {
      const t = db.ticket(id);
      const body = tickLine(t?.body, line, text);
      if (body !== null) db.upsertTicket({ id, source: t.source, body });
    },
  };
}
