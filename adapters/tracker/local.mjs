// The local board: tickets live in the engine's own database, so no outside tracker is needed.
// It is the tracker when a config names none (or names kind "local").
//   create  files a child ticket under its parent as <parent>-<n>, with the parent's repo. A child is a gate when
//           it says so (kind 'gate') or its title matches one of gateTitles (regular expressions, none by default).
//   comment keeps the engine's report on the ticket as a finding entry.
//   unblock takes a blocker off a ticket (a closed outcome releases the tickets it held).
//   tick    ticks a met Done-when line in the ticket's text.
//   pull    has nothing to bring in: a person adds work with addGoal (the goal command or POST /api/goals).
import { createOutcome, tickLine } from '../../src/outcomes.mjs';

// The next free id of the form <prefix>-<n>, counting the tickets already under that prefix.
export function nextId(db, prefix, taken = () => false) {
  let n = db.raw.prepare(`SELECT count(*) n FROM tickets WHERE id GLOB ? AND id NOT GLOB ?`).get(`${prefix}-[0-9]*`, `${prefix}-[0-9]*-*`).n + 1;
  while (db.ticket(`${prefix}-${n}`) || taken(`${prefix}-${n}`)) n++;
  return `${prefix}-${n}`;
}

// A child ticket of `parent`, shaped for db.upsertTicket.
export function childTicket(db, { title, body = null, parent, blockers = [], job = 'build', kind = 'work' }) {
  const p = parent ? db.ticket(parent) : null;
  return { id: nextId(db, parent ?? 'T'), source: 'local', title, body: body ?? null, parent: parent ?? null, blockers,
    job: kind === 'gate' ? null : job, kind, outcome: p?.outcome ?? parent ?? null, repo: p?.repo ?? null, stage: 'new' };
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
      // Idempotent by key, like Linear: the ticket and its 'made' entry are written in one transaction, so a kill between
      // the two cannot leave a ticket with no record, and a retry finds the first ticket instead of making a second.
      return db.tx(() => {
        const had = t.key && t.parent && db.entries(t.parent, 'made').find(e => e.key === t.key);
        if (had && db.ticket(had.body.id)) return db.ticket(had.body.id);
        const made = db.upsertTicket(childTicket(db, { job: defaultJob, ...t, kind }));
        if (t.key && t.parent) db.addEntry({ ticket: t.parent, kind: 'made', key: t.key, body: { id: made.id } });
        return made;
      });
    },
    async unblock(blocker, id) {
      const t = db.ticket(id);
      if (t?.blockers.includes(blocker)) db.upsertTicket({ ...t, blockers: t.blockers.filter(b => b !== blocker) });
    },
    async tick(id, line, text) {
      const t = db.ticket(id);
      const body = tickLine(t?.body, line, text);
      if (body !== null) db.upsertTicket({ ...t, body });
    },
  };
}

// A typed goal: a parent ticket G-<n> that runs the outcome review. Its first line is the title; the whole text is the body.
// repos: the config's adapters.repos. With one repo the goal takes it; with several the goal must name one.
export function addGoal(db, { text, repo = null } = {}, { repos = null, source = 'cli', key = null, job = undefined } = {}) {
  if (typeof text !== 'string' || !text.trim()) throw Object.assign(new Error('text is required: what the goal is and when it is done'), { status: 400 });
  const names = Object.keys(repos ?? {});
  if (repo && names.length && !names.includes(repo)) throw Object.assign(new Error(`no repo ${repo}; known: ${names.join(', ')}`), { status: 400 });
  if (!repo && names.length > 1) throw Object.assign(new Error(`name a repo with --repo: ${names.join(', ')}`), { status: 400 });
  const body = text.trim();
  const title = body.split('\n')[0].trim().slice(0, 200);
  // The id is read and written in one transaction (BEGIN IMMEDIATE takes the write lock first), so two processes on one database cannot pick the same G-n.
  // The goal and its keyed event are one transaction: a retry finds both or neither. The payload keeps the request, so a reused key can be told from a replay.
  return db.tx(() => {
    const t = createOutcome(db, { id: nextId(db, 'G'), source: 'local', title, body, blockers: [], stage: 'ready', repo: repo ?? names[0] ?? null }, { job });
    db.addEvent({ key: key ?? `goal:${t.id}`, source, type: 'goal', ticket: t.id, payload: { text: body, repo: repo ?? null } }); // wakes the controller
    return t;
  });
}
