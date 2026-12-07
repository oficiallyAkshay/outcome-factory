// The work database: 5 tables (tickets, entries, runs, steps, events), SQLite in WAL mode.
// Every write takes a unique key, so a retried write changes nothing.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { assertValid } from './schema.mjs';

const DDL = `
CREATE TABLE IF NOT EXISTS tickets (id TEXT PRIMARY KEY, source TEXT NOT NULL, outcome TEXT, title TEXT,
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
  payload TEXT NOT NULL DEFAULT '{}', at INTEGER NOT NULL, handled INTEGER NOT NULL DEFAULT 0);
`;

export function open(path = ':memory:', { now = () => Date.now() } = {}) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  if (path !== ':memory:') db.exec('PRAGMA journal_mode=WAL');
  db.exec('PRAGMA busy_timeout=5000');
  db.exec(DDL);
  const row = r => r && { ...r, blockers: r.blockers ? JSON.parse(r.blockers) : undefined };

  const api = {
    raw: db,
    now,
    tx(fn) {
      db.exec('BEGIN IMMEDIATE');
      try { const out = fn(); db.exec('COMMIT'); return out; } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
    upsertTicket(t) {
      assertValid('ticket', t);
      const cur = api.ticket(t.id) ?? {};
      const m = { stage: 'new', rank: 0, blockers: [], parent: null, lane: null, job: null, ...cur, ...t };
      db.prepare(`INSERT INTO tickets (id,source,outcome,title,parent,blockers,rank,stage,lane,job,updated)
        VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET source=excluded.source, outcome=excluded.outcome,
        title=excluded.title, parent=excluded.parent, blockers=excluded.blockers, rank=excluded.rank, stage=excluded.stage,
        lane=excluded.lane, job=excluded.job, updated=excluded.updated`)
        .run(m.id, m.source, m.outcome ?? null, m.title ?? null, m.parent, JSON.stringify(m.blockers), m.rank, m.stage, m.lane, m.job, now());
      return api.ticket(t.id);
    },
    ticket: id => row(db.prepare('SELECT * FROM tickets WHERE id=?').get(id)),
    tickets: (where = '1=1', ...a) => db.prepare(`SELECT * FROM tickets WHERE ${where} ORDER BY rank DESC, id`).all(...a).map(row),
    setStage(id, stage, extra = {}) {
      api.upsertTicket({ ...api.ticket(id), ...extra, stage });
      api.addEntry({ ticket: id, kind: 'stage', body: { stage }, key: `stage:${id}:${stage}:${now()}` });
    },
    addEntry(e) {
      assertValid('entry', e);
      const key = e.key ?? `${e.ticket}:${e.kind}:${e.round ?? 0}:${JSON.stringify(e.body)}`;
      const r = db.prepare('INSERT OR IGNORE INTO entries (key,ticket,kind,round,body,at) VALUES (?,?,?,?,?,?)')
        .run(key, e.ticket, e.kind, e.round ?? null, JSON.stringify(e.body), now());
      return r.changes === 1;
    },
    entries: (ticket, kind) => db.prepare(`SELECT * FROM entries WHERE ticket=? ${kind ? 'AND kind=?' : ''} ORDER BY at, rowid`)
      .all(...(kind ? [ticket, kind] : [ticket])).map(r => ({ ...r, body: JSON.parse(r.body) })),
    addEvent(ev) {
      assertValid('event', ev);
      const r = db.prepare('INSERT OR IGNORE INTO events (key,source,type,ticket,payload,at) VALUES (?,?,?,?,?,?)')
        .run(ev.key, ev.source, ev.type, ev.ticket ?? null, JSON.stringify(ev.payload ?? {}), now());
      return r.changes === 1;
    },
    pendingEvents: () => db.prepare('SELECT * FROM events WHERE handled=0 ORDER BY at, rowid').all()
      .map(r => ({ ...r, payload: JSON.parse(r.payload) })),
    markHandled: key => db.prepare('UPDATE events SET handled=1 WHERE key=?').run(key),
    startRun({ id, ticket, job, lane, ttl = 15 * 60_000 }) {
      const r = db.prepare(`INSERT OR IGNORE INTO runs (id,ticket,job,lane,state,claim_until,started) VALUES (?,?,?,?,'running',?,?)`)
        .run(id, ticket, job, lane ?? null, now() + ttl, now());
      return r.changes === 1;
    },
    run: id => db.prepare('SELECT * FROM runs WHERE id=?').get(id),
    runs: (where = '1=1', ...a) => db.prepare(`SELECT * FROM runs WHERE ${where}`).all(...a),
    renew: (id, ttl = 15 * 60_000) => db.prepare('UPDATE runs SET claim_until=? WHERE id=?').run(now() + ttl, id),
    endRun: (id, state) => db.prepare('UPDATE runs SET state=?, ended=?, claim_until=NULL WHERE id=?').run(state, now(), id),
    expiredRuns: () => db.prepare(`SELECT * FROM runs WHERE state='running' AND claim_until < ?`).all(now()),
    step: (run, id) => {
      const r = db.prepare('SELECT * FROM steps WHERE run=? AND id=?').get(run, id);
      return r && { ...r, output: r.output ? JSON.parse(r.output) : null };
    },
    setStep(run, id, state, output) {
      db.prepare(`INSERT INTO steps (run,id,state,attempts,output,at) VALUES (?,?,?,?,?,?)
        ON CONFLICT(run,id) DO UPDATE SET state=excluded.state, attempts=steps.attempts+(excluded.state='running'),
        output=excluded.output, at=excluded.at`).run(run, id, state, state === 'running' ? 1 : 0, output === undefined ? null : JSON.stringify(output), now());
    },
    close: () => db.close(),
  };
  return api;
}
