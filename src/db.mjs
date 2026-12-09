// The work database: 13 tables (tickets, entries, runs, steps, events, outcomes, blobs, run_inputs, lessons, lesson_status, lines, alarms, meta) and account_usage and account_state (the account pool) and a small intake key-value table (read and written only through db.kv, db.kvKeys and db.kvDelete), SQLite in WAL mode.
// Every write takes a unique key, so a retried write changes nothing.
// The schema moves forward by numbered migrations; meta holds the version a database is at.
import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdirSync, existsSync, writeFileSync, appendFileSync, statSync, openSync, readSync, closeSync, watch, readdirSync, rmSync, renameSync, copyFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { assertValid, validate, SCHEMAS } from './schema.mjs';
import { stageOf, stageFacts, openQuestionRows, doneWhen, OPEN_RUN } from './stage.mjs';
import { DEFAULT_POLICY } from './policy.mjs';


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
  // 12: the tracker's own update time of a ticket (seen), so an older update never overwrites a newer one; indexes for
  // the queries each tick and the live stream run (waiting steps, entries by kind, children, recent changes).
  `ALTER TABLE tickets ADD COLUMN seen TEXT;
  CREATE INDEX IF NOT EXISTS steps_state ON steps(state);
  CREATE INDEX IF NOT EXISTS steps_at ON steps(at);
  CREATE INDEX IF NOT EXISTS entries_kind ON entries(kind, ticket);
  CREATE INDEX IF NOT EXISTS tickets_parent ON tickets(parent);
  CREATE INDEX IF NOT EXISTS tickets_updated ON tickets(updated);`,
  // 13: an outcome's Done-when lines. The text comes from the tracker; state, value, evidence and the judging run
  // come from the review. A state outside open, met and not met is refused.
  `CREATE TABLE IF NOT EXISTS lines (outcome TEXT NOT NULL, line INTEGER NOT NULL, text TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','met','not met')), value TEXT, evidence TEXT, run TEXT, at INTEGER,
    PRIMARY KEY (outcome, line));`,
  // 14: a change counter on tickets and runs, so a list returns only the rows changed after a counter (?since=).
  // Each insert or update of a row takes the next number of one counter in meta. Rows from before keep 0.
  `ALTER TABLE tickets ADD COLUMN change INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE runs ADD COLUMN change INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX IF NOT EXISTS tickets_change ON tickets(change);
  CREATE INDEX IF NOT EXISTS runs_change ON runs(change);
  INSERT OR IGNORE INTO meta (key,value) VALUES ('change','0');
  ${['tickets', 'runs'].flatMap(t => [['insert', 'INSERT', ''], ['update', 'UPDATE', 'WHEN NEW.change IS OLD.change']].map(([n, on, when]) =>
    `CREATE TRIGGER IF NOT EXISTS ${t}_change_${n} AFTER ${on} ON ${t} ${when} BEGIN
      UPDATE meta SET value=value+1 WHERE key='change';
      UPDATE ${t} SET change=(SELECT value FROM meta WHERE key='change') WHERE rowid=NEW.rowid; END;`)).join('\n  ')}`,
  // 15: the run record. Each run's model, account, cost, tokens and the repository commit it started from; each input
  // (runbook, rules, brief) by the hash of its content, a new row only when the content changed; blobs hold each
  // content once (the same table as a question's attachments). Existing runs keep their rows, with the new facts empty.
  `CREATE TABLE IF NOT EXISTS blobs (hash TEXT PRIMARY KEY, type TEXT NOT NULL, data BLOB NOT NULL, at INTEGER NOT NULL);
  ALTER TABLE runs ADD COLUMN model TEXT;
  ALTER TABLE runs ADD COLUMN account TEXT;
  ALTER TABLE runs ADD COLUMN cost REAL;
  ALTER TABLE runs ADD COLUMN tokens INTEGER;
  ALTER TABLE runs ADD COLUMN repo_commit TEXT;
  CREATE TABLE IF NOT EXISTS run_inputs (run TEXT NOT NULL, step TEXT NOT NULL, role TEXT NOT NULL, hash TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS run_inputs_run ON run_inputs(run);`,
  // 16: lessons. One row per lesson text (its id is a hash of the text); scope is all, repo:<name> or board:<name>;
  // the kernel refuses any status but proposed, kept and retired. runs: the runs (or files) it came from.
  `CREATE TABLE IF NOT EXISTS lessons (id TEXT PRIMARY KEY, text TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'all',
    status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','kept','retired')), runs TEXT NOT NULL DEFAULT '[]', at INTEGER NOT NULL);`,
  // 17: a ticket's priority from the tracker: 0 none, 1 urgent, 2 high, 3 normal, 4 low. Every ticket from before has none.
  `ALTER TABLE tickets ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;`,
  // 18: each lesson's status changes, written by the kernel on every insert and status change. A lesson stored
  // before this keeps its current status as its one change.
  `CREATE TABLE IF NOT EXISTS lesson_status (lesson TEXT NOT NULL, status TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS lesson_status_lesson ON lesson_status(lesson);
  INSERT INTO lesson_status (lesson, status, at) SELECT id, status, at FROM lessons;
  CREATE TRIGGER IF NOT EXISTS lesson_status_new AFTER INSERT ON lessons BEGIN
    INSERT INTO lesson_status (lesson, status, at) VALUES (NEW.id, NEW.status, NEW.at); END;
  CREATE TRIGGER IF NOT EXISTS lesson_status_change AFTER UPDATE OF status ON lessons WHEN NEW.status IS NOT OLD.status BEGIN
    INSERT INTO lesson_status (lesson, status, at) VALUES (NEW.id, NEW.status, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)); END;`,
  // 19: the CI a run's pull requests used: minutes of their finished workflow runs, and the spend. Old runs keep none.
  `ALTER TABLE runs ADD COLUMN ci_minutes REAL;
  ALTER TABLE runs ADD COLUMN ci_cost REAL;`,
  // 20: alarms. Each engine fault is one row by its key: the ticket it is about (or none), its latest text, how many
  // times it came, and when it came first and last. A repeat counts up and writes no new row.
  `CREATE TABLE IF NOT EXISTS alarms (key TEXT PRIMARY KEY, ticket TEXT, text TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 1,
    first INTEGER NOT NULL, last INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS alarms_ticket ON alarms(ticket);`,
  // 21: why a run ended, as a field of the run: 'withdrawn' (cancelled because other work ranks ahead, not stopped) or
  // 'keep_open' (a review that wrote more work or asked). It is written in the same statement as the move to the
  // state. Runs from before get it from the step outputs and entries that held it.
  `ALTER TABLE runs ADD COLUMN end_reason TEXT;
  UPDATE runs SET end_reason='keep_open' WHERE EXISTS (SELECT 1 FROM steps s WHERE s.run=runs.id AND json_valid(s.output) AND json_extract(s.output,'$.keepOpen')=1);
  UPDATE runs SET end_reason='withdrawn' WHERE EXISTS (SELECT 1 FROM entries e WHERE e.ticket=runs.ticket AND e.key='withdrawn:' || runs.id);`,
  // 22: the one change counter (14) also numbers steps, entries, outcomes and Done-when lines, so the live stream
  // can name every event by its change number and replay from one. Rows from before keep 0.
  `${['steps', 'entries', 'outcomes', 'lines'].map(t => `ALTER TABLE ${t} ADD COLUMN change INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX IF NOT EXISTS ${t}_change ON ${t}(change);`).join('\n  ')}
  ${['steps', 'entries', 'outcomes', 'lines'].flatMap(t => [['insert', 'INSERT', ''], ['update', 'UPDATE', 'WHEN NEW.change IS OLD.change']].map(([n, on, when]) =>
    `CREATE TRIGGER IF NOT EXISTS ${t}_change_${n} AFTER ${on} ON ${t} ${when} BEGIN
      UPDATE meta SET value=value+1 WHERE key='change';
      UPDATE ${t} SET change=(SELECT value FROM meta WHERE key='change') WHERE rowid=NEW.rowid; END;`)).join('\n  ')}`,
  // 23: a run's claim epoch. Each takeover (a claim, or a move to running from another state) adds one; a job renews its
  // claim only at the epoch it started under, so a job that lost its run finds out and stops.
  `ALTER TABLE runs ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0;`,
  // 24: an event that fails is tried again later, not dropped: how many tries it has had, and when the next is due.
  `ALTER TABLE events ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE events ADD COLUMN retry_at INTEGER;`,
  // 25: a step is written only while its run is open, and a done step is final (it may only be written done again,
  // or sent back to redo by a redo). A stale writer cannot run a finished step again or write into an ended run.
  `CREATE TRIGGER IF NOT EXISTS steps_run_open BEFORE INSERT ON steps
    WHEN EXISTS (SELECT 1 FROM runs WHERE id=NEW.run AND state IN ('done','failed','cancelled','superseded'))
    BEGIN SELECT RAISE(ABORT, 'a step is written only while its run is open'); END;
  CREATE TRIGGER IF NOT EXISTS steps_done_final BEFORE UPDATE OF state ON steps
    WHEN OLD.state='done' AND NEW.state NOT IN ('done','redo')
    BEGIN SELECT RAISE(ABORT, 'a done step is final'); END;
  CREATE TRIGGER IF NOT EXISTS steps_run_open_update BEFORE UPDATE ON steps
    WHEN EXISTS (SELECT 1 FROM runs WHERE id=NEW.run AND state IN ('done','failed','cancelled','superseded'))
    BEGIN SELECT RAISE(ABORT, 'a step is written only while its run is open'); END;`,
  // 26: the account pool's two tables, which the accounts adapter used to create itself.
  `CREATE TABLE IF NOT EXISTS account_usage (key TEXT PRIMARY KEY, account TEXT NOT NULL, amount REAL NOT NULL, at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS account_state (account TEXT PRIMARY KEY, exhausted_until INTEGER);`,
  // 27: a run owns the runbook it started with: the hash of its JSON (the text is a blob), so a resume after a runbook
  // edit runs the same steps. A run from before this has none and reads the live runbook.
  `ALTER TABLE runs ADD COLUMN runbook_hash TEXT;`,
  // 28: alarms carry the change counter too, so the stream can name an alarm by its change number.
  `ALTER TABLE alarms ADD COLUMN change INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX IF NOT EXISTS alarms_change ON alarms(change);
  CREATE TRIGGER IF NOT EXISTS alarms_change_insert AFTER INSERT ON alarms BEGIN
    UPDATE meta SET value=value+1 WHERE key='change';
    UPDATE alarms SET change=(SELECT value FROM meta WHERE key='change') WHERE rowid=NEW.rowid; END;
  CREATE TRIGGER IF NOT EXISTS alarms_change_update AFTER UPDATE ON alarms WHEN NEW.change IS OLD.change BEGIN
    UPDATE meta SET value=value+1 WHERE key='change';
    UPDATE alarms SET change=(SELECT value FROM meta WHERE key='change') WHERE rowid=NEW.rowid; END;`,
  // 29: lessons carry the change counter too, so the stream can send a proposed or changed lesson.
  `ALTER TABLE lessons ADD COLUMN change INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX IF NOT EXISTS lessons_change ON lessons(change);
  CREATE TRIGGER IF NOT EXISTS lessons_change_insert AFTER INSERT ON lessons BEGIN
    UPDATE meta SET value=value+1 WHERE key='change';
    UPDATE lessons SET change=(SELECT value FROM meta WHERE key='change') WHERE rowid=NEW.rowid; END;
  CREATE TRIGGER IF NOT EXISTS lessons_change_update AFTER UPDATE ON lessons WHEN NEW.change IS OLD.change BEGIN
    UPDATE meta SET value=value+1 WHERE key='change';
    UPDATE lessons SET change=(SELECT value FROM meta WHERE key='change') WHERE rowid=NEW.rowid; END;`,
  // 30: the job process that holds a run: its pid and its start time, so a takeover can stop the old job's group.
  `ALTER TABLE runs ADD COLUMN job_pid INTEGER;
  ALTER TABLE runs ADD COLUMN job_started TEXT;`,
  // 31: the kernel refuses a state, an intent or an entry kind it does not know (a typo no longer escapes every list; entry kinds are checked by the write verb, see 32),
  // and a question or an answer, the typed decision record, is never changed or deleted once written.
  `CREATE TRIGGER IF NOT EXISTS runs_state_known BEFORE INSERT ON runs
    WHEN NEW.state NOT IN ('running','waiting','interrupted','cancelling','done','failed','cancelled','superseded','paused')
    BEGIN SELECT RAISE(ABORT, 'a run state is not known'); END;
  CREATE TRIGGER IF NOT EXISTS runs_state_known_update BEFORE UPDATE OF state ON runs
    WHEN NEW.state NOT IN ('running','waiting','interrupted','cancelling','done','failed','cancelled','superseded','paused')
    BEGIN SELECT RAISE(ABORT, 'a run state is not known'); END;
  CREATE TRIGGER IF NOT EXISTS steps_state_known BEFORE INSERT ON steps
    WHEN NEW.state NOT IN ('running','waiting','done','failed','redo','interrupted')
    BEGIN SELECT RAISE(ABORT, 'a step state is not known'); END;
  CREATE TRIGGER IF NOT EXISTS steps_state_known_update BEFORE UPDATE OF state ON steps
    WHEN NEW.state NOT IN ('running','waiting','done','failed','redo','interrupted')
    BEGIN SELECT RAISE(ABORT, 'a step state is not known'); END;
  CREATE TRIGGER IF NOT EXISTS tickets_intent_known BEFORE INSERT ON tickets
    WHEN NEW.intent NOT IN ('open','held','closed','cancelled')
    BEGIN SELECT RAISE(ABORT, 'a ticket intent is not known'); END;
  CREATE TRIGGER IF NOT EXISTS tickets_intent_known_update BEFORE UPDATE OF intent ON tickets
    WHEN NEW.intent NOT IN ('open','held','closed','cancelled')
    BEGIN SELECT RAISE(ABORT, 'a ticket intent is not known'); END;
  CREATE TRIGGER IF NOT EXISTS entries_decision_kept BEFORE UPDATE ON entries
    WHEN OLD.kind IN ('question','answer') AND (NEW.key IS NOT OLD.key OR NEW.ticket IS NOT OLD.ticket OR NEW.kind IS NOT OLD.kind
      OR NEW.round IS NOT OLD.round OR NEW.body IS NOT OLD.body OR NEW.at IS NOT OLD.at)
    BEGIN SELECT RAISE(ABORT, 'a question and an answer are never changed'); END;
  CREATE TRIGGER IF NOT EXISTS entries_decision_never_deleted BEFORE DELETE ON entries
    WHEN OLD.kind IN ('question','answer')
    BEGIN SELECT RAISE(ABORT, 'a question and an answer are never deleted'); END;`,
  // 32: the entry kinds have one list, the $defs of schemas/entry.json, checked with each body by the write verb; the
  // trigger that held a second copy of the list is gone.
  `DROP TRIGGER IF EXISTS entries_kind_known;`,
  // 33: the tracker's label names, stored with the ticket for the run package.
  `ALTER TABLE tickets ADD COLUMN labels TEXT NOT NULL DEFAULT '[]';`,
  // 34: no code writes the run state paused any more: an old paused run ends as superseded (it never resumed), and the kernel no longer knows the state.
  `UPDATE runs SET state='superseded' WHERE state='paused';
  DROP TRIGGER IF EXISTS runs_state_known;
  DROP TRIGGER IF EXISTS runs_state_known_update;
  CREATE TRIGGER runs_state_known BEFORE INSERT ON runs
    WHEN NEW.state NOT IN ('running','waiting','interrupted','cancelling','done','failed','cancelled','superseded')
    BEGIN SELECT RAISE(ABORT, 'a run state is not known'); END;
  CREATE TRIGGER runs_state_known_update BEFORE UPDATE OF state ON runs
    WHEN NEW.state NOT IN ('running','waiting','interrupted','cancelling','done','failed','cancelled','superseded')
    BEGIN SELECT RAISE(ABORT, 'a run state is not known'); END;`,
  // 35: the wake question of a waiting run (an event of its ticket since a time) reads this index, not the whole events table.
  `CREATE INDEX IF NOT EXISTS events_ticket_at ON events(ticket, at, type);`,
  // 36: the run's pull request is one recorded fact (meta pr:<run>); a run that has not ended gets it from the step output that held the URL.
  `INSERT OR IGNORE INTO meta (key,value) SELECT 'pr:'||run, CAST(substr(u, instr(u,'/pull/')+6) AS INTEGER)
    FROM (SELECT run, json_extract(output, CASE json_type(output) WHEN 'text' THEN '$' ELSE '$.url' END) u FROM steps WHERE run IN (SELECT id FROM runs WHERE ended IS NULL))
    WHERE u LIKE 'http%/pull/%' GROUP BY run;`,
  // 37: a heartbeat only moves claim_until, which nothing shows: it is no change for the stream (a claim, a takeover or any other run update still is).
  `DROP TRIGGER IF EXISTS runs_change_update;
  CREATE TRIGGER runs_change_update AFTER UPDATE ON runs
    WHEN NEW.change IS OLD.change AND NOT (NEW.claim_until IS NOT OLD.claim_until AND NEW.state IS OLD.state AND NEW.owner IS OLD.owner AND NEW.epoch IS OLD.epoch AND NEW.ended IS OLD.ended) BEGIN
      UPDATE meta SET value=value+1 WHERE key='change';
      UPDATE runs SET change=(SELECT value FROM meta WHERE key='change') WHERE rowid=NEW.rowid; END;`,
];
export const SCHEMA_VERSION = MIGRATIONS.length;

// Snapshots: the work database holds the only copy of the decision records, so a copy (VACUUM INTO) is kept beside it
// in <db>.snapshots/. One is taken before a migration climb and on a timer (see bin/of.mjs). With snapshots.copyTo set,
// the timer also copies them to that folder, which the same prune rule keeps.
const KEEP = 5, KEEP_DAYS = 7, DAY = 86_400_000;
const snapDir = path => `${path}.snapshots`;
const copiesIn = dir => { try { return readdirSync(dir).filter(f => /^\d+-v\d+\.db$/.test(f)).sort().reverse().map(f => join(dir, f)); } catch { return []; } };
export const snapshots = path => copiesIn(snapDir(path));
function snapshot(db, path, version, at = Date.now()) {
  const dir = snapDir(path);
  mkdirSync(dir, { recursive: true });
  const name = `${String(at).padStart(15, '0')}-v${version}.db`;
  const tmp = join(dir, `${name}.part`);
  const drop = () => { rmSync(tmp, { force: true }); rmSync(`${tmp}-journal`, { force: true }); };
  drop();
  // A copy that fails (a full disk) must not keep the last free space with its half file.
  try { db.exec(`VACUUM INTO '${tmp.replaceAll("'", "''")}'`); } catch (e) { drop(); throw e; }
  renameSync(tmp, join(dir, name));
  return join(dir, name);
}
// What a folder of copies keeps: the newest KEEP, the newest pre-migration copy (one from an older schema version) and
// the newest copy of each of the last KEEP_DAYS days; a half copy that a kill left behind goes too.
function prune(dir, now = Date.now()) {
  const files = copiesIn(dir), at = f => Number(basename(f).split('-')[0]), days = new Set();
  const keep = new Set([...files.slice(0, KEEP), files.find(f => Number(/-v(\d+)\.db$/.exec(f)[1]) < SCHEMA_VERSION)]);
  for (const f of files) { const d = Math.floor(now / DAY) - Math.floor(at(f) / DAY); if (d < KEEP_DAYS && !days.has(d)) { days.add(d); keep.add(f); } }
  for (const f of files) if (!keep.has(f)) rmSync(f, { force: true });
  try { for (const f of readdirSync(dir)) if (f.includes('.part')) rmSync(join(dir, f), { force: true }); } catch { /* no folder yet */ }
}
// The copies beside the database that the other folder lacks go there; a failure leaves the copies beside the database as they are.
function mirror(path, dir) {
  mkdirSync(dir, { recursive: true });
  for (const f of snapshots(path)) { const to = join(dir, basename(f)); if (!existsSync(to)) { copyFileSync(f, `${to}.part`); renameSync(`${to}.part`, to); } }
  prune(dir);
}
// A database that is not whole is never replaced by a fresh one: the engine refuses to start and names the newest copy.
function refuse(path, why) {
  const newest = snapshots(path)[0];
  throw new Error(`the work database ${path} ${why}; ${newest ? `restore the newest snapshot: stop the engine, then copy ${newest} to ${path} and delete ${path}-wal and ${path}-shm` : 'no snapshot exists'}`);
}
function checkWhole(db, path, existed) {
  if (existed) {
    let r;
    try { r = db.prepare('PRAGMA quick_check').all().map(x => Object.values(x)[0]); } catch (e) { refuse(path, `cannot be read (${e.message})`); }
    if (r.length !== 1 || r[0] !== 'ok') refuse(path, `failed its integrity check (${r.slice(0, 3).join('; ')})`);
  } else if (snapshots(path).length) refuse(path, 'is missing but snapshots of it exist');
}

function migrate(db, path) {
  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const at = () => Number(db.prepare(`SELECT value FROM meta WHERE key='version'`).get()?.value ?? 0);
  if (at() > SCHEMA_VERSION) throw new Error(`database schema ${at()} is newer than this engine (${SCHEMA_VERSION})`);
  if (at() === SCHEMA_VERSION) return;
  // A copy before the climb, so a bad step can be undone by a restore. A climb that fails drops its copy and prunes nothing,
  // so a boot that fails again and again never rotates the good copies away.
  const copy = path && at() > 0 ? snapshot(db, path, at()) : null;
  // One write lock for the whole climb, so two processes opening at once never apply a step twice.
  db.exec('BEGIN IMMEDIATE');
  try {
    for (let v = at(); v < SCHEMA_VERSION; v++) db.exec(MIGRATIONS[v]);
    db.prepare(`INSERT INTO meta (key,value) VALUES ('version',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
      .run(String(SCHEMA_VERSION));
    db.exec('COMMIT');
  } catch (e) { try { db.exec('ROLLBACK'); } catch { /* SQLite already rolled back (full disk, IO error) */ } if (copy) rmSync(copy, { force: true }); throw e; }
  if (copy) prune(snapDir(path));
}

const WAKES = new Set(['event', 'run', 'ticket']); // the kinds that wake the controller across processes

export function open(path = ':memory:', { now = () => Date.now(), copyTo = null } = {}) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const existed = path !== ':memory:' && existsSync(path) && statSync(path).size > 0;
  let db;
  try { db = new DatabaseSync(path); } catch (e) { if (path !== ':memory:') refuse(path, `cannot be opened (${e.message})`); throw e; }
  let lessonRules = { privateWords: [], min: 12, max: 300 };
  db.exec('PRAGMA busy_timeout=5000'); // first: switching to WAL takes a lock, and two processes opening at once must wait for it
  try {
    if (path !== ':memory:') { checkWhole(db, path, existed); db.exec('PRAGMA journal_mode=WAL'); }
    migrate(db, path !== ':memory:' ? path : null);
  } catch (e) { try { db.close(); } catch {} throw e; }
  // Prepared statements are reused: plan() asks thousands of small questions per pass.
  const cache = new Map();
  const st = sql => {
    let p = cache.get(sql);
    if (!p) { if (cache.size > 500) cache.clear(); cache.set(sql, p = db.prepare(sql)); }
    return p;
  };
  // Rows are fresh objects from SQLite, so they are filled in place; most tickets have no blockers.
  const row = r => {
    if (r) { r.blockers = r.blockers === '[]' ? [] : r.blockers ? JSON.parse(r.blockers) : undefined; if (r.labels) r.labels = JSON.parse(r.labels); }
    return r;
  };

  let depth = 0;
  // 'event' fires on each new event, so the controller wakes at once; 'change' fires on each committed write to
  // tickets, runs, steps or entries (its kind), so the app stream pushes it. A write inside a transaction is published
  // when the transaction commits, and never when it rolls back.
  // Across processes: a process that does not listen (a job, the command line) touches the wake file beside the
  // database on each committed write; the listening process (the engine) watches it, wakes the controller and reads
  // the stream again. The engine never touches it, so its own writes do not wake it twice.
  const bus = new EventEmitter();
  const wakeFile = path === ':memory:' ? null : `${path}.wake`;
  let watcher = null;
  // The wake file is a log of kinds, one per line, so the listener wakes the controller only for what it plans from
  // (an event, a run or a ticket) and not for every step or entry a busy job writes. It reads from a stored offset,
  // so a notification that merges two writes loses neither kind.
  const touch = kind => { if (wakeFile && !watcher) try { appendFileSync(wakeFile, `${kind}\n`); } catch {} };
  const listen = () => {
    if (!wakeFile || watcher) return;
    writeFileSync(wakeFile, '');
    let at = 0;
    watcher = watch(wakeFile, () => {
      let text = '';
      try {
        const size = statSync(wakeFile).size;
        if (size < at) at = 0; // the file was made shorter
        const buf = Buffer.alloc(size - at);
        const fd = openSync(wakeFile, 'r');
        try { readSync(fd, buf, 0, buf.length, at); } finally { closeSync(fd); }
        at = size; text = buf.toString('utf8');
        if (size > 65536) { writeFileSync(wakeFile, ''); at = 0; } // a lost line is covered by the controller's own loop
      } catch { text = 'event\n'; } // unreadable: wake for everything
      const kinds = text.split('\n').filter(Boolean);
      if (kinds.some(k => WAKES.has(k))) bus.emit('event');
      for (const k of new Set(kinds)) bus.emit('change', k);
    });
    watcher.unref();
  };
  let held = [];
  const changed = kind => (depth ? held.push(kind) : (bus.emit('change', kind), touch(kind)));
  const api = {
    snapshot: () => { if (path === ':memory:') return null; const copy = snapshot(db, path, SCHEMA_VERSION); prune(snapDir(path)); if (copyTo) mirror(path, copyTo); return copy; },
    on: (name, fn) => { listen(); return bus.on(name, fn); },
    off: (name, fn) => bus.off(name, fn),
    wake: () => bus.emit('event'), // wake the controller with no new event (work done beside the tick)
    now,
    // One transaction; a tx inside a tx is a savepoint of the outer one: an inner error that the caller catches
    // undoes the inner writes only.
    tx(fn) {
      if (depth) {
        const sp = `sp${depth}`, kept = held.length;
        db.exec(`SAVEPOINT ${sp}`); depth++;
        try { const out = fn(); db.exec(`RELEASE ${sp}`); return out; }
        catch (e) { try { db.exec(`ROLLBACK TO ${sp}; RELEASE ${sp}`); } catch { /* the outer transaction is already gone */ } held.length = kept; throw e; }
        finally { depth--; }
      }
      db.exec('BEGIN IMMEDIATE'); depth++;
      let out;
      try { out = fn(); db.exec('COMMIT'); } catch (e) { try { db.exec('ROLLBACK'); } catch { /* SQLite already rolled back (full disk, IO error) */ } held = []; throw e; } finally { depth--; }
      const kinds = new Set(held); held = [];
      for (const k of kinds) changed(k);
      return out;
    },
    // A ticket's intent comes from `intent`, or from a stage name that differs from the cached one (a caller that
    // states a ticket by stage: done is closed, stopped is cancelled, any other is open). The stage itself is never
    // taken from the caller: refreshStage derives it.
    upsertTicket(t) {
      assertValid('ticket', t);
      return api.tx(() => {
      const cur = api.ticket(t.id) ?? {};
      // The app's, the command line's and the local board's own tickets may be edited by them; a ticket another source owns keeps its source.
      const own = s => s === 'ui' || s === 'cli' || s === 'local';
      if (cur.source && own(t.source) && !own(cur.source)) throw new Error(`ticket ${t.id} is owned by ${cur.source}`);
      // An update the tracker made before the one stored is old news: the ticket keeps the newer data.
      if (t.seen && cur.seen && t.seen < cur.seen) return api.ticket(t.id);
      const m = { rank: 0, priority: 0, blockers: [], labels: [], parent: null, lane: null, job: null, kind: 'work', ...cur, ...t };
      const intent = t.intent ?? cur.intent ?? 'open';
      // A reopen (closed or cancelled, then open) is a restart: a run that stopped before it no longer stops the ticket.
      const opened = cur.intent && cur.intent !== 'open' && intent === 'open' ? now() : cur.opened ?? null;
      // A new ticket's first stage is derived as it is stored; it is no change, so it writes no stage entry.
      const first = cur.stage ?? stageOf({ ...m, intent, opened }, stageFacts(db, [m.id]).get(m.id));
      st(`INSERT INTO tickets (id,source,outcome,title,body,repo,team,parent,blockers,rank,priority,stage,lane,job,kind,intent,opened,seen,updated,labels)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET source=excluded.source, outcome=excluded.outcome,
        title=excluded.title, body=excluded.body, repo=excluded.repo, team=excluded.team, parent=excluded.parent, blockers=excluded.blockers, rank=excluded.rank, priority=excluded.priority,
        lane=excluded.lane, job=excluded.job, kind=excluded.kind, intent=excluded.intent, opened=excluded.opened, seen=excluded.seen, updated=excluded.updated, labels=excluded.labels`)
        .run(m.id, m.source, m.outcome ?? null, m.title ?? null, m.body ?? null, m.repo ?? null, m.team ?? null, m.parent, JSON.stringify(m.blockers), m.rank, m.priority, first, m.lane, m.job, m.kind ?? 'work', intent, opened, m.seen ?? null, now(), JSON.stringify(m.labels));
      if (t.body !== undefined) api.readLines(t.id, doneWhen(t.body));
      api.refreshStage(t.id);
      // A new outcome takes the next order, so outcomes start in the order they were made.
      st(`INSERT OR IGNORE INTO outcomes (id,ord,created) SELECT ?,coalesce(max(ord),0)+1,? FROM outcomes`)
        .run(m.outcome ?? m.parent ?? m.id, now());
      changed('ticket');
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
      changed('outcome');
      return api.outcome(id);
    },
    // Put these outcomes in this order in one write: they take their own order keys again, sorted, so other lanes keep theirs.
    reorderOutcomes(ids) {
      return api.tx(() => {
        const keys = ids.map(id => api.outcome(id)?.order);
        if (keys.some(k => k === undefined)) return false;
        keys.sort((a, b) => a - b);
        let prev = -Infinity;
        ids.forEach((id, i) => { prev = Math.max(keys[i], prev + 1); st('UPDATE outcomes SET ord=? WHERE id=?').run(prev, id); });
        changed('outcome');
        return true;
      });
    },
    tickets: () => st('SELECT * FROM tickets ORDER BY rank DESC, id').all().map(row),
    children: id => st('SELECT * FROM tickets WHERE parent=? ORDER BY rank DESC, id').all(id).map(row),
    // The ids that are some ticket's parent.
    parentIds: () => new Set(st('SELECT DISTINCT parent FROM tickets WHERE parent IS NOT NULL').all().map(r => r.parent)),
    // One page of the tickets or the runs and the total. With after (a change number): the rows changed since, oldest change first;
    // without it, tickets by rank and runs newest first.
    page(table, { after = null, limit, offset }) {
      const order = after !== null ? 'change' : table === 'runs' ? 'started DESC, id' : 'rank DESC, id';
      const where = after !== null ? 'WHERE change > ?' : '', args = after !== null ? [after] : [];
      const rows = st(`SELECT * FROM ${table} ${where} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...args, limit, offset);
      return { rows: table === 'tickets' ? rows.map(row) : rows, total: st(`SELECT count(*) n FROM ${table} ${where}`).get(...args).n };
    },
    // For the change stream (the table names are the engine's own literals): the rows of a change-numbered table changed after a change number, the newest change number, and how many changed after one.
    changesAfter: (table, after) => st(`SELECT * FROM ${table} WHERE change > ? ORDER BY change`).all(after),
    topChange: table => st(`SELECT max(change) m FROM ${table}`).get().m ?? 0,
    countAfter: (table, after) => st(`SELECT count(*) n FROM ${table} WHERE change > ?`).get(after).n,
    stageCounts: () => Object.fromEntries(st('SELECT stage, count(*) n FROM tickets GROUP BY stage ORDER BY stage').all().map(r => [r.stage, r.n])),
    stoppedIds: () => st(`SELECT id FROM tickets WHERE stage='stopped' ORDER BY updated DESC, id`).all().map(r => r.id),
    // The one writer of the stage cache: derive the ticket's stage (stage.mjs) and store it when it differs, with a
    // stage entry that the tracker push reads. Returns the stage.
    refreshStage(id, facts = stageFacts(db, [id]).get(id)) {
      const t = api.ticket(id);
      if (!t) return null;
      const stage = stageOf(t, facts);
      if (stage !== t.stage) api.tx(() => {
        st('UPDATE tickets SET stage=?, updated=? WHERE id=?').run(stage, now(), id);
        api.addEntry({ ticket: id, kind: 'stage', body: { stage }, key: `stage:${id}:${stage}:${now()}` });
        changed('ticket');
      });
      return stage;
    },
    // The tracker's intent for a ticket: open, held, closed or cancelled. The stage follows from it and the runs.
    setIntent(id, intent) {
      const t = api.ticket(id);
      if (t) api.upsertTicket({ id, source: t.source, intent });
      return api.ticket(id)?.stage ?? null;
    },
    // Restart a stopped ticket: a ticket the tracker cancelled is open again, and a run that stopped before now no
    // longer stops it. The controller calls it on a restart event. Returns the new stage, or null when the ticket is not stopped.
    reopen(id) {
      return api.tx(() => {
        if (api.ticket(id)?.stage !== 'stopped') return null;
        st(`UPDATE tickets SET intent=CASE intent WHEN 'cancelled' THEN 'open' ELSE intent END, opened=? WHERE id=?`).run(now(), id);
        return api.refreshStage(id);
      });
    },
    // An outcome's Done-when lines in order: { line, text, state, value, evidence, run, at }. line counts from 1.
    lines: outcome => st('SELECT line, text, state, value, evidence, run, at FROM lines WHERE outcome=? ORDER BY line').all(outcome),
    // The line texts as the tracker has them: a new or changed text is an open line, a line past the end is gone.
    readLines(outcome, texts) {
      api.tx(() => {
        texts.forEach((text, i) => st(`INSERT INTO lines (outcome,line,text) VALUES (?,?,?) ON CONFLICT(outcome,line) DO UPDATE
          SET text=excluded.text, state='open', value=NULL, evidence=NULL, run=NULL, at=NULL WHERE text IS NOT excluded.text`).run(outcome, i + 1, text));
        st('DELETE FROM lines WHERE outcome=? AND line>?').run(outcome, texts.length);
        changed('line');
      });
    },
    // The review's verdict on each line ({ line, met, value, evidence }), all in one transaction; an unknown line is refused.
    judgeLines(outcome, run, verdicts) {
      api.tx(() => {
        for (const v of verdicts) {
          const r = st('UPDATE lines SET state=?, value=?, evidence=?, run=?, at=? WHERE outcome=? AND line=?')
            .run(v.met ? 'met' : 'not met', v.value == null ? null : String(v.value), v.evidence == null ? null : String(v.evidence), run, now(), outcome, v.line);
          if (r.changes !== 1) throw new Error(`${outcome} has no Done-when line ${v.line}`);
        }
        changed('line');
      });
      return api.lines(outcome);
    },
    addEntry(e) {
      assertValid('entry', e);
      // The kinds are the names under schemas/entry.json $defs, each the schema of its body: the one list and the one check.
      const shape = SCHEMAS.entry.$defs[e.kind];
      if (!shape) throw new Error(`an entry kind is not known: ${e.kind}`);
      const bad = validate(shape, e.body);
      if (bad.length) throw Object.assign(new Error(`invalid ${e.kind} entry body: ${bad.map(x => `${x.path}: ${x.message}`).join('; ')}`), { errors: bad });
      const key = e.key ?? `${e.ticket}:${e.kind}:${e.round ?? 0}:${JSON.stringify(e.body)}`;
      const r = st('INSERT OR IGNORE INTO entries (key,ticket,kind,round,body,at) VALUES (?,?,?,?,?,?)')
        .run(key, e.ticket, e.kind, e.round ?? null, JSON.stringify(e.body), now());
      if (r.changes === 1) changed('entry');
      return r.changes === 1;
    },
    // An engine fault: one alarm per key; a repeat counts up and keeps the latest text.
    alarm({ key, ticket = null, text }) {
      st(`INSERT INTO alarms (key,ticket,text,count,first,last) VALUES (?,?,?,1,?,?) ON CONFLICT(key) DO UPDATE
        SET text=excluded.text, count=CASE WHEN alarms.count=0 THEN 1 ELSE alarms.count+1 END, last=excluded.last`).run(key, ticket, String(text), now(), now());
      changed('alarm');
    },
    // An alarm whose fault is gone: its count goes to 0 (a change the stream sends); a repeat counts up from 1 again.
    clearAlarm(key) {
      const r = st(`UPDATE alarms SET count=0, text='recovered', last=? WHERE key=? AND count>0`).run(now(), key);
      if (r.changes) changed('alarm');
    },
    // The alarms, newest first; with ticket ids, only those about them.
    alarms: (...tickets) => st(`SELECT * FROM alarms WHERE count>0 ${tickets.length ? `AND ticket IN (${tickets.map(() => '?').join(',')})` : ''} ORDER BY last DESC, key`).all(...tickets),
    // The entries whose key starts with prefix, oldest first (an alarm keyed by what it holds, not by ticket).
    keyed: prefix => st(`SELECT * FROM entries WHERE key >= ? AND key < ? ORDER BY at, rowid`).all(prefix, `${prefix}\uffff`)
      .map(r => ({ ...r, body: JSON.parse(r.body) })),
    // page ({ limit, offset }) is optional: with it, one page of the entries, still oldest first.
    entries: (ticket, kind, page) => st(`SELECT * FROM entries WHERE ticket=? ${kind ? 'AND kind=?' : ''} ORDER BY at, rowid${page ? ' LIMIT ? OFFSET ?' : ''}`)
      .all(...(kind ? [ticket, kind] : [ticket]), ...(page ? [page.limit, page.offset] : [])).map(r => ({ ...r, body: JSON.parse(r.body) })),
    entryCount: ticket => st('SELECT count(*) n FROM entries WHERE ticket=?').get(ticket).n,
    // The row number of the entry with this key, or of the newest entry when no key is given (0 when none).
    entrySeq: key => (key === undefined ? st('SELECT COALESCE(MAX(rowid),0) m FROM entries').get().m : st('SELECT rowid FROM entries WHERE key=?').get(key)?.rowid ?? 0),
    // The entries written after a row number, oldest first, as { seq, key, ticket, kind, body }: of one ticket, of one kind, or of tickets from one source.
    entriesAfter: (seq, { ticket = null, kind = null, source = null } = {}) => st(`SELECT e.rowid seq, e.key, e.ticket, e.kind, e.body FROM entries e WHERE e.rowid > ?1 AND (?2 IS NULL OR e.ticket=?2) AND (?3 IS NULL OR e.kind=?3)
      AND (?4 IS NULL OR EXISTS (SELECT 1 FROM tickets t WHERE t.id=e.ticket AND t.source=?4)) ORDER BY e.rowid`).all(seq, ticket, kind, source).map(r => ({ ...r, body: JSON.parse(r.body) })),
    // The open question of a ticket (its entry, body parsed) or null; the ids of every ticket that has one. One definition: stage.mjs.
    openQuestion: ticket => openQuestionRows(db, [ticket]).map(r => ({ ...r, body: JSON.parse(r.body) }))[0] ?? null,
    openQuestionIds: () => openQuestionRows(db).map(r => r.ticket),
    // Store a file once by its content hash; returns the hash. The same bytes again change nothing.
    putBlob(data, type = 'application/octet-stream') {
      const hash = createHash('sha256').update(data).digest('hex');
      st('INSERT OR IGNORE INTO blobs (hash,type,data,at) VALUES (?,?,?,?)').run(hash, type, data, now());
      return hash;
    },
    blob: hash => st('SELECT hash, type, data FROM blobs WHERE hash=?').get(hash),
    // Fingerprint a run step's inputs ({ role: text }): each text is a blob, and a role gets a new row only when its
    // hash differs from the one last recorded for the step, so a resumed run with changed inputs records the change.
    recordInputs(run, step, inputs) {
      api.tx(() => {
        for (const [role, text] of Object.entries(inputs)) {
          if (text == null) continue;
          const hash = api.putBlob(String(text), 'text/plain');
          const last = st('SELECT hash FROM run_inputs WHERE run=? AND step=? AND role=? ORDER BY rowid DESC LIMIT 1').get(run, step, role);
          if (last?.hash !== hash) st('INSERT INTO run_inputs (run,step,role,hash,at) VALUES (?,?,?,?,?)').run(run, step, role, hash, now());
        }
      });
    },
    runInputs: run => st('SELECT step, role, hash, at FROM run_inputs WHERE run=? ORDER BY rowid').all(run),
    // A run's record: the run, its steps, the inputs each step used last, and each input that changed when the run resumed.
    runRecord(id) {
      const r = api.run(id);
      if (!r) return null;
      const last = new Map(), changed = [];
      for (const i of api.runInputs(id)) {
        const k = `${i.step}\0${i.role}`, prev = last.get(k);
        if (prev) changed.push({ step: i.step, role: i.role, from: prev.hash, to: i.hash, at: i.at });
        last.set(k, i);
      }
      return { ...r, inputs: [...last.values()], changed, steps: api.runSteps(id) };
    },
    addEvent(ev) {
      assertValid('event', ev);
      const r = st('INSERT OR IGNORE INTO events (key,source,type,ticket,payload,at) VALUES (?,?,?,?,?,?)')
        .run(ev.key, ev.source, ev.type, ev.ticket ?? null, JSON.stringify(ev.payload ?? {}), now());
      if (r.changes === 1) { bus.emit('event', ev); touch('event'); }
      return r.changes === 1;
    },
    event: key => { const r = st('SELECT * FROM events WHERE key=?').get(key); return r && { ...r, payload: JSON.parse(r.payload) }; },
    // Whether an event of one of these types came for the ticket at or after a time.
    eventSeen: (ticket, since, types) => !!st(`SELECT 1 FROM events WHERE ticket=? AND at>=? AND type IN (SELECT value FROM json_each(?))`).get(ticket, since, JSON.stringify(types)),
    pendingEvents: () => st('SELECT * FROM events WHERE handled=0 AND (retry_at IS NULL OR retry_at<=?) ORDER BY at, rowid').all(now())
      .map(r => ({ ...r, payload: JSON.parse(r.payload) })),
    // When the earliest failed, unhandled event is due again (ms epoch), or null when none waits on a retry.
    nextEventRetry: () => st('SELECT MIN(retry_at) AS at FROM events WHERE handled=0 AND retry_at IS NOT NULL').get().at ?? null,
    // An event that failed: count the try and set when the next is due (by default the policy ladder; the last step repeats). After `max` tries it
    // is dead: it is marked handled and this returns true, so the caller records it once.
    failEvent(key, max = DEFAULT_POLICY.eventTries, ladder = DEFAULT_POLICY.eventRetry) {
      const n = (st('SELECT attempts FROM events WHERE key=?').get(key)?.attempts ?? 0) + 1;
      if (n >= max) { st('UPDATE events SET attempts=?, retry_at=NULL, handled=1 WHERE key=?').run(n, key); return true; }
      st('UPDATE events SET attempts=?, retry_at=? WHERE key=?').run(n, now() + ladder[Math.min(n, ladder.length) - 1], key);
      return false;
    },
    markHandled: key => st('UPDATE events SET handled=1 WHERE key=?').run(key),
    // Start a run; its ticket's stage is written in the same transaction.
    startRun({ id, ticket, job, lane, ttl = DEFAULT_POLICY.claimTtl, owner, runbook }) {
      return api.tx(() => {
        const rbHash = runbook ? api.putBlob(JSON.stringify(runbook), 'application/json') : null;
        const r = st(`INSERT OR IGNORE INTO runs (id,ticket,job,lane,state,claim_until,started,owner,runbook_hash) VALUES (?,?,?,?,'running',?,?,?,?)`)
          .run(id, ticket, job, lane ?? null, now() + ttl, now(), owner ?? null, rbHash);
        if (r.changes !== 1) return false;
        changed('run'); api.refreshStage(ticket);
        return true;
      });
    },
    // Take or renew the claim on a running run. Compare-and-set on claim_until and owner: of two processes
    // that read the same expired claim, only the first write matches, so only one wins.
    claim(id, { owner, ttl = DEFAULT_POLICY.claimTtl } = {}) {
      const cur = st('SELECT state, claim_until, owner FROM runs WHERE id=?').get(id);
      if (!cur || cur.state !== 'running') return false;
      if (cur.owner !== (owner ?? null) && cur.claim_until != null && cur.claim_until >= now()) return false;
      return st(`UPDATE runs SET claim_until=?, owner=?, epoch=epoch+1 WHERE id=? AND state='running' AND claim_until IS ? AND owner IS ?`)
        .run(now() + ttl, owner ?? null, id, cur.claim_until, cur.owner).changes === 1;
    },
    // The job's heartbeat: renew the claim only while the run is still running at the job's epoch. False means the
    // run was taken over (or ended) and the job must stop.
    renewClaim: (id, epoch, ttl) => st(`UPDATE runs SET claim_until=? WHERE id=? AND state='running' AND epoch=?`).run(now() + ttl, id, epoch).changes === 1,
    // A job records itself on its run when it starts (pid and process start time).
    setJob: (id, pid, started) => st('UPDATE runs SET job_pid=?, job_started=? WHERE id=?').run(pid, started ?? null, id).changes === 1,
    run: id => st('SELECT * FROM runs WHERE id=?').get(id),
    // The runbook a run started with (parsed), or null for a run that stored none.
    runbookOf(id) {
      const h = st('SELECT runbook_hash h FROM runs WHERE id=?').get(id)?.h;
      const b = h && api.blob(h);
      return b ? JSON.parse(Buffer.from(b.data).toString('utf8')) : null;
    },
    runs: () => st('SELECT * FROM runs').all(),
    // The runs of these states that opened a pull request and are not yet marked disarmed: one query, so a long history of cancelled runs costs the tick nothing.
    armedRuns: (...states) => st(`SELECT r.* FROM runs r JOIN meta p ON p.key='pr:'||r.id WHERE r.state IN (${states.map(() => '?').join(',')}) AND NOT EXISTS (SELECT 1 FROM meta d WHERE d.key='disarmed:'||r.id)`).all(...states),
    runsIn: (...states) => st(`SELECT * FROM runs WHERE state IN (${states.map(() => '?').join(',')})`).all(...states),
    // A ticket's runs, oldest first; page ({ limit, offset }) is optional.
    runsOf: (ticket, page) => st(`SELECT * FROM runs WHERE ticket=? ORDER BY started, id${page ? ' LIMIT ? OFFSET ?' : ''}`).all(ticket, ...(page ? [page.limit, page.offset] : [])),
    // The runs that ended at or after a time in a state that is no longer live.
    runsEndedSince: since => st(`SELECT * FROM runs WHERE state IN ('done','failed','cancelled','superseded') AND ended >= ?`).all(since),
    // The newest `limit` runs that ended done.
    doneRuns: limit => st(`SELECT * FROM runs WHERE state='done' AND ended IS NOT NULL ORDER BY ended DESC, rowid DESC LIMIT ?`).all(limit),
    // Runs of a lane started at or after a time, oldest first.
    laneRuns: (lane, since) => st('SELECT id, ticket, state, started, ended FROM runs WHERE lane=? AND started >= ? ORDER BY started, rowid').all(lane, since),
    // Done, failed or cancelled runs that ended after the cursor (an end time and the row number of the last run read), with the ticket's title.
    runsEndedAfter: (since, seen, max) => st(`SELECT r.id, r.rowid rid, r.job, r.state, r.ended, t.id ticket, t.title FROM runs r LEFT JOIN tickets t ON t.id=r.ticket
      WHERE (r.ended > ? OR (r.ended = ? AND r.rowid > ?)) AND r.state IN ('done','failed','cancelled') ORDER BY r.ended, r.rowid LIMIT ?`).all(since, since, seen, max),
    // The tickets a lane placed: a plan entry that names the lane, or a run in it.
    placedIn: lane => st(`SELECT ticket FROM entries WHERE kind='plan' AND json_extract(body,'$.lane')=? UNION SELECT ticket FROM runs WHERE lane=?`).all(lane, lane).map(r => r.ticket),
    // The runs that are still open (OPEN_RUN), one place for the list.
    openRuns: () => st(`SELECT * FROM runs WHERE state IN (${OPEN_RUN.map(() => '?').join(',')})`).all(...OPEN_RUN),
    // The ids of runs whose job only re-checks a wait: a waiting step. Such a run does no work and holds no slot.
    checkingRuns: () => new Set(st(`SELECT DISTINCT run FROM steps WHERE state='waiting'`).all().map(x => x.run)),
    // A shutdown stopped this run on purpose: its cut-off step is marked interrupted, which is not a crash.
    interruptSteps(run) {
      if (st(`UPDATE steps SET state='interrupted' WHERE run=? AND state='running'`).run(run).changes) changed('step');
    },
    // Every run transition goes through here: compare-and-set on the state, true when this call moved it.
    // Moving to 'running' sets the claim (claimUntil, and owner when given; running to running only moves the claim),
    // 'cancelling' touches nothing else, 'interrupted' drops the claim, and any other end state stamps ended too.
    // The ticket's stage is written in the same transaction, so no reader sees a run moved and its ticket's stage
    // not yet (a claim renewal, running to running, changes no stage; keepStage leaves it for a wait check).
    // A job passes the epoch it holds: the move then applies only while the run is still at that epoch.
    moveRun(id, from, to, { claimUntil, owner, keepStage = false, reason, epoch } = {}) {
      return api.tx(() => {
      const take = to === 'running' && !from.every(f => f === 'running');
      const set = to === 'running' ? ['claim_until=?', 'owner=COALESCE(?,owner)', ...(take ? ['epoch=epoch+1'] : [])] : to === 'cancelling' ? [] : to === 'interrupted' ? ['claim_until=NULL']
        : ['ended=?', 'claim_until=NULL'];
      const args = to === 'running' ? [claimUntil ?? null, owner ?? null] : set.includes('ended=?') ? [now()] : [];
      // The reason the run ends (end_reason) is written by the same statement as the move.
      // A reason of null clears it (an owner's cancel of a withdrawn run); undefined leaves it.
      if (reason) { set.push('end_reason=?'); args.push(reason); } else if (reason === null) set.push('end_reason=NULL');
      const moved = st(`UPDATE runs SET state=?${set.map(x => ', ' + x).join('')} WHERE id=? AND state IN (${from.map(() => '?').join(',')})${epoch === undefined ? '' : ' AND epoch=?'}`)
        .run(to, ...args, id, ...from, ...(epoch === undefined ? [] : [epoch])).changes === 1;
      if (moved && !['running', 'interrupted', 'cancelling'].includes(to)) st('DELETE FROM meta WHERE key=?').run(`startfails:${id}`);
      if (moved) { changed('run'); if (to !== 'running' || !keepStage && !from.every(f => f === 'running')) api.refreshStage(api.run(id).ticket); }
      return moved;
      });
    },
    // What an agent call of a run used: the latest model and account, its cost and tokens added up, and the repository
    // commit the run started from (the first one kept).
    noteRun(id, { model, account, cost, tokens, commit, ciMinutes, ciCost } = {}) {
      st(`UPDATE runs SET model=coalesce(?,model), account=coalesce(?,account), cost=coalesce(cost,0)+?, tokens=coalesce(tokens,0)+?,
        repo_commit=coalesce(repo_commit,?), ci_minutes=CASE WHEN ? IS NULL THEN ci_minutes ELSE coalesce(ci_minutes,0)+? END,
        ci_cost=CASE WHEN ? IS NULL THEN ci_cost ELSE coalesce(ci_cost,0)+? END WHERE id=?`)
        .run(model ?? null, account ?? null, cost ?? 0, tokens ?? 0, commit ?? null, ciMinutes ?? null, ciMinutes ?? null, ciCost ?? null, ciCost ?? null, id);
    },
    step: (run, id) => {
      const r = st('SELECT * FROM steps WHERE run=? AND id=?').get(run, id);
      return r && { ...r, output: r.output ? JSON.parse(r.output) : null };
    },
    // Every step of a run, oldest first, with its parsed output: what a reader that joined late needs to see the run's steps.
    runSteps: run => st('SELECT * FROM steps WHERE run=? ORDER BY at, rowid').all(run).map(r => ({ ...r, output: r.output ? JSON.parse(r.output) : null })),
    // The handle a job writes through: every run-scoped or ticket-scoped write it makes starts, inside the write's own
    // transaction, by checking that the run is still at the epoch the job holds, and throws (lost) when it is not.
    // The rule lives here, in the kernel, so no writer reaches the database around it.
    forRun(run, epoch) {
      const lost = () => Object.assign(new Error(`run ${run} was taken over`), { kind: 'fatal', lost: true });
      const held = () => { if (st('SELECT epoch FROM runs WHERE id=?').get(run)?.epoch !== epoch) throw lost(); };
      // Closed by default: every function is fenced except the ones named here (reads, listeners, pure helpers, the claim
      // calls that carry their own epoch), so a writer added later is fenced without anyone remembering to list it.
      const free = new Set(['on', 'off', 'wake', 'now', 'ticket', 'outcome', 'outcomes', 'tickets', 'lines', 'alarms', 'keyed', 'entries', 'capacityUntil', 'guardReason', 'startFails', 'pr', 'openQuestion', 'openQuestionIds',
        'blob', 'runInputs', 'runRecord', 'pendingEvents', 'nextEventRetry', 'run', 'runbookOf', 'runs', 'openRuns', 'checkingRuns', 'step', 'runSteps', 'forRun', 'lessonId', 'lessonRefusal',
        'lessons', 'lessonsFor', 'kvKeys', 'children', 'parentIds', 'page', 'changesAfter', 'topChange', 'countAfter', 'stageCounts', 'stoppedIds', 'runsIn', 'armedRuns', 'runsOf', 'runsEndedSince', 'doneRuns', 'laneRuns', 'runsEndedAfter', 'placedIn', 'entryCount', 'entrySeq', 'entriesAfter', 'event', 'eventSeen', 'waitingStep', 'accountUsage', 'accountUntil', 'renewClaim', 'setLessonRules', 'close']);
      const h = { ...api };
      for (const m of Object.keys(api))
        if (typeof api[m] === 'function' && !free.has(m)) h[m] = (...a) => api.tx(() => {
          // kv(name) and meta(name) with no value only read: they pass, as the reads above do.
          if (!((m === 'kv' || m === 'meta') && a[1] === undefined)) held();
          return api[m](...a);
        });
      h.setStep = (r, id, state, output) => api.setStep(r, id, state, output, epoch);
      h.moveRun = (id, from, to, o = {}) => api.moveRun(id, from, to, { ...o, epoch });
      return h;
    },
    // A job passes the epoch it holds: the write is refused (and throws) once the run was taken over, in the same
    // statement, so a job that lost its run cannot overwrite the new holder's step.
    setStep(run, id, state, output, epoch) {
      const r = st(`INSERT INTO steps (run,id,state,attempts,output,at) SELECT ?,?,?,?,?,? WHERE ?7 IS NULL OR (SELECT epoch FROM runs WHERE id=?1)=?7
        ON CONFLICT(run,id) DO UPDATE SET state=excluded.state, attempts=CASE WHEN steps.state='running' AND excluded.state='running' THEN steps.attempts+1 WHEN excluded.state='redo' THEN 1 ELSE steps.attempts END,
        output=excluded.output, at=excluded.at`).run(run, id, state, state === 'running' ? 1 : 0, output === undefined ? null : JSON.stringify(output), now(), epoch ?? null);
      if (!r.changes) throw Object.assign(new Error(`run ${run} was taken over: step ${id} not written`), { kind: 'fatal', lost: true });
      changed('step');
    },
    // The one rule for a lesson text, kept in the kernel for every writer (learning pass, agent step, planner, import).
    // setLessonRules({ privateWords, min, max }) sets it from policy; privateWords is a list (strings are whole words, regexes as they are) or a function read at each check. lessonId(text) is the one definition of "same lesson".
    setLessonRules(r = {}) { lessonRules = { privateWords: [], min: 12, max: 300, ...r }; },
    lessonId: text => createHash('sha256').update(String(text).trim().toLowerCase().replace(/\s+/g, ' ')).digest('hex').slice(0, 12),
    // Why a text is refused, or null: too short, too long, or a private word (whole word, case aside).
    lessonRefusal(text) {
      const t = String(text ?? '').trim(), { privateWords, min, max } = lessonRules;
      if (t.length < min) return 'too short';
      if (t.length > max) return 'too long';
      let words;
      try { words = typeof privateWords === 'function' ? privateWords() : privateWords; } catch { return 'private word list unreadable'; }
      if ((words ?? []).some(w => w instanceof RegExp ? w.test(t) : new RegExp(`\\b${String(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(t))) return 'private word';
      return null;
    },
    // Keep a lesson: a new text is proposed; a text seen before only gains the source. Returns its id, or null when the
    // text is refused (lessonRefusal): a refused text is never stored.
    keepLesson({ text, scope = 'all', status = 'proposed', source = null }) {
      if (api.lessonRefusal(text)) return null;
      const id = api.lessonId(text);
      st(`INSERT INTO lessons (id,text,scope,status,runs,at) VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
        status=CASE WHEN excluded.status='kept' AND lessons.status='proposed' THEN 'kept' ELSE lessons.status END,
        runs=CASE WHEN ? IS NULL OR EXISTS (SELECT 1 FROM json_each(lessons.runs) WHERE value=?) THEN lessons.runs ELSE json_insert(lessons.runs,'$[#]',?) END`)
        .run(id, text.trim(), scope, status, JSON.stringify(source ? [source] : []), now(), source, source, source);
      changed('lesson');
      return id;
    },
    // Each with its history: its status changes, oldest first ([{ at, status }]).
    lessons: ({ scope, status } = {}) => st(`SELECT id, text, scope, status, runs, at, (SELECT json_group_array(json_object('at', at, 'status', status)) FROM
        (SELECT at, status FROM lesson_status WHERE lesson=lessons.id ORDER BY rowid)) history
      FROM lessons WHERE (?1 IS NULL OR scope=?1) AND (?2 IS NULL OR status=?2) ORDER BY at DESC, id`)
      .all(scope ?? null, status ?? null).map(l => ({ ...l, runs: JSON.parse(l.runs), history: JSON.parse(l.history) })),
    // Keep or retire a lesson, or change its text; null when there is none.
    // A new text goes through the one rule (lessonRefusal) and may not equal another lesson; a refusal throws an error with .refusal set.
    // The row is re-keyed to lessonId(text), so the id always matches the text.
    setLesson(id, status, text = null) {
      const cur = api.lessons().find(l => l.id === id);
      if (!cur) return null;
      let nid = id;
      if (text != null && text.trim() !== cur.text) {
        const why = api.lessonRefusal(text) ?? (api.lessons().some(l => l.id === api.lessonId(text) && l.id !== id) ? 'duplicate' : null);
        if (why) throw Object.assign(new Error(`lesson text refused: ${why}`), { refusal: why });
        nid = api.lessonId(text);
        text = text.trim();
      } else text = null;
      api.tx(() => {
        st('UPDATE lessons SET status=coalesce(?,status), text=coalesce(?,text), id=? WHERE id=?').run(status ?? null, text, nid, id);
        if (nid !== id) st('UPDATE lesson_status SET lesson=? WHERE lesson=?').run(nid, id);
      });
      changed('lesson');
      return api.lessons().find(l => l.id === nid) ?? null;
    },
    // The kept lessons a ticket's run reads: those for all, its repository and its board (its team, else its source).
    lessonsFor: t => st(`SELECT * FROM lessons WHERE status='kept' AND scope IN ('all', ?, ?) ORDER BY at, id`)
      .all(`repo:${t.repo ?? ''}`, `board:${t.team ?? t.source ?? ''}`).map(l => ({ ...l, runs: JSON.parse(l.runs) })),
    // The one accessor for the intake key-value table (cursors, id maps, health, push cursor): kv(name) reads, kv(name, value) writes.
    kv(name, value) {
      if (value === undefined) return st('SELECT value FROM intake WHERE name=?').get(name)?.value ?? null;
      st('INSERT INTO intake (name,value) VALUES (?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value').run(name, String(value));
      return value;
    },
    // kvDelete(name) removes one key; kvKeys(prefix) lists the keys that start with it.
    kvDelete: name => st('DELETE FROM intake WHERE name=?').run(name).changes === 1,
    kvKeys: prefix => st(`SELECT name FROM intake WHERE substr(name,1,?)=? ORDER BY name`).all(prefix.length, prefix).map(x => x.name),
    // The one accessor for the engine's own counters in meta (the pause until, a run's start failures): meta(name) reads,
    // meta(name, value) writes, meta(name, null) deletes.
    meta(name, value) {
      if (value === undefined) return st('SELECT value FROM meta WHERE key=?').get(name)?.value ?? null;
      if (value === null) st('DELETE FROM meta WHERE key=?').run(name);
      else st('INSERT INTO meta (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(name, String(value));
      return value;
    },
    // The pause every account is exhausted until (ms), or null. The account pool writes it; the controller and the API read it.
    // The three pairs below are the keys two files share: each has one read verb and one write verb. A write that changes the value
    // sends a 'gate' change, which the engine turns into a config frame for the app.
    capacityUntil() { const t = Number(api.meta('capacity_until') ?? 0); return t > 0 ? t : null; },
    setCapacityUntil(t) { if ((t ?? null) !== api.capacityUntil()) { api.meta('capacity_until', t ?? null); changed('gate'); } },
    // Why new runs wait (busy CPU or memory, or low disk), or null.
    guardReason: () => api.meta('guard_reason'),
    setGuardReason(r) { if ((r ?? null) !== api.guardReason()) { api.meta('guard_reason', r ?? null); changed('gate'); } },
    // How many times a run's job died before it wrote a step.
    startFails: run => Number(api.meta(`startfails:${run}`) ?? 0),
    setStartFails: (run, n) => api.meta(`startfails:${run}`, n || null),
    // The run's pull request number: one fact, written by the step that opens the pull request, never read from step outputs.
    pr: run => Number(api.meta(`pr:${run}`)) || null,
    setPr: (run, n) => api.meta(`pr:${run}`, n),
    // The next number of the one change counter (the triggers take the same counter for rows); returns it.
    bumpChange() {
      st(`UPDATE meta SET value=value+1 WHERE key='change'`).run();
      return Number(st(`SELECT value FROM meta WHERE key='change'`).get().value);
    },
    // The step a waiting run holds: { output (parsed), at }, or undefined.
    waitingStep(run) {
      const h = st(`SELECT output, at FROM steps WHERE run=? AND state='waiting'`).get(run);
      return h && { output: h.output ? JSON.parse(h.output) : null, at: h.at };
    },
    // The account pool's records: usage inside a window, the time an account is exhausted until.
    accountUsage: (account, since) => st('SELECT COALESCE(SUM(amount),0) s FROM account_usage WHERE account=? AND at>?').get(account, since).s,
    addAccountUsage: (key, account, amount, at) => st('INSERT OR IGNORE INTO account_usage (key,account,amount,at) VALUES (?,?,?,?)').run(key, account, amount, at),
    accountUntil: account => st('SELECT exhausted_until u FROM account_state WHERE account=?').get(account)?.u ?? 0,
    setAccountUntil: (account, t) => st('INSERT INTO account_state (account,exhausted_until) VALUES (?,?) ON CONFLICT(account) DO UPDATE SET exhausted_until=excluded.exhausted_until').run(account, t),
    close: () => { watcher?.close(); cache.clear(); db.close(); },
  };
  // The handle is for tests that forge a state no verb can reach; no file in src/ reads it, and a job's fenced handle does not copy it.
  Object.defineProperty(api, 'raw', { value: db });
  // A ticket stored before the line records (or whose text no write has read since) gets its lines read now.
  for (const t of st(`SELECT id, body FROM tickets t WHERE (body LIKE '%done when%' OR body LIKE '%kept true when%')
    AND NOT EXISTS (SELECT 1 FROM lines WHERE outcome=t.id)`).all()) api.readLines(t.id, doneWhen(t.body));
  return api;
}
