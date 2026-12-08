// The work database: 7 tables (tickets, entries, runs, steps, events, outcomes, lessons) and a small intake key-value table, SQLite in WAL mode.
// Every write takes a unique key, so a retried write changes nothing.
// The schema moves forward by numbered migrations; meta holds the version a database is at.
import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { mkdirSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { assertValid } from './schema.mjs';
import { stageOf, stageFacts, intentOfStage } from './stage.mjs';


// Append only: never edit a shipped migration; add the next number.
const MIGRATIONS = [
  // 1: the v0.1 tables.
  `CREATE TABLE IF NOT EXISTS tickets (id TEXT PRIMARY KEY, source TEXT NOT NULL, outcome TEXT, title TEXT,
    parent TEXT, blockers TEXT NOT NULL DEFAULT '[]', rank REAL NOT NULL DEFAULT 0, stage TEXT NOT NULL DEFAULT 'new',
    lane TEXT, job TEXT, updated INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS entries (key TEXT PRIMARY KEY, ticket TEXT NOT NULL, kind TEXT NOT NULL, round INTEGER,
    body TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS entries_ticket ON entries(ticket, kind);
  CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, ticket TEXT NOT NULL, job TEXT NOT NULL, lane TEXT,
    state TEXT NOT NULL, claim_until INTEGER, started INTEGER NOT NULL, ended INTEGER);
  CREATE TABLE IF NOT EXISTS steps (run TEXT NOT NULL, id TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    output TEXT, at INTEGER NOT NULL, PRIMARY KEY (run, id));
  CREATE TABLE IF NOT EXISTS events (key TEXT PRIMARY KEY, source TEXT NOT NULL, type TEXT NOT NULL, ticket TEXT,
    payload TEXT NOT NULL DEFAULT '{}', at INTEGER NOT NULL, handled INTEGER NOT NULL DEFAULT 0);`,
  // 2: indexes for the hot queries: runs by state and claim, runs by ticket, unhandled and old events.
  `CREATE INDEX IF NOT EXISTS runs_state ON runs(state, claim_until);
  CREATE INDEX IF NOT EXISTS runs_ticket ON runs(ticket);
  CREATE INDEX IF NOT EXISTS events_handled ON events(handled, at);
  CREATE INDEX IF NOT EXISTS tickets_rank ON tickets(rank DESC, id);`,
  // 3: the owner of a run's claim, for the compare-and-set claim.
  `ALTER TABLE runs ADD COLUMN owner TEXT;`,
  // 4: the ticket's own text (its description), so an agent step reads what the ticket asks.
  `ALTER TABLE tickets ADD COLUMN body TEXT;`,
  // 5: the repository a ticket's work lands in (from a repo: label), for installs that span many.
  `ALTER TABLE tickets ADD COLUMN repo TEXT;`,
  // 6: the small key-value table for intake cursors and the Linear push cursor.
  `CREATE TABLE IF NOT EXISTS intake (name TEXT PRIMARY KEY, value TEXT NOT NULL);`,
  // 7: the tracker team of a ticket, and each outcome's place in its lane: its wave and its order inside the wave.
  // An outcome's key is its outcome, else its parent, else the ticket itself. Order starts in creation order.
  `ALTER TABLE tickets ADD COLUMN team TEXT;
  CREATE TABLE IF NOT EXISTS outcomes (id TEXT PRIMARY KEY, wave INTEGER NOT NULL DEFAULT 1, ord INTEGER NOT NULL, created INTEGER NOT NULL);
  INSERT OR IGNORE INTO outcomes (id, wave, ord, created)
    SELECT k, 1, row_number() OVER (ORDER BY first), at FROM
    (SELECT coalesce(outcome, parent, id) k, min(rowid) first, min(updated) at FROM tickets GROUP BY k);`,
  // 8: a ticket's kind under its outcome: work, or gate (a closing ticket, a round review). A gate never holds the
  // outcome's review and closes with it. Every ticket from before is work.
  `ALTER TABLE tickets ADD COLUMN kind TEXT NOT NULL DEFAULT 'work';`,
  // 9: waves are gone. An outcome has only its lane and its order there; it waits on another only through blockers.
  `ALTER TABLE outcomes DROP COLUMN wave;`,
  // 10: the tracker's intent for a ticket (open, held, closed, cancelled) and when it was last reopened; the stage
  // becomes a cache derived from intent and runs. A done ticket was closed; a stopped ticket with no failed or
  // cancelled run was cancelled by the tracker; every other ticket is open, so its runs decide its stage.
  `ALTER TABLE tickets ADD COLUMN intent TEXT NOT NULL DEFAULT 'open';
  ALTER TABLE tickets ADD COLUMN opened INTEGER;
  UPDATE tickets SET intent='closed' WHERE stage='done';
  UPDATE tickets SET intent='cancelled' WHERE stage='stopped'
    AND NOT EXISTS (SELECT 1 FROM runs WHERE runs.ticket=tickets.id AND runs.state IN ('failed','cancelled'));`,
  // 11: the kernel refuses bad writes. One open run per ticket (older duplicate open runs end as cancelled first);
  // a run that ended (done, failed, cancelled, superseded) never moves again; events are append only (only the
  // handled flag changes).
  `UPDATE runs SET state='cancelled', claim_until=NULL, ended=coalesce(ended, CAST(strftime('%s','now') AS INTEGER)*1000)
    WHERE state IN ('running','waiting','interrupted','cancelling') AND EXISTS (SELECT 1 FROM runs r2 WHERE r2.ticket=runs.ticket AND r2.state IN ('running','waiting','interrupted','cancelling')
      AND (r2.started > runs.started OR (r2.started = runs.started AND r2.rowid > runs.rowid)));
  CREATE UNIQUE INDEX IF NOT EXISTS runs_one_open ON runs(ticket) WHERE state IN ('running','waiting','interrupted','cancelling');
  CREATE TRIGGER IF NOT EXISTS runs_end_once BEFORE UPDATE OF state ON runs
    WHEN OLD.state IN ('done','failed','cancelled','superseded') AND NEW.state IS NOT OLD.state
    BEGIN SELECT RAISE(ABORT, 'a run ends once'); END;
  CREATE TRIGGER IF NOT EXISTS events_append_only BEFORE UPDATE ON events
    WHEN NEW.key IS NOT OLD.key OR NEW.source IS NOT OLD.source OR NEW.type IS NOT OLD.type OR NEW.ticket IS NOT OLD.ticket
      OR NEW.payload IS NOT OLD.payload OR NEW.at IS NOT OLD.at
    BEGIN SELECT RAISE(ABORT, 'events are append only'); END;
  CREATE TRIGGER IF NOT EXISTS events_never_deleted BEFORE DELETE ON events
    BEGIN SELECT RAISE(ABORT, 'events are append only'); END;`,
  // 18: lessons. One row per lesson text (its id is a hash of the text); scope is all, repo:<name> or board:<name>;
  // the kernel refuses any status but proposed, kept and retired. runs: the runs (or files) it came from.
  `CREATE TABLE IF NOT EXISTS lessons (id TEXT PRIMARY KEY, text TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'all',
    status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','kept','retired')), runs TEXT NOT NULL DEFAULT '[]', at INTEGER NOT NULL);`,
];export const SCHEMA_VERSION = MIGRATIONS.length;

function migrate(db) {
  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const at = () => Number(db.prepare(`SELECT value FROM meta WHERE key='version'`).get()?.value ?? 0);
  if (at() > SCHEMA_VERSION) throw new Error(`database schema ${at()} is newer than this engine (${SCHEMA_VERSION})`);
  if (at() === SCHEMA_VERSION) return;
  // One write lock for the whole climb, so two processes opening at once never apply a step twice.
  db.exec('BEGIN IMMEDIATE');
  try {
    for (let v = at(); v < SCHEMA_VERSION; v++) db.exec(MIGRATIONS[v]);
    db.prepare(`INSERT INTO meta (key,value) VALUES ('version',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
      .run(String(SCHEMA_VERSION));
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

export function open(path = ':memory:', { now = () => Date.now() } = {}) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout=5000'); // first: switching to WAL takes a lock, and two processes opening at once must wait for it
  if (path !== ':memory:') db.exec('PRAGMA journal_mode=WAL');
  migrate(db);
  // Prepared statements are reused: plan() asks thousands of small questions per pass.
  const cache = new Map();
  const st = sql => {
    let p = cache.get(sql);
    if (!p) { if (cache.size > 500) cache.clear(); cache.set(sql, p = db.prepare(sql)); }
    return p;
  };
  // Rows are fresh objects from SQLite, so they are filled in place; most tickets have no blockers.
  const row = r => {
    if (r) r.blockers = r.blockers === '[]' ? [] : r.blockers ? JSON.parse(r.blockers) : undefined;
    return r;
  };

  let depth = 0;
  const bus = new EventEmitter(); // 'event' fires on each new event, so the controller wakes at once
  const api = {
    raw: db,
    on: (name, fn) => bus.on(name, fn),
    off: (name, fn) => bus.off(name, fn),
    now,
    // One transaction; a tx inside a tx joins the outer one.
    tx(fn) {
      if (depth) return fn();
      db.exec('BEGIN IMMEDIATE'); depth++;
      try { const out = fn(); db.exec('COMMIT'); return out; } catch (e) { db.exec('ROLLBACK'); throw e; } finally { depth--; }
    },
    // A ticket's intent comes from `intent`, or from a stage name that differs from the cached one (a caller that
    // states a ticket by stage: done is closed, stopped is cancelled, any other is open). The stage itself is never
    // taken from the caller: refreshStage derives it.
    upsertTicket(t) {
      assertValid('ticket', t);
      return api.tx(() => {
      const cur = api.ticket(t.id) ?? {};
      const m = { rank: 0, blockers: [], parent: null, lane: null, job: null, kind: 'work', ...cur, ...t };
      const intent = t.intent ?? (t.stage !== undefined && t.stage !== cur.stage ? intentOfStage(t.stage) : cur.intent ?? 'open');
      // A reopen (closed or cancelled, then open) is a restart: a run that stopped before it no longer stops the ticket.
      const opened = cur.intent && cur.intent !== 'open' && intent === 'open' ? now() : cur.opened ?? null;
      // A new ticket's first stage is derived as it is stored; it is no change, so it writes no stage entry.
      const first = cur.stage ?? stageOf({ ...m, intent, opened }, stageFacts(db, [m.id]).get(m.id));
      st(`INSERT INTO tickets (id,source,outcome,title,body,repo,team,parent,blockers,rank,stage,lane,job,kind,intent,opened,updated)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET source=excluded.source, outcome=excluded.outcome,
        title=excluded.title, body=excluded.body, repo=excluded.repo, team=excluded.team, parent=excluded.parent, blockers=excluded.blockers, rank=excluded.rank,
        lane=excluded.lane, job=excluded.job, kind=excluded.kind, intent=excluded.intent, opened=excluded.opened, updated=excluded.updated`)
        .run(m.id, m.source, m.outcome ?? null, m.title ?? null, m.body ?? null, m.repo ?? null, m.team ?? null, m.parent, JSON.stringify(m.blockers), m.rank, first, m.lane, m.job, m.kind ?? 'work', intent, opened, now());
      api.refreshStage(t.id);
      // A new outcome takes the next order, so outcomes start in the order they were made.
      st(`INSERT OR IGNORE INTO outcomes (id,ord,created) SELECT ?,coalesce(max(ord),0)+1,? FROM outcomes`)
        .run(m.outcome ?? m.parent ?? m.id, now());
      return api.ticket(t.id);
      });
    },
    ticket: id => row(st('SELECT * FROM tickets WHERE id=?').get(id)),
    // Outcomes in their order: { id, order, created }.
    outcome: id => { const o = st('SELECT id, ord, created FROM outcomes WHERE id=?').get(id); return o && { id: o.id, order: o.ord, created: o.created }; },
    outcomes: () => st('SELECT id, ord, created FROM outcomes ORDER BY ord, created, id').all().map(o => ({ id: o.id, order: o.ord, created: o.created })),
    // Set an outcome's order (the page's drag). A missing order keeps its value.
    placeOutcome(id, { order } = {}) {
      const cur = api.outcome(id);
      if (!cur) return null;
      st('UPDATE outcomes SET ord=? WHERE id=?').run(order ?? cur.order, id);
      return api.outcome(id);
    },
    tickets: (where = '1=1', ...a) => st(`SELECT * FROM tickets WHERE ${where} ORDER BY rank DESC, id`).all(...a).map(row),
    // The one writer of the stage cache: derive the ticket's stage (stage.mjs) and store it when it differs, with a
    // stage entry that the tracker push reads. Returns the stage.
    refreshStage(id, facts = stageFacts(db, [id]).get(id)) {
      const t = api.ticket(id);
      if (!t) return null;
      const stage = stageOf(t, facts);
      if (stage !== t.stage) api.tx(() => {
        st('UPDATE tickets SET stage=?, updated=? WHERE id=?').run(stage, now(), id);
        api.addEntry({ ticket: id, kind: 'stage', body: { stage }, key: `stage:${id}:${stage}:${now()}` });
      });
      return stage;
    },
    // Heal every ticket whose cached stage differs from its derived stage; returns the ids it changed.
    healStages() {
      const facts = stageFacts(db);
      const changed = [];
      for (const t of st('SELECT id, stage FROM tickets').all())
        if (api.refreshStage(t.id, facts.get(t.id) ?? {}) !== t.stage) changed.push(t.id);
      return changed;
    },
    // The tracker's intent for a ticket: open, held, closed or cancelled. The stage follows from it and the runs.
    setIntent(id, intent) {
      const t = api.ticket(id);
      if (t) api.upsertTicket({ ...t, intent });
      return api.ticket(id)?.stage ?? null;
    },
    // Start a stopped ticket again: a run that stopped before now no longer stops it.
    reopen(id) {
      const t = api.ticket(id);
      if (!t) return null;
      st('UPDATE tickets SET opened=? WHERE id=?').run(now(), id);
      return api.refreshStage(id);
    },
    // A ticket stated by a stage name (done, stopped, or open), then its stage refreshed. lane: the lane it runs in.
    setStage(id, stage, extra = {}) {
      const t = api.ticket(id);
      if (t) api.upsertTicket({ ...t, ...extra, intent: intentOfStage(stage) });
    },
    addEntry(e) {
      assertValid('entry', e);
      const key = e.key ?? `${e.ticket}:${e.kind}:${e.round ?? 0}:${JSON.stringify(e.body)}`;
      const r = st('INSERT OR IGNORE INTO entries (key,ticket,kind,round,body,at) VALUES (?,?,?,?,?,?)')
        .run(key, e.ticket, e.kind, e.round ?? null, JSON.stringify(e.body), now());
      return r.changes === 1;
    },
    entries: (ticket, kind) => st(`SELECT * FROM entries WHERE ticket=? ${kind ? 'AND kind=?' : ''} ORDER BY at, rowid`)
      .all(...(kind ? [ticket, kind] : [ticket])).map(r => ({ ...r, body: JSON.parse(r.body) })),
    addEvent(ev) {
      assertValid('event', ev);
      const r = st('INSERT OR IGNORE INTO events (key,source,type,ticket,payload,at) VALUES (?,?,?,?,?,?)')
        .run(ev.key, ev.source, ev.type, ev.ticket ?? null, JSON.stringify(ev.payload ?? {}), now());
      if (r.changes === 1) bus.emit('event', ev);
      return r.changes === 1;
    },
    pendingEvents: () => st('SELECT * FROM events WHERE handled=0 ORDER BY at, rowid').all()
      .map(r => ({ ...r, payload: JSON.parse(r.payload) })),
    markHandled: key => st('UPDATE events SET handled=1 WHERE key=?').run(key),
    startRun({ id, ticket, job, lane, ttl = 15 * 60_000, owner }) {
      const r = st(`INSERT OR IGNORE INTO runs (id,ticket,job,lane,state,claim_until,started,owner) VALUES (?,?,?,?,'running',?,?,?)`)
        .run(id, ticket, job, lane ?? null, now() + ttl, now(), owner ?? null);
      return r.changes === 1;
    },
    // Take or renew the claim on a running run. Compare-and-set on claim_until and owner: of two processes
    // that read the same expired claim, only the first write matches, so only one wins.
    claim(id, { owner, ttl = 15 * 60_000 } = {}) {
      const cur = st('SELECT state, claim_until, owner FROM runs WHERE id=?').get(id);
      if (!cur || cur.state !== 'running') return false;
      if (cur.owner !== (owner ?? null) && cur.claim_until != null && cur.claim_until >= now()) return false;
      return st(`UPDATE runs SET claim_until=?, owner=? WHERE id=? AND state='running' AND claim_until IS ? AND owner IS ?`)
        .run(now() + ttl, owner ?? null, id, cur.claim_until, cur.owner).changes === 1;
    },
    run: id => st('SELECT * FROM runs WHERE id=?').get(id),
    runs: (where = '1=1', ...a) => st(`SELECT * FROM runs WHERE ${where}`).all(...a),
    // Every run transition goes through here: compare-and-set on the state, true when this call moved it.
    // Moving to 'running' sets the claim (claimUntil, and owner when given; running to running only moves the claim),
    // 'cancelling' touches nothing else, 'interrupted' drops the claim, and any other end state stamps ended too.
    moveRun(id, from, to, { claimUntil, owner } = {}) {
      const set = to === 'running' ? ['claim_until=?', 'owner=COALESCE(?,owner)'] : to === 'cancelling' ? [] : to === 'interrupted' ? ['claim_until=NULL']
        : ['ended=?', 'claim_until=NULL'];
      const args = to === 'running' ? [claimUntil ?? null, owner ?? null] : set.includes('ended=?') ? [now()] : [];
      return st(`UPDATE runs SET state=?${set.map(x => ', ' + x).join('')} WHERE id=? AND state IN (${from.map(() => '?').join(',')})`)
        .run(to, ...args, id, ...from).changes === 1;
    },
    endRun: (id, state) => st('UPDATE runs SET state=?, ended=?, claim_until=NULL WHERE id=?').run(state, now(), id),
    step: (run, id) => {
      const r = st('SELECT * FROM steps WHERE run=? AND id=?').get(run, id);
      return r && { ...r, output: r.output ? JSON.parse(r.output) : null };
    },
    setStep(run, id, state, output) {
      st(`INSERT INTO steps (run,id,state,attempts,output,at) VALUES (?,?,?,?,?,?)
        ON CONFLICT(run,id) DO UPDATE SET state=excluded.state, attempts=steps.attempts+(excluded.state='running'),
        output=excluded.output, at=excluded.at`).run(run, id, state, state === 'running' ? 1 : 0, output === undefined ? null : JSON.stringify(output), now());
    },
    // Keep a lesson: a new text is proposed; a text seen before only gains the source. Returns its id.
    keepLesson({ text, scope = 'all', status = 'proposed', source = null }) {
      const id = createHash('sha256').update(text.trim().toLowerCase().replace(/\s+/g, ' ')).digest('hex').slice(0, 12);
      st(`INSERT INTO lessons (id,text,scope,status,runs,at) VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
        runs=CASE WHEN ? IS NULL OR EXISTS (SELECT 1 FROM json_each(lessons.runs) WHERE value=?) THEN lessons.runs ELSE json_insert(lessons.runs,'$[#]',?) END`)
        .run(id, text.trim(), scope, status, JSON.stringify(source ? [source] : []), now(), source, source, source);
      return id;
    },
    lessons: ({ scope, status } = {}) => st('SELECT * FROM lessons WHERE (?1 IS NULL OR scope=?1) AND (?2 IS NULL OR status=?2) ORDER BY at DESC, id')
      .all(scope ?? null, status ?? null).map(l => ({ ...l, runs: JSON.parse(l.runs) })),
    // Keep or retire a lesson; null when there is none.
    setLesson(id, status) {
      st('UPDATE lessons SET status=? WHERE id=?').run(status, id);
      return api.lessons().find(l => l.id === id) ?? null;
    },
    // The kept lessons a ticket's run reads: those for all, its repository and its board (its team, else its source).
    lessonsFor: t => st(`SELECT * FROM lessons WHERE status='kept' AND scope IN ('all', ?, ?) ORDER BY at, id`)
      .all(`repo:${t.repo ?? ''}`, `board:${t.team ?? t.source ?? ''}`).map(l => ({ ...l, runs: JSON.parse(l.runs) })),
    version: () => Number(st(`SELECT value FROM meta WHERE key='version'`).get()?.value ?? 0),
    // A consistent copy of the live database, safe while other processes write. Refuses to overwrite.
    backup(to) {
      if (existsSync(to)) throw new Error(`backup target exists: ${to}`);
      mkdirSync(dirname(to), { recursive: true });
      st('VACUUM INTO ?').run(to);
      return to;
    },
    close: () => { cache.clear(); db.close(); },
  };
  return api;
}
