// The local board: tickets live in the engine's own database, so no outside tracker is needed. It is the tracker when a
// config names none (or names kind "local"). A child is filed as <parent>-<n> with the parent's repo, and is a gate when it
// says so (kind 'gate') or its title matches one of gateTitles. pull brings nothing in: a person adds work with addGoal
// (src/outcomes.mjs: the goal command or POST /api/goals).
import { tickLine, doneWhenDetail } from '../../src/stage.mjs';
import { withAsked } from '../../src/roles.mjs';

export function nextId(db, prefix, taken = () => false) {
  const mine = t => t.id.startsWith(`${prefix}-`) && /^\d[^-]*$/.test(t.id.slice(prefix.length + 1));
  let n = db.tickets().filter(mine).length + 1;
  while (db.ticket(`${prefix}-${n}`) || taken(`${prefix}-${n}`)) n++;
  return `${prefix}-${n}`;
}

function childTicket(db, { title, body = null, parent, blockers = [], job = 'build', kind = 'work', repo = null, noRepo = false, teamFrom = null, roles = [], stream = null, priority = 0 }) {
  const p = parent ? db.ticket(parent) : null;
  const labels = [...(stream && kind !== 'gate' ? [`stream:${stream}`] : []), ...roles.map(r => `role:${r}`)];
  return { id: nextId(db, parent ?? teamFrom ?? 'T'), source: 'local', title, body: body ?? null, parent: parent ?? null, blockers,
    job: kind === 'gate' ? null : job, kind, outcome: p?.parent && doneWhenDetail(p.body).length ? parent : p?.outcome ?? parent ?? null, // a child of a nested outcome head belongs to that head, whose lines it serves
    repo: noRepo ? null : repo ?? p?.repo ?? null, ...(labels.length ? { labels } : {}), ...(roles.length ? { roles } : {}), ...(priority ? { priority } : {}) };
}

export function local({ db, gateTitles = [], parentJob = 'review', defaultJob = 'build' }) {
  if (!db) throw new Error('the local board needs the work database');
  const gates = gateTitles.map(x => new RegExp(x));
  return {
    // The same board over another handle: a job builds its adapters on its fenced handle (db.forRun), so a board write
    // from a run that was taken over is refused like every other write of that job.
    forDb: h => local({ db: h, gateTitles, parentJob, defaultJob }),
    name: 'local', setsPriority: true, stage: 'stable', maintainer: 'Outcome Factory maintainers', parentJob, defaultJob, // the config's job names; the controller, the review filing step and the goal command read them
    async pull() { return []; },
    async comment(id, text) { db.addEntry({ ticket: id, kind: 'finding', body: { text, by: 'engine' } }); },
    async create(t) {
      const kind = t.kind === 'gate' || gates.some(r => r.test(t.title ?? '')) ? 'gate' : 'work';
      // The id is counted and the ticket stored in one write (BEGIN IMMEDIATE), so two job processes never take one id: a second
      // write of the same id would replace the first ticket without error. fileChild keeps the key's 'made' record.
      return db.tx(() => db.upsertTicket(childTicket(db, { job: defaultJob, ...t, kind }), { by: 'engine' }));
    },
    // The roles of a ticket: the `role:` labels it carries (a tracker with role records reads them from the tracker).
    // A ticket whose text asks the owner has owner-review too (src/roles.mjs withAsked).
    async roles(id) { const t = db.ticket(id); return withAsked((t?.labels ?? []).filter(l => String(l).startsWith('role:')).map(l => String(l).slice(5)), t); },
    async block(blocker, id) {
      const t = db.ticket(id);
      if (t && !t.blockers.includes(blocker)) db.upsertTicket({ id, source: t.source, blockers: [...t.blockers, blocker] }, { by: 'engine' });
    },
    async unblock(blocker, id) {
      const t = db.ticket(id);
      if (t?.blockers.includes(blocker)) db.upsertTicket({ id, source: t.source, blockers: t.blockers.filter(b => b !== blocker) }, { by: 'engine' });
    },
    // The ticket's text replaced (a reused outcome gains new Done-when lines).
    async updateBody(id, body) {
      const t = db.ticket(id);
      if (t) db.upsertTicket({ id, source: t.source, body });
    },
    // The ticket's title replaced (a Done-when line's key put in it).
    async setTitle(id, title) {
      const t = db.ticket(id);
      if (t) db.upsertTicket({ id, source: t.source, title });
    },
    // The ticket moved under another parent (src/wait-link.mjs).
    async setParent(id, parent) {
      const t = db.ticket(id);
      if (t) db.upsertTicket({ id, source: t.source, parent, ...(t.outcome != null ? { outcome: parent } : {}) });
    },
    async tick(id, line, text) {
      const t = db.ticket(id);
      const body = tickLine(t?.body, line, text);
      if (body !== null) db.upsertTicket({ id, source: t.source, body });
    },
  };
}
