// The local board: tickets live in the engine's own database, so no outside tracker is needed.
// It is the tracker when a config names none (or names kind "local").
//   create  files a child ticket under its parent as <parent>-<n>, with the parent's repo.
//   comment keeps the engine's report on the ticket as a finding entry.
//   pull    has nothing to bring in: a person adds work with addGoal (the goal command or POST /api/goals).

// The next free id of the form <prefix>-<n>, counting the tickets already under that prefix.
export function nextId(db, prefix, taken = () => false) {
  let n = db.raw.prepare(`SELECT count(*) n FROM tickets WHERE id GLOB ? AND id NOT GLOB ?`).get(`${prefix}-[0-9]*`, `${prefix}-[0-9]*-*`).n + 1;
  while (db.ticket(`${prefix}-${n}`) || taken(`${prefix}-${n}`)) n++;
  return `${prefix}-${n}`;
}

// A child ticket of `parent`, shaped for db.upsertTicket.
export function childTicket(db, { title, body = null, parent, blockers = [], job = 'build' }) {
  const p = parent ? db.ticket(parent) : null;
  return { id: nextId(db, parent ?? 'T'), source: 'local', title, body: body ?? null, parent: parent ?? null, blockers,
    job, outcome: p?.outcome ?? parent ?? null, repo: p?.repo ?? null, stage: 'new' };
}

export function local({ db }) {
  if (!db) throw new Error('the local board needs the work database');
  return {
    name: 'local',
    async pull() { return []; },
    async comment(id, text) { db.addEntry({ ticket: id, kind: 'finding', body: { text, by: 'engine' } }); },
    async create(t) { return db.upsertTicket(childTicket(db, t)); },
  };
}

// A typed goal: a parent ticket G-<n> that runs the outcome review. Its first line is the title; the whole text is the body.
// repos: the config's adapters.repos. With one repo the goal takes it; with several the goal must name one.
export function addGoal(db, { text, repo = null } = {}, { repos = null } = {}) {
  if (typeof text !== 'string' || !text.trim()) throw Object.assign(new Error('text is required: what the goal is and when it is done'), { status: 400 });
  const names = Object.keys(repos ?? {});
  if (repo && names.length && !names.includes(repo)) throw Object.assign(new Error(`no repo ${repo}; known: ${names.join(', ')}`), { status: 400 });
  if (!repo && names.length > 1) throw Object.assign(new Error(`name a repo with --repo: ${names.join(', ')}`), { status: 400 });
  const body = text.trim();
  const title = body.split('\n')[0].trim().slice(0, 200);
  return db.upsertTicket({ id: nextId(db, 'G'), source: 'local', title, body, parent: null, blockers: [], job: 'review',
    stage: 'ready', repo: repo ?? names[0] ?? null });
}
