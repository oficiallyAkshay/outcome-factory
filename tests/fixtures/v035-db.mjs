// A database as release v0.3.5 left it (schema 33, the end of the step-by-step chain), with the rows `sql` adds.
import { DatabaseSync } from 'node:sqlite';

export function v035(path, sql = '') {
  const raw = new DatabaseSync(path);
  raw.exec(String.raw`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE tickets (id TEXT PRIMARY KEY, source TEXT NOT NULL, outcome TEXT, title TEXT,
    parent TEXT, blockers TEXT NOT NULL DEFAULT '[]', rank REAL NOT NULL DEFAULT 0, stage TEXT NOT NULL DEFAULT 'new',
    lane TEXT, job TEXT, updated INTEGER NOT NULL, body TEXT, repo TEXT, team TEXT, kind TEXT NOT NULL DEFAULT 'work', intent TEXT NOT NULL DEFAULT 'open', opened INTEGER, seen TEXT, change INTEGER NOT NULL DEFAULT 0, priority INTEGER NOT NULL DEFAULT 0, line INTEGER);
CREATE TABLE entries (key TEXT PRIMARY KEY, ticket TEXT NOT NULL, kind TEXT NOT NULL, round INTEGER,
    body TEXT NOT NULL, at INTEGER NOT NULL, change INTEGER NOT NULL DEFAULT 0);
CREATE TABLE runs (id TEXT PRIMARY KEY, ticket TEXT NOT NULL, job TEXT NOT NULL, lane TEXT,
    state TEXT NOT NULL, claim_until INTEGER, started INTEGER NOT NULL, ended INTEGER, owner TEXT, change INTEGER NOT NULL DEFAULT 0, model TEXT, account TEXT, cost REAL, tokens INTEGER, repo_commit TEXT, ci_minutes REAL, ci_cost REAL, end_reason TEXT, epoch INTEGER NOT NULL DEFAULT 0, runbook_hash TEXT, job_pid INTEGER, job_started TEXT);
CREATE TABLE steps (run TEXT NOT NULL, id TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    output TEXT, at INTEGER NOT NULL, change INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (run, id));
CREATE TABLE events (key TEXT PRIMARY KEY, source TEXT NOT NULL, type TEXT NOT NULL, ticket TEXT,
    payload TEXT NOT NULL DEFAULT '{}', at INTEGER NOT NULL, handled INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER);
CREATE TABLE intake (name TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE outcomes (id TEXT PRIMARY KEY, ord INTEGER NOT NULL, created INTEGER NOT NULL, change INTEGER NOT NULL DEFAULT 0);
CREATE TABLE lines (outcome TEXT NOT NULL, line INTEGER NOT NULL, text TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','met','not met')), value TEXT, evidence TEXT, run TEXT, at INTEGER, change INTEGER NOT NULL DEFAULT 0, detail TEXT,
    PRIMARY KEY (outcome, line));
CREATE TABLE blobs (hash TEXT PRIMARY KEY, type TEXT NOT NULL, data BLOB NOT NULL, at INTEGER NOT NULL);
CREATE TABLE run_inputs (run TEXT NOT NULL, step TEXT NOT NULL, role TEXT NOT NULL, hash TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE lessons (id TEXT PRIMARY KEY, text TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'all',
    status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','kept','retired')), runs TEXT NOT NULL DEFAULT '[]', at INTEGER NOT NULL, change INTEGER NOT NULL DEFAULT 0);
CREATE TABLE lesson_status (lesson TEXT NOT NULL, status TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE alarms (key TEXT PRIMARY KEY, ticket TEXT, text TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 1,
    first INTEGER NOT NULL, last INTEGER NOT NULL, change INTEGER NOT NULL DEFAULT 0);
CREATE TABLE account_usage (key TEXT PRIMARY KEY, account TEXT NOT NULL, amount REAL NOT NULL, at INTEGER NOT NULL);
CREATE TABLE account_state (account TEXT PRIMARY KEY, exhausted_until INTEGER);
CREATE INDEX entries_ticket ON entries(ticket, kind);
CREATE INDEX runs_state ON runs(state, claim_until);
CREATE INDEX runs_ticket ON runs(ticket);
CREATE INDEX events_handled ON events(handled, at);
CREATE INDEX tickets_rank ON tickets(rank DESC, id);
CREATE UNIQUE INDEX runs_one_open ON runs(ticket) WHERE state IN ('running','waiting','interrupted','cancelling');
CREATE INDEX steps_state ON steps(state);
CREATE INDEX steps_at ON steps(at);
CREATE INDEX entries_kind ON entries(kind, ticket);
CREATE INDEX tickets_parent ON tickets(parent);
CREATE INDEX tickets_updated ON tickets(updated);
CREATE INDEX tickets_change ON tickets(change);
CREATE INDEX runs_change ON runs(change);
CREATE INDEX run_inputs_run ON run_inputs(run);
CREATE INDEX lesson_status_lesson ON lesson_status(lesson);
CREATE INDEX alarms_ticket ON alarms(ticket);
CREATE INDEX steps_change ON steps(change);
CREATE INDEX entries_change ON entries(change);
CREATE INDEX outcomes_change ON outcomes(change);
CREATE INDEX lines_change ON lines(change);
CREATE INDEX alarms_change ON alarms(change);
CREATE INDEX lessons_change ON lessons(change);
CREATE TRIGGER runs_end_once BEFORE UPDATE OF state ON runs
    WHEN OLD.state IN ('done','failed','cancelled','superseded') AND NEW.state IS NOT OLD.state
    BEGIN SELECT RAISE(ABORT, 'a run ends once'); END;
CREATE TRIGGER events_append_only BEFORE UPDATE ON events
    WHEN NEW.key IS NOT OLD.key OR NEW.source IS NOT OLD.source OR NEW.type IS NOT OLD.type OR NEW.ticket IS NOT OLD.ticket
      OR NEW.payload IS NOT OLD.payload OR NEW.at IS NOT OLD.at
    BEGIN SELECT RAISE(ABORT, 'events are append only'); END;
CREATE TRIGGER events_never_deleted BEFORE DELETE ON events
    BEGIN SELECT RAISE(ABORT, 'events are append only'); END;
CREATE TRIGGER tickets_change_insert AFTER INSERT ON tickets  BEGIN
      UPDATE meta SET value=value+1 WHERE key='change';
      UPDATE tickets SET change=(SELECT value FROM meta WHERE key='change') WHERE rowid=NEW.rowid; END;
CREATE TRIGGER tickets_change_update AFTER UPDATE ON tickets WHEN NEW.change IS OLD.change BEGIN
      UPDATE meta SET value=value+1 WHERE key='change';
      UPDATE tickets SET change=(SELECT value FROM meta WHERE key='change') WHERE rowid=NEW.rowid; END;
CREATE TRIGGER runs_change_insert AFTER INSERT ON runs  BEGIN
      UPDATE meta SET value=value+1 WHERE key='change';
      UPDATE runs SET change=(SELECT value FROM meta WHERE key='change') WHERE rowid=NEW.rowid; END;
CREATE TRIGGER runs_change_update AFTER UPDATE ON runs WHEN NEW.change IS OLD.change BEGIN
      UPDATE meta SET value=value+1 WHERE key='change';
      UPDATE runs SET change=(SELECT value FROM meta WHERE key='change') WHERE rowid=NEW.rowid; END;
CREATE TRIGGER lesson_status_new AFTER INSERT ON lessons BEGIN
    INSERT INTO lesson_status (lesson, status, at) VALUES (NEW.id, NEW.status, NEW.at); END;
CREATE TRIGGER lesson_status_change AFTER UPDATE OF status ON lessons WHEN NEW.status IS NOT OLD.status BEGIN
    INSERT INTO lesson_status (lesson, status, at) VALUES (NEW.id, NEW.status, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)); END;
CREATE TRIGGER steps_change_insert AFTER INSERT ON steps  BEGIN
      UPDATE meta SET value=value+1 WHERE key='change';
      UPDATE steps SET change=(SELECT value FROM meta WHERE key='change') WHERE rowid=NEW.rowid; END;
CREATE TRIGGER steps_change_update AFTER UPDATE ON steps WHEN NEW.change IS OLD.change BEGIN
      UPDATE meta SET value=value+1 WHERE key='change';
      UPDATE steps SET change=(SELECT value FROM meta WHERE key='change') WHERE rowid=NEW.rowid; END;
CREATE TRIGGER entries_change_insert AFTER INSERT ON entries  BEGIN
      UPDATE meta SET value=value+1 WHERE key='change';
      UPDATE entries SET change=(SELECT value FROM meta WHERE key='change') WHERE rowid=NEW.rowid; END;
CREATE TRIGGER entries_change_update AFTER UPDATE ON entries WHEN NEW.change IS OLD.change BEGIN
      UPDATE meta SET value=value+1 WHERE key='change';
      UPDATE entries SET change=(SELECT value FROM meta WHERE key='change') WHERE rowid=NEW.rowid; END;
CREATE TRIGGER outcomes_change_insert AFTER INSERT ON outcomes  BEGIN
      UPDATE meta SET value=value+1 WHERE key='change';
      UPDATE outcomes SET change=(SELECT value FROM meta WHERE key='change') WHERE rowid=NEW.rowid; END;
CREATE TRIGGER outcomes_change_update AFTER UPDATE ON outcomes WHEN NEW.change IS OLD.change BEGIN
      UPDATE meta SET value=value+1 WHERE key='change';
      UPDATE outcomes SET change=(SELECT value FROM meta WHERE key='change') WHERE rowid=NEW.rowid; END;
CREATE TRIGGER lines_change_insert AFTER INSERT ON lines  BEGIN
      UPDATE meta SET value=value+1 WHERE key='change';
      UPDATE lines SET change=(SELECT value FROM meta WHERE key='change') WHERE rowid=NEW.rowid; END;
CREATE TRIGGER lines_change_update AFTER UPDATE ON lines WHEN NEW.change IS OLD.change BEGIN
      UPDATE meta SET value=value+1 WHERE key='change';
      UPDATE lines SET change=(SELECT value FROM meta WHERE key='change') WHERE rowid=NEW.rowid; END;
CREATE TRIGGER steps_run_open BEFORE INSERT ON steps
    WHEN EXISTS (SELECT 1 FROM runs WHERE id=NEW.run AND state IN ('done','failed','cancelled','superseded'))
    BEGIN SELECT RAISE(ABORT, 'a step is written only while its run is open'); END;
CREATE TRIGGER steps_done_final BEFORE UPDATE OF state ON steps
    WHEN OLD.state='done' AND NEW.state NOT IN ('done','redo')
    BEGIN SELECT RAISE(ABORT, 'a done step is final'); END;
CREATE TRIGGER steps_run_open_update BEFORE UPDATE ON steps
    WHEN EXISTS (SELECT 1 FROM runs WHERE id=NEW.run AND state IN ('done','failed','cancelled','superseded'))
    BEGIN SELECT RAISE(ABORT, 'a step is written only while its run is open'); END;
CREATE TRIGGER alarms_change_insert AFTER INSERT ON alarms BEGIN
    UPDATE meta SET value=value+1 WHERE key='change';
    UPDATE alarms SET change=(SELECT value FROM meta WHERE key='change') WHERE rowid=NEW.rowid; END;
CREATE TRIGGER alarms_change_update AFTER UPDATE ON alarms WHEN NEW.change IS OLD.change BEGIN
    UPDATE meta SET value=value+1 WHERE key='change';
    UPDATE alarms SET change=(SELECT value FROM meta WHERE key='change') WHERE rowid=NEW.rowid; END;
CREATE TRIGGER lessons_change_insert AFTER INSERT ON lessons BEGIN
    UPDATE meta SET value=value+1 WHERE key='change';
    UPDATE lessons SET change=(SELECT value FROM meta WHERE key='change') WHERE rowid=NEW.rowid; END;
CREATE TRIGGER lessons_change_update AFTER UPDATE ON lessons WHEN NEW.change IS OLD.change BEGIN
    UPDATE meta SET value=value+1 WHERE key='change';
    UPDATE lessons SET change=(SELECT value FROM meta WHERE key='change') WHERE rowid=NEW.rowid; END;
CREATE TRIGGER runs_state_known BEFORE INSERT ON runs
    WHEN NEW.state NOT IN ('running','waiting','interrupted','cancelling','done','failed','cancelled','superseded','paused')
    BEGIN SELECT RAISE(ABORT, 'a run state is not known'); END;
CREATE TRIGGER runs_state_known_update BEFORE UPDATE OF state ON runs
    WHEN NEW.state NOT IN ('running','waiting','interrupted','cancelling','done','failed','cancelled','superseded','paused')
    BEGIN SELECT RAISE(ABORT, 'a run state is not known'); END;
CREATE TRIGGER steps_state_known BEFORE INSERT ON steps
    WHEN NEW.state NOT IN ('running','waiting','done','failed','redo','interrupted')
    BEGIN SELECT RAISE(ABORT, 'a step state is not known'); END;
CREATE TRIGGER steps_state_known_update BEFORE UPDATE OF state ON steps
    WHEN NEW.state NOT IN ('running','waiting','done','failed','redo','interrupted')
    BEGIN SELECT RAISE(ABORT, 'a step state is not known'); END;
CREATE TRIGGER tickets_intent_known BEFORE INSERT ON tickets
    WHEN NEW.intent NOT IN ('open','held','closed','cancelled')
    BEGIN SELECT RAISE(ABORT, 'a ticket intent is not known'); END;
CREATE TRIGGER tickets_intent_known_update BEFORE UPDATE OF intent ON tickets
    WHEN NEW.intent NOT IN ('open','held','closed','cancelled')
    BEGIN SELECT RAISE(ABORT, 'a ticket intent is not known'); END;
CREATE TRIGGER entries_kind_known BEFORE INSERT ON entries
    WHEN NEW.kind NOT IN ('question','answer','finding','proof','stage','note','instruction','reply','plan','made','withdrawn','released','ticked','cutover','ci')
    BEGIN SELECT RAISE(ABORT, 'an entry kind is not known'); END;
CREATE TRIGGER entries_decision_kept BEFORE UPDATE ON entries
    WHEN OLD.kind IN ('question','answer') AND (NEW.key IS NOT OLD.key OR NEW.ticket IS NOT OLD.ticket OR NEW.kind IS NOT OLD.kind
      OR NEW.round IS NOT OLD.round OR NEW.body IS NOT OLD.body OR NEW.at IS NOT OLD.at)
    BEGIN SELECT RAISE(ABORT, 'a question and an answer are never changed'); END;
CREATE TRIGGER entries_decision_never_deleted BEFORE DELETE ON entries
    WHEN OLD.kind IN ('question','answer')
    BEGIN SELECT RAISE(ABORT, 'a question and an answer are never deleted'); END;
INSERT INTO meta VALUES ('version','33'), ('change','0'), ('detailBackfill','1');`);
  raw.exec(sql);
  raw.close();
}
