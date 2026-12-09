// A database as release v0.3.0 left it (schema 6), with the rows `sql` adds: what the climb to the current shape starts from.
import { DatabaseSync } from 'node:sqlite';

export function v030(path, sql = '') {
  const raw = new DatabaseSync(path);
  raw.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES ('version','6');
    CREATE TABLE tickets (id TEXT PRIMARY KEY, source TEXT NOT NULL, outcome TEXT, title TEXT, parent TEXT, blockers TEXT NOT NULL DEFAULT '[]',
      rank REAL NOT NULL DEFAULT 0, stage TEXT NOT NULL DEFAULT 'new', lane TEXT, job TEXT, updated INTEGER NOT NULL, body TEXT, repo TEXT);
    CREATE TABLE entries (key TEXT PRIMARY KEY, ticket TEXT NOT NULL, kind TEXT NOT NULL, round INTEGER, body TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE INDEX entries_ticket ON entries(ticket, kind);
    CREATE TABLE runs (id TEXT PRIMARY KEY, ticket TEXT NOT NULL, job TEXT NOT NULL, lane TEXT, state TEXT NOT NULL, claim_until INTEGER,
      started INTEGER NOT NULL, ended INTEGER, owner TEXT);
    CREATE TABLE steps (run TEXT NOT NULL, id TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, output TEXT, at INTEGER NOT NULL,
      PRIMARY KEY (run, id));
    CREATE TABLE events (key TEXT PRIMARY KEY, source TEXT NOT NULL, type TEXT NOT NULL, ticket TEXT, payload TEXT NOT NULL DEFAULT '{}',
      at INTEGER NOT NULL, handled INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX runs_state ON runs(state, claim_until);
    CREATE INDEX runs_ticket ON runs(ticket);
    CREATE INDEX events_handled ON events(handled, at);
    CREATE INDEX tickets_rank ON tickets(rank DESC, id);
    CREATE TABLE intake (name TEXT PRIMARY KEY, value TEXT NOT NULL);
    ${sql}`);
  raw.close();
}
