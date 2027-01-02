// The work database, SQLite in WAL mode. Every write takes a unique key, so a retried write changes nothing.
import { release } from './limiter.mjs';
import { DAY } from './time.mjs';
import { inputsOf, ENGINE_OPENED } from './inputs.mjs';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { AsyncLocalStorage } from 'node:async_hooks';

// A save of the window runs inside this store (src/api.mjs landSave): each write it makes waits only SAVE_LOCK_MS for the write lock, wherever
// in its awaits the write falls, and a pass of the engine (outside the store) keeps the full wait.
export const saving = new AsyncLocalStorage();
// The lock is tried once, with no wait inside SQLite: its busy wait sleeps far past its timeout on some machines (a 50 ms wait took 300 ms on
// a Mac), and the pause between tries in landSave is exact.
export const SAVE_LOCK_MS = 0;
import { createHash } from 'node:crypto';
import { setPriority, tmpdir } from 'node:os';
import { mkdirSync, existsSync, readFileSync, writeFileSync, appendFileSync, statSync, openSync, readSync, closeSync, watch, readdirSync, rmSync, renameSync, copyFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { assertValid, validate, SCHEMAS } from './schema.mjs';
import { httpError } from './http-error.mjs';
import { STOP_WHY } from './status-write.mjs';
import { faultOf, stageOf, stageFacts, openQuestionRows, holdsNoWork, doneWhenDetail, tieOf, withKey, tickLine, OPEN_RUN, ENDED_RUN, FINISHED_RUN, CLOSED_STAGE, sqlList, CAUSES, OWED_INTENT, tracked } from './stage.mjs';

// The causes of a stop that the ticket card names; any other cut is written (cutRun) only to be counted (src/stops-unsaved.mjs).
const CARD_STOPS = ['blocker', 'outcome', 'sign', 'pause', 'heat', 'order'];
import { DEFAULT_POLICY } from './policy.mjs';
import { withAsked } from './roles.mjs';
import { dueOf } from './due.mjs';
import { readAfter, checkAfter } from './after.mjs';
import { proofChanges, sourceText } from './proof-typed.mjs';
import { newLines, ownProof, isOwnProof } from './line-proof.mjs';
// The titles and keys each outcome's lines ever had (src/line-proof.mjs newLines), and who writes a new line's own proof.
const LINES_SEEN = 'linesseen:', OWN_PROOF_BY = 'engine';
import { untilFault } from './until.mjs';
import { thingOf } from './thing.mjs';
import { familyOf, classOf, causeOf, WAIT_DEFAULT_MS, OLD_MERGE_ALARM } from './alarm-classes.mjs';
import { MIRROR_FAILED } from './engine-alarm.mjs';
import { isShortFault } from './error-kind.mjs';
import { reEscape } from './text.mjs';
import { blobStore, cover, mirrorSteps, copyWhole, copyWholeAsync, sweepCopies, restoreFiles, filesDir, MARK } from './blobs.mjs';
import { alive as runs } from './proc-start.mjs';
import { isResult, tidyAct } from './act-words.mjs';


// The types of the events a proof can wait for, beside a closed ticket.
export const PROOF_TYPES = "'pr.merged','check.finished','release.published','proof.met','report.landed','note'";

const COUNT = 'change INTEGER NOT NULL DEFAULT 0';
const COUNTED = ['tickets', 'runs', 'steps', 'entries', 'outcomes', 'lines', 'alarms', 'lessons'];
const OPEN = sqlList(OPEN_RUN), ENDED = sqlList(ENDED_RUN);
const ADDED = {
  tickets: ['team TEXT', `kind TEXT NOT NULL DEFAULT 'work'`, `intent TEXT NOT NULL DEFAULT 'open'`, 'opened INTEGER', 'seen TEXT', 'line INTEGER', COUNT,
    'priority INTEGER NOT NULL DEFAULT 0', `labels TEXT NOT NULL DEFAULT '[]'`],
  runs: [COUNT, 'model TEXT', 'account TEXT', 'cost REAL', 'tokens INTEGER', 'repo_commit TEXT', 'ci_minutes REAL', 'ci_cost REAL', 'end_reason TEXT',
    'epoch INTEGER NOT NULL DEFAULT 0', 'runbook_hash TEXT', 'job_pid INTEGER', 'job_started TEXT'],
  events: ['attempts INTEGER NOT NULL DEFAULT 0', 'retry_at INTEGER'],
  steps: [COUNT], entries: [COUNT],
};
const KNOWN = [['runs', 'state', 'run state', `${OPEN},${ENDED}`], ['steps', 'state', 'step state', `'running','waiting','done','failed','redo','interrupted'`],
  ['tickets', 'intent', 'ticket intent', `'open','held','closed','cancelled'`]];
const ABORT = (name, on, table, when, text) =>
  `CREATE TRIGGER ${name} BEFORE ${on} ON ${table} ${when ? `WHEN ${when} ` : ''}BEGIN SELECT RAISE(ABORT, '${text}'); END;`;
const RUN_ENDED = `EXISTS (SELECT 1 FROM runs WHERE id=NEW.run AND state IN (${ENDED}))`, STEP_OPEN = 'a step is written only while its run is open';
// A repeat of an alarm (same text, same episode, count one higher) changes only count, last and until: that is no change, so the row keeps
// its number. It reads base columns only, so the late alarm columns can be added or dropped with the trigger in place; db.alarm itself
// writes a repeat only when the cause and text match, and every other write (a new cause, an acted mark, a clear) fails this test.
const ALARM_REPEAT = `AND NOT (OLD.count > 0 AND NEW.count = OLD.count + 1 AND NEW.text = OLD.text AND NEW.text <> '' AND NEW.first IS OLD.first AND NEW.ticket IS OLD.ticket)`;
const changeTriggers = t => [['INSERT', ''], ['UPDATE', `WHEN NEW.change IS OLD.change${t === 'alarms' ? ` ${ALARM_REPEAT}` : ''}${t !== 'runs' ? '' : ` AND NOT (NEW.claim_until IS NOT OLD.claim_until
      AND NEW.state IS OLD.state AND NEW.owner IS OLD.owner AND NEW.epoch IS OLD.epoch AND NEW.ended IS OLD.ended)`}`]].map(([on, when]) =>
    `CREATE TRIGGER ${t}_change_${on.toLowerCase()} AFTER ${on} ON ${t} ${when} BEGIN
      UPDATE meta SET value=value+1 WHERE key='change';
      UPDATE ${t} SET change=(SELECT value FROM meta WHERE key='change') WHERE rowid=NEW.rowid; END;`);
const DECISION_KEPT = ABORT('entries_decision_kept', 'UPDATE', 'entries', `OLD.kind IN ('question','answer') AND (NEW.key IS NOT OLD.key OR NEW.ticket IS NOT OLD.ticket
    OR NEW.kind IS NOT OLD.kind OR NEW.round IS NOT OLD.round OR NEW.body IS NOT OLD.body OR NEW.at IS NOT OLD.at)`,
    'a question and an answer are never changed');
const TRIGGERS = `${COUNTED.flatMap(changeTriggers).join('\n  ')}
  ${ABORT('runs_end_once', 'UPDATE OF state', 'runs', `OLD.state IN (${ENDED}) AND NEW.state IS NOT OLD.state`, 'a run ends once')}
  ${ABORT('events_append_only', 'UPDATE', 'events', `NEW.key IS NOT OLD.key OR NEW.source IS NOT OLD.source OR NEW.type IS NOT OLD.type
    OR NEW.ticket IS NOT OLD.ticket OR NEW.payload IS NOT OLD.payload OR NEW.at IS NOT OLD.at`, 'events are append only')}
  ${ABORT('events_never_deleted', 'DELETE', 'events', '', 'events are append only')}
  ${DECISION_KEPT}
  ${ABORT('entries_decision_never_deleted', 'DELETE', 'entries', `OLD.kind IN ('question','answer')`, 'a question and an answer are never deleted')}
  ${ABORT('steps_run_open', 'INSERT', 'steps', RUN_ENDED, STEP_OPEN)}
  ${ABORT('steps_done_final', 'UPDATE OF state', 'steps', `OLD.state='done' AND NEW.state NOT IN ('done','redo')`, 'a done step is final')}
  ${ABORT('steps_run_open_update', 'UPDATE', 'steps', RUN_ENDED, STEP_OPEN)}
  ${KNOWN.flatMap(([t, c, what, vals]) => [['INSERT', ''], ['UPDATE OF ' + c, '_update']].map(([on, n]) =>
    ABORT(`${t}_${c}_known${n}`, on, t, `NEW.${c} NOT IN (${vals})`, `a ${what} is not known`)).join('\n  ')).join('\n  ')}
  CREATE TRIGGER lesson_status_new AFTER INSERT ON lessons BEGIN
    INSERT INTO lesson_status (lesson, status, at) VALUES (NEW.id, NEW.status, NEW.at); END;
  CREATE TRIGGER lesson_status_change AFTER UPDATE OF status ON lessons WHEN NEW.status IS NOT OLD.status BEGIN
    INSERT INTO lesson_status (lesson, status, at) VALUES (NEW.id, NEW.status, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)); END;`;
const PR_KEYS = `INSERT OR IGNORE INTO meta (key,value) SELECT 'pr:'||run, CAST(substr(u, instr(u,'/pull/')+6) AS INTEGER)
  FROM (SELECT run, json_extract(output, CASE json_type(output) WHEN 'text' THEN '$' ELSE '$.url' END) u FROM steps
    WHERE run IN (SELECT id FROM runs WHERE ended IS NULL))
  WHERE u LIKE 'http%/pull/%' GROUP BY run;`;
// The backfills run before the triggers exist, so rows from the release keep change 0. Of two triggers that abort a write, the one
// created later fires first: the state triggers come last, so a value the kernel does not know is refused by that name.
const FROM_V030 = `${Object.entries(ADDED).flatMap(([t, cols]) => cols.map(c => `ALTER TABLE ${t} ADD COLUMN ${c};`)).join('\n  ')}
  CREATE TABLE outcomes (id TEXT PRIMARY KEY, ord INTEGER NOT NULL, created INTEGER NOT NULL, ${COUNT});
  CREATE TABLE lines (outcome TEXT NOT NULL, line INTEGER NOT NULL, text TEXT NOT NULL, detail TEXT,
    state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','met','not met')), value TEXT, evidence TEXT, run TEXT, at INTEGER, ${COUNT},
    PRIMARY KEY (outcome, line));
  CREATE TABLE lessons (id TEXT PRIMARY KEY, text TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'all',
    status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','kept','retired')), runs TEXT NOT NULL DEFAULT '[]', at INTEGER NOT NULL, ${COUNT});
  CREATE TABLE lesson_status (lesson TEXT NOT NULL, status TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE TABLE alarms (key TEXT PRIMARY KEY, ticket TEXT, text TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 1,
    first INTEGER NOT NULL, last INTEGER NOT NULL, until INTEGER, ${COUNT});
  CREATE TABLE blobs (hash TEXT PRIMARY KEY, type TEXT NOT NULL, data BLOB NOT NULL, at INTEGER NOT NULL);
  CREATE TABLE run_inputs (run TEXT NOT NULL, step TEXT NOT NULL, role TEXT NOT NULL, hash TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE TABLE account_usage (key TEXT PRIMARY KEY, account TEXT NOT NULL, amount REAL NOT NULL, at INTEGER NOT NULL);
  CREATE TABLE account_state (account TEXT PRIMARY KEY, exhausted_until INTEGER);
  INSERT INTO outcomes (id, ord, created) SELECT k, row_number() OVER (ORDER BY first), at FROM
    (SELECT coalesce(outcome, parent, id) k, min(rowid) first, min(updated) at FROM tickets GROUP BY k);
  UPDATE tickets SET intent='closed' WHERE stage='done';
  UPDATE tickets SET intent='cancelled' WHERE stage='stopped'
    AND NOT EXISTS (SELECT 1 FROM runs WHERE runs.ticket=tickets.id AND runs.state IN ('failed','cancelled'));
  UPDATE runs SET state='cancelled', claim_until=NULL, ended=coalesce(ended, CAST(strftime('%s','now') AS INTEGER)*1000)
    WHERE state IN (${OPEN}) AND EXISTS (SELECT 1 FROM runs r2 WHERE r2.ticket=runs.ticket AND r2.state IN (${OPEN})
      AND (r2.started > runs.started OR (r2.started = runs.started AND r2.rowid > runs.rowid)));
  UPDATE runs SET end_reason='keep_open' WHERE EXISTS
    (SELECT 1 FROM steps s WHERE s.run=runs.id AND json_valid(s.output) AND json_extract(s.output,'$.keepOpen')=1);
  UPDATE runs SET end_reason='withdrawn' WHERE EXISTS (SELECT 1 FROM entries e WHERE e.ticket=runs.ticket AND e.key='withdrawn:' || runs.id);
  UPDATE runs SET state='superseded' WHERE state='paused';
  ${PR_KEYS}
  INSERT OR IGNORE INTO meta (key,value) VALUES ('change','0');
  ${COUNTED.map(t => `CREATE INDEX ${t}_change ON ${t}(change);`).join('\n  ')}
  CREATE INDEX steps_state ON steps(state);
  CREATE INDEX steps_at ON steps(at);
  CREATE INDEX entries_kind ON entries(kind, ticket);
  CREATE INDEX tickets_parent ON tickets(parent);
  CREATE INDEX tickets_updated ON tickets(updated);
  CREATE INDEX events_ticket_at ON events(ticket, at, type);
  CREATE INDEX run_inputs_run ON run_inputs(run);
  CREATE INDEX alarms_ticket ON alarms(ticket);
  CREATE INDEX lesson_status_lesson ON lesson_status(lesson);
  CREATE UNIQUE INDEX runs_one_open ON runs(ticket) WHERE state IN (${OPEN});
  ${TRIGGERS}`;
// What a ticket, a run and a question carry beyond the release: a signed outcome (the tracker's Backlog: a stop sign, src/router.mjs
// signOf; it replaces the engine's own paused flag, whose column is dropped), what an agent step does now (its newest tool call, in a few plain words, kept on the run), and the
// wording a reader sees for a question (question_views: the entry is the decision record and never changes; its plain text, choices
// and suggestion are one row per ticket and round, laid over the entry by every reader). Each part is added only when missing, so a
// fresh climb and a database that an earlier build already extended both come out the same.
export const GOING = '+goes';
export const splitSlot = slot => { const s = slot ?? '', going = s.endsWith(GOING), place = going ? s.slice(0, -GOING.length) : s; return { place: place === 'local' ? '' : place, going }; };
export const joinSlot = (place, going) => (place || going ? `${place || 'local'}${going ? GOING : ''}` : null);
// The two kinds of row that live in runs.slot: [kind, run id] for a name of the intake table, else null.
const slotKey = name => (name.startsWith('place:') ? ['place', name.slice(6)] : name.startsWith('cell:goes:') ? ['goes', name.slice(10)] : null);
function addExtras(db) {
  const has = (t, c) => db.prepare(`PRAGMA table_info(${t})`).all().some(x => x.name === c);
  if (!has('tickets', 'signed')) db.exec('ALTER TABLE tickets ADD COLUMN signed INTEGER NOT NULL DEFAULT 0');
  if (has('tickets', 'paused')) db.exec('ALTER TABLE tickets DROP COLUMN paused');
  if (!has('tickets', 'roles')) db.exec(`ALTER TABLE tickets ADD COLUMN roles TEXT NOT NULL DEFAULT '[]'`);
  // The blockers the tracker reports closed (done or cancelled): one the board never read holds nothing (src/router.mjs).
  if (!has('tickets', 'closedBlockers')) db.exec(`ALTER TABLE tickets ADD COLUMN closedBlockers TEXT NOT NULL DEFAULT '[]'`);
  // When the ticket was made (ms): the tracker's own creation time when it gives one, else when the board first stored it. A ticket
  // stored before the column takes the time of its first event. A later sync never moves it (`updated` and `seen` do move).
  if (!has('tickets', 'created')) db.exec('ALTER TABLE tickets ADD COLUMN created INTEGER; UPDATE tickets SET created=(SELECT min(at) FROM events WHERE events.ticket=tickets.id)');
  // Starts of a step with no progress between them, and why it was last started (startedStep): what a loop report reads.
  if (!has('steps', 'fresh')) db.exec('ALTER TABLE steps ADD COLUMN fresh INTEGER NOT NULL DEFAULT 0');
  if (!has('steps', 'why')) db.exec('ALTER TABLE steps ADD COLUMN why TEXT');
  // When a run last left its slot to wait (left_slot). `ended` means only that the run is over: a run still open never has one. A run an
  // older build left waiting with an end time takes it as its left-slot time first, before the trigger that refuses the pair is made.
  if (!has('runs', 'left_slot')) db.exec(`ALTER TABLE runs ADD COLUMN left_slot INTEGER; UPDATE runs SET left_slot=ended, ended=NULL WHERE state IN (${OPEN}) AND ended IS NOT NULL`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS runs_open_not_ended BEFORE INSERT ON runs WHEN NEW.state IN (${OPEN}) AND NEW.ended IS NOT NULL BEGIN SELECT RAISE(ABORT, 'a run that is open has no end time'); END;
    CREATE TRIGGER IF NOT EXISTS runs_open_not_ended_update BEFORE UPDATE ON runs WHEN NEW.state IN (${OPEN}) AND NEW.ended IS NOT NULL BEGIN SELECT RAISE(ABORT, 'a run that is open has no end time'); END;`);
  if (!has('runs', 'act')) db.exec('ALTER TABLE runs ADD COLUMN act TEXT');
  if (!has('runs', 'act_at')) db.exec('ALTER TABLE runs ADD COLUMN act_at INTEGER');
  // 1 while a step the run's job runner started through Pool Shark has no session yet (noteAct's neighbour): the card names poolshark.
  if (!has('runs', 'pool')) db.exec('ALTER TABLE runs ADD COLUMN pool INTEGER');
  // The agent preset the run's agent steps use (noteRun), read from the run so a change of the default setting never relabels it.
  if (!has('runs', 'agent')) db.exec('ALTER TABLE runs ADD COLUMN agent TEXT');
  // Which rule withdrew the run (moveRun's `by`): heat, order, pause, sign, blocker, outcome, waits, moved, fix, parked, settled or
  // another hold code. Null on every other run, and on a withdrawal from before the column.
  if (!has('runs', 'withdrawn_by')) db.exec('ALTER TABLE runs ADD COLUMN withdrawn_by TEXT');
  // The slot counts (src/slot-counts.mjs): one row for each change of the machine total, the other Mac count or the Railway count.
  db.exec(`CREATE TABLE IF NOT EXISTS slot_counts (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, name TEXT NOT NULL, old INTEGER, new INTEGER NOT NULL, source TEXT NOT NULL)`);
  // The slot a run holds now (`slot`: local, remote, burst:<cell>, the stays value or empty; a run that went on into work and has no
  // job yet adds GOING) and the machine of its last try (`machine`). The rows `place:<run>` and `cell:goes:<run>` of the intake table
  // moved here: each row of a live run is copied, then deleted, row by row, so a start that stops halfway copies again to the same result.
  if (!has('runs', 'slot')) db.exec('ALTER TABLE runs ADD COLUMN slot TEXT');
  if (!has('runs', 'machine')) db.exec('ALTER TABLE runs ADD COLUMN machine TEXT');
  if (db.prepare(`SELECT 1 FROM sqlite_master WHERE name='intake'`).get()) {
    for (const row of db.prepare(`SELECT name, value FROM intake WHERE substr(name,1,6)='place:' OR substr(name,1,10)='cell:goes:'`).all()) {
      const goes = row.name.startsWith('cell:goes:'), id = row.name.slice(goes ? 10 : 6), run = db.prepare('SELECT state, slot FROM runs WHERE id=?').get(id);
      if (run && OPEN_RUN.includes(run.state)) {
        const cur = splitSlot(run.slot);
        db.prepare('UPDATE runs SET slot=? WHERE id=?').run(joinSlot(goes ? cur.place : row.value, goes ? true : cur.going), id);
      }
      db.prepare('DELETE FROM intake WHERE name=?').run(row.name);
    }
  }
  // Each send of one agent step to one machine (src/tries.mjs). The machine is a name the engine knows, never a slot kind; `lacked`
  // carries its reach, and no other end does. The needs are JSON from needsOf (src/needs.mjs).
  db.exec(`CREATE TABLE IF NOT EXISTS tries (id INTEGER PRIMARY KEY AUTOINCREMENT, run TEXT NOT NULL, step TEXT NOT NULL, n INTEGER NOT NULL, ticket TEXT,
    machine TEXT NOT NULL CHECK (machine IN ('engine Mac','other Mac') OR (substr(machine,1,5)='cell:' AND length(machine)>5)),
    sheet TEXT, needs TEXT CHECK (needs IS NULL OR json_valid(needs)), inputs TEXT, start INTEGER NOT NULL, "end" INTEGER,
    ended TEXT CHECK (ended IS NULL OR ended IN ('done','failed','lacked','cancelled','restart')), why TEXT,
    reach TEXT CHECK (reach IS NULL OR reach IN ('ticket','run')),
    CHECK ((ended IS 'lacked') = (reach IS NOT NULL)))`);
  // The history of refusals (written by earlier versions): one row for each ticket, machine and reason; its last time moves at most once an hour. Nothing reads it to decide.
  // One row for each start of a run that needs a Mac (src/mac-starts.mjs). Nothing reads it to decide.
  // One row for each start and go-on: the place taken and the places that could host it (src/route-order.mjs). Nothing reads it to decide.
  db.exec(`CREATE TABLE IF NOT EXISTS route_starts (run TEXT NOT NULL, kind TEXT NOT NULL, ticket TEXT NOT NULL, took TEXT NOT NULL, could TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (run, kind))`);
  if (!db.prepare('PRAGMA table_info(route_starts)').all().some(x => x.name === 'seen')) db.exec(`ALTER TABLE route_starts ADD COLUMN seen TEXT NOT NULL DEFAULT '{}'`);
  // One row for each reason a run fell to this Mac after the other Mac refused it (src/route-order.mjs noteFall). Nothing reads it to decide.
  db.exec(`CREATE TABLE IF NOT EXISTS here_falls (run TEXT NOT NULL, ticket TEXT NOT NULL, step TEXT NOT NULL, why TEXT NOT NULL, must INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (run, why))`);
  db.exec(`CREATE TABLE IF NOT EXISTS mac_starts (run TEXT PRIMARY KEY, ticket TEXT NOT NULL, machine TEXT NOT NULL, waited INTEGER NOT NULL, at INTEGER NOT NULL)`);
  db.exec(`CREATE TABLE IF NOT EXISTS slot_refusals (ticket TEXT NOT NULL, machine TEXT NOT NULL, reason TEXT NOT NULL, step TEXT, first INTEGER NOT NULL, last INTEGER NOT NULL, PRIMARY KEY (ticket, machine, reason))`);
  db.exec('CREATE INDEX IF NOT EXISTS tries_run ON tries (run, step, n)');
  db.exec('CREATE INDEX IF NOT EXISTS tries_open ON tries (ended) WHERE ended IS NULL');
  // The sheets of the machines (src/sheets.mjs): one row for each machine and hash of the needs fields and build; the same hash moves `at`.
  db.exec(`CREATE TABLE IF NOT EXISTS machine_sheets (id INTEGER PRIMARY KEY AUTOINCREMENT, machine TEXT NOT NULL, hash TEXT NOT NULL, body TEXT NOT NULL, sent INTEGER NOT NULL, at INTEGER NOT NULL)`);
  // What the run was started on (src/inputs.mjs, src/restart-gate.mjs): `inputs` is taken when the run ends (and moved by the engine's own later
  // writes to the ticket, rebaseRecord), `inputs_until` the time after which a person's words were left out of it; `allowed` is the rule
  // that let the run start: first, new job, or a to f.
  for (const c of ['inputs TEXT', 'inputs_until INTEGER', 'allowed TEXT']) if (!has('runs', c.split(' ')[0])) db.exec(`ALTER TABLE runs ADD COLUMN ${c}`);
  // An alarm's class (owner, wait or fix), its cause (the family plus what failed), whether anything acted on it and what, and when it
  // recovered in the last day (JSON list). Each part is added only when missing; the backfill is safe to run again: a standing alarm takes
  // its family as cause and its class from the table, and a wait alarm with no end time is cleared (its writer raises it again if it holds).
  if (!has('alarms', 'until')) db.exec('ALTER TABLE alarms ADD COLUMN until INTEGER');
  for (const [c, def] of [['class', 'TEXT'], ['cause', 'TEXT'], ['acted', 'INTEGER NOT NULL DEFAULT 0'], ['action', 'TEXT'], ['acted_at', 'INTEGER'], ['recovered_at', 'TEXT']])
    if (!has('alarms', c)) db.exec(`ALTER TABLE alarms ADD COLUMN ${c} ${def}`);
  for (const r of db.prepare(`SELECT key, count, until FROM alarms WHERE text<>'' AND cause IS NULL`).all()) {
    const cls = classOf(r.key);
    if (cls === 'wait' && r.until == null && r.count > 0) db.prepare(`UPDATE alarms SET count=0, text='recovered', class=?, cause=? WHERE key=?`).run(cls, familyOf(r.key), r.key);
    else db.prepare('UPDATE alarms SET class=?, cause=? WHERE key=?').run(cls, familyOf(r.key), r.key);
  }
  // A database from before the change keeps the old change trigger of the alarms table: swap it for the one that lets a repeat pass quietly.
  const trig = db.prepare(`SELECT sql FROM sqlite_master WHERE type='trigger' AND name='alarms_change_update'`).get();
  if (trig && !trig.sql.includes('OLD.count + 1')) {
    db.exec('DROP TRIGGER alarms_change_update');
    db.exec(changeTriggers('alarms')[1]);
  }
  // A commit's file names and message, as GitHub told them once (adapters/github.mjs): a commit never changes.
  db.exec('CREATE TABLE IF NOT EXISTS commit_files (repo TEXT NOT NULL, sha TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (repo, sha))');
  db.exec('CREATE TABLE IF NOT EXISTS question_views (ticket TEXT NOT NULL, round INTEGER NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (ticket, round))');
  // The done report of each outcome (schemas/report.json): one row per outcome, the newest written wins.
  db.exec(`CREATE TABLE IF NOT EXISTS reports (outcome TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('full','short')), at TEXT NOT NULL, body TEXT NOT NULL)`);
  // Each turn, pass and refusal of the limiter (src/limiter.mjs), with the service, the kind of write and the time.
  db.exec(`CREATE TABLE IF NOT EXISTS limiter_log (id INTEGER PRIMARY KEY AUTOINCREMENT, service TEXT NOT NULL, kind TEXT NOT NULL,
    event TEXT NOT NULL CHECK (event IN ('turn','pass','refusal')), at INTEGER NOT NULL)`);
  db.exec('CREATE INDEX IF NOT EXISTS limiter_log_at ON limiter_log (service, at)');
  // Each write that took a turn and failed for a reason other than the service's own limit, with its kind and its cause (src/limiter.mjs settle).
  db.exec(`CREATE TABLE IF NOT EXISTS limiter_faults (id INTEGER PRIMARY KEY AUTOINCREMENT, service TEXT NOT NULL, kind TEXT NOT NULL, run TEXT NOT NULL, cause TEXT NOT NULL, at INTEGER NOT NULL)`);
  // The run list in its own order (page): without it each page sorted every run (live 2026-12-24: 13,300 runs, 21 to 41 ms a page, about
  // six pages a second, a fifth of the engine's work).
  db.exec('CREATE INDEX IF NOT EXISTS runs_newest ON runs (started DESC, id)');
  // The tickets with a run that ended (runTickets), read from the index alone: each planning pass read every run row for it, 61 ms of
  // each pass on a live board (2026-12-25).
  db.exec('CREATE INDEX IF NOT EXISTS runs_ticket_state ON runs (ticket, state)');
  // The steps of one id (the proof of "fixes close when quiet" joins each fault to the step it names): with only the state index each such
  // join read every done step again, and the proof's query ran past 4 minutes on a live board of 173,000 steps (2026-12-27).
  db.exec('CREATE INDEX IF NOT EXISTS steps_id ON steps (id, state, at)');
  // The events a proof can wait for (eventsPast): the first planning pass after each start opened every ticket copy on the board to find
  // the closed ones, 3.8 s in which the engine answered nothing (live, 2026-12-25).
  // SQLite takes such an index only for a query that holds the same condition, so the list of types is the one of eventsPast.
  db.exec(`CREATE INDEX IF NOT EXISTS events_proof ON events (type) WHERE type IN (${PROOF_TYPES})`);
  db.exec(`CREATE INDEX IF NOT EXISTS events_closed ON events (type) WHERE type='ticket.upsert' AND json_extract(payload,'$.intent')='closed'`);
  // Each run's ask for a turn of a paced kind and the time its write went through: the wait is the difference (outcome-factory status --github-limit wait).
  db.exec(`CREATE TABLE IF NOT EXISTS limiter_asks (service TEXT NOT NULL, run TEXT NOT NULL, kind TEXT NOT NULL, asked INTEGER NOT NULL, opened INTEGER, PRIMARY KEY (service, run))`);
  // Each refused answer, each first good answer after one, each planted-refusal check and each time the guard allows a call again
  // (src/outbound.mjs, src/refused-call.mjs): the call's name, its target, the sign-in's name (never its value), the answer and the time.
  db.exec(`CREATE TABLE IF NOT EXISTS outbound_log (id INTEGER PRIMARY KEY AUTOINCREMENT, call TEXT NOT NULL, target TEXT NOT NULL, signIn TEXT NOT NULL DEFAULT 'login',
    event TEXT NOT NULL CHECK (event IN ('refused','good','allowed','planted')), answer TEXT, why TEXT, at INTEGER NOT NULL)`);
  db.exec('CREATE INDEX IF NOT EXISTS outbound_log_call ON outbound_log (call, target, id)');
  // A proof check (src/proof-read.mjs) and a waiting run (src/waiting.mjs) run beside their outcome's own run: one open run per ticket
  // counts every job but them, and a ticket has at most one open run of each.
  const one = db.prepare(`SELECT sql FROM sqlite_master WHERE type='index' AND name='runs_one_open'`).get()?.sql ?? '';
  if (!one.includes("NOT IN ('proof-check', 'waiting')")) db.exec(`DROP INDEX IF EXISTS runs_one_open; CREATE UNIQUE INDEX runs_one_open ON runs(ticket) WHERE state IN (${OPEN}) AND coalesce(job, '') NOT IN ('proof-check', 'waiting')`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS runs_one_check ON runs(ticket) WHERE state IN (${OPEN}) AND job = 'proof-check'`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS runs_one_waiting ON runs(ticket) WHERE state IN (${OPEN}) AND job = 'waiting'`);
  // The display layout of each work stream's graph (src/layout.mjs): one row per card, frame or note; the last write of a row wins.
  db.exec(`CREATE TABLE IF NOT EXISTS layout (stream TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('cards','frames','notes')), id TEXT NOT NULL,
    body TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (stream, kind, id))`);
}
// The outcome watch (src/watch.mjs): a line may be at wait, and carries its method, next look, wake events and date. A CHECK cannot
// change in place, so the table is rebuilt with its index and triggers; each line's date comes from the words of its text, if any.
function watchLines(db) {
  const cols = db.prepare('PRAGMA table_info(lines)').all();
  if (!cols.length || cols.some(x => x.name === 'due')) return;
  const KEPT = 'outcome,line,text,detail,state,value,evidence,run,at,change';
  db.exec(`CREATE TABLE lines_watch (outcome TEXT NOT NULL, line INTEGER NOT NULL, text TEXT NOT NULL, detail TEXT,
      state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','met','wait','not met')), value TEXT, evidence TEXT, run TEXT, at INTEGER, ${COUNT},
      method TEXT, next INTEGER, wake TEXT, due INTEGER, stopped INTEGER, PRIMARY KEY (outcome, line));
    INSERT INTO lines_watch (${KEPT}) SELECT ${KEPT} FROM lines;
    DROP TABLE lines;
    ALTER TABLE lines_watch RENAME TO lines;
    CREATE INDEX lines_change ON lines(change);
    ${changeTriggers('lines').join('\n    ')}`);
  const set = db.prepare('UPDATE lines SET due=? WHERE outcome=? AND line=?');
  for (const l of db.prepare('SELECT outcome, line, text FROM lines').all()) set.run(dueOf(l.text, Date.now()), l.outcome, l.line);
}
// Once, for a table that has dates and no `stopped` column: a null date meant "the owner stopped watching", so such a line is stopped.
// Every other line had a date even when its words gave none (stored plus 30 days), so each date is worked out again from the words.
// Kept as it is: a date "Watch 30 more days" set (30 days after the note of that answer), and a "within N days" date, which was counted
// from a storing time no row holds.
function stoppedApart(db) {
  db.exec('ALTER TABLE lines ADD COLUMN stopped INTEGER');
  db.exec('UPDATE lines SET stopped=1 WHERE due IS NULL');
  const answers = db.prepare(`SELECT at FROM entries WHERE ticket=? AND key LIKE 'watched:%'`);
  const set = db.prepare('UPDATE lines SET due=? WHERE outcome=? AND line=?');
  for (const l of db.prepare('SELECT outcome, line, text, due FROM lines WHERE due IS NOT NULL').all()) {
    if (answers.all(l.outcome).some(a => Math.abs(l.due - a.at - DEFAULT_POLICY.watchDays * DAY) < 60_000)) continue;
    const words = dueOf(l.text, 0);
    if (words === dueOf(l.text, 1)) set.run(words, l.outcome, l.line); // the two differ only for "within", which counts from the storing time
  }
}
// A Done-when line's key, and a child's tie flag: none, unknown or several when its title names no line of its outcome.
// After watchLines, which rebuilds the lines table with the columns it knows.
function lineKeys(db) {
  const has = (t, c) => db.prepare(`PRAGMA table_info(${t})`).all().some(x => x.name === c);
  if (!has('lines', 'key')) db.exec('ALTER TABLE lines ADD COLUMN key TEXT');
  if (!has('tickets', 'tie')) db.exec('ALTER TABLE tickets ADD COLUMN tie TEXT');
  // Why a line judged not met with no ticket waits (JSON: the line numbers it waits on, or "owner"); null on a record written before it.
  if (!has('lines', 'waits')) db.exec('ALTER TABLE lines ADD COLUMN waits TEXT');
  // A line's proof: its typed proof (src/proof-typed.mjs), written by the one proof writer (src/proof-write.mjs), never read from the
  // text: a read keeps it. Its After row, read from its text like its date (src/after.mjs; JSON, null when the line has none). Its proof
  // mark: the state the engine last gave its proof, with when counting began and the check-in the count restarted after (src/proof-watch.mjs).
  // Its edits: each change of its proof, [{ by, at, changes: [{ field, from, to }] }], oldest first (recount).
  for (const c of ['proof', 'after', 'mark', 'edits']) if (!has('lines', c)) db.exec(`ALTER TABLE lines ADD COLUMN ${c} TEXT`);
  // A line the owner's earlier answer waived or dropped (src/watch.mjs ownerAnswerFaults): { kind, ticket, round }. Its state is met,
  // so the outcome can close, and every reader that shows it says waived or dropped, never met. Null on every other line.
  if (!has('lines', 'settled')) db.exec('ALTER TABLE lines ADD COLUMN settled TEXT');
  // A line whose proof the owner took off (src/proof-remove.mjs): { by, at, reason }. The line keeps the reason and its check-ins; no check is scheduled.
  if (!has('lines', 'removed')) db.exec('ALTER TABLE lines ADD COLUMN removed TEXT');
  // Whether the owner stopped watching the line (1, else null); watchLines makes the column on a table it builds.
  if (!has('lines', 'stopped') && has('lines', 'due')) stoppedApart(db);
}
// The typed proof is the line's only proof (owner, 2026-12-20: the old text proofs were moved, then their system removed). A line's
// typed proof, kept in its own column beside the row read from the text, becomes its proof; a line with no typed proof has none. Each
// mark takes a state of the typed proof (src/proof-typed.mjs STATES): met stays met, a mark with a lock is locked, any other waits.
function typedOnly(db) {
  const has = c => db.prepare('PRAGMA table_info(lines)').all().some(x => x.name === c);
  if (!has('proof')) return; // a climb that left out the late columns (tests/late-columns.test.mjs): no proof to move
  if (has('typed')) { db.exec('UPDATE lines SET proof=typed'); db.exec('ALTER TABLE lines DROP COLUMN typed'); }
  else db.exec('UPDATE lines SET proof=NULL');
  db.exec('UPDATE lines SET mark=NULL WHERE proof IS NULL');
  // The old system's alarms about a proof text or a check-in the engine could not read go with it.
  db.exec(`DELETE FROM alarms WHERE key LIKE 'prooffault:%'`);
  const set = db.prepare('UPDATE lines SET mark=? WHERE outcome=? AND line=?');
  for (const r of db.prepare('SELECT outcome, line, mark FROM lines WHERE mark IS NOT NULL').all()) {
    let m; try { m = JSON.parse(r.mark); } catch { m = {}; }
    const state = m.state === 'met' ? 'met' : m.lock ? 'locked' : 'waiting';
    set.run(JSON.stringify({ state, reason: m.reason ?? null, ...(m.since != null ? { since: m.since } : {}), ...(m.from != null ? { from: m.from } : {}), ...(m.lock ? { lock: m.lock } : {}) }), r.outcome, r.line);
  }
}
export const MIGRATIONS = [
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
  `CREATE INDEX IF NOT EXISTS runs_state ON runs(state, claim_until);
  CREATE INDEX IF NOT EXISTS runs_ticket ON runs(ticket);
  CREATE INDEX IF NOT EXISTS events_handled ON events(handled, at);
  CREATE INDEX IF NOT EXISTS tickets_rank ON tickets(rank DESC, id);`,
  `ALTER TABLE runs ADD COLUMN owner TEXT;`,
  `ALTER TABLE tickets ADD COLUMN body TEXT;`,
  `ALTER TABLE tickets ADD COLUMN repo TEXT;`,
  `CREATE TABLE IF NOT EXISTS intake (name TEXT PRIMARY KEY, value TEXT NOT NULL);`,
  db => {
    db.exec(FROM_V030);
    // The Done-when lines of the tickets the database holds, read once; a later write of a ticket's text keeps them.
    for (const t of db.prepare('SELECT id, body FROM tickets').all())
      doneWhenDetail(t.body).forEach((l, i) => db.prepare('INSERT INTO lines (outcome,line,text,detail) VALUES (?,?,?,?)').run(t.id, i + 1, l.text, l.detail));
  },
  addExtras,
  watchLines,
  lineKeys,
  typedOnly,
  // A line with no date used to be one the owner stopped; now `stopped` says so. An older engine would read every line with no date as
  // stopped, so this takes a number of its own: an older engine then refuses the database, and a copy is taken before the climb. The
  // column itself comes with the late parts, which every climb ends with (climb).
  db => { if (db.prepare('PRAGMA table_info(lines)').all().some(x => x.name === 'typed')) typedOnly(db); },
];
/** Why a step was started again: the fixed list a loop report names. */
// Every key family of the intake table, declared once: the prefix (a name ending in ":" or "-" is a prefix; any other is one exact name),
// the file that owns it and the shape of its value. A write that does not fit the list is refused on a database in memory
// (the tests) and kept with one log line on a file; no two families may cover the same name (checkFamilies, run at every start).
const F = (prefix, owner, shape) => ({ prefix, owner, shape });
export const INTAKE_FAMILIES = [
  F('culprits:count', 'src/culprit-count.mjs', 'json'), F('pick-pairs-swept', 'src/picks.mjs', 'ms'), F('code-pictures-swept', 'src/pictures.mjs', 'ms'),
  F('faultfree:', 'src/fault-watch.mjs', 'json'), F('faultnote:', 'src/fixes.mjs', 'ms'),
  F('landlook:', 'src/fault-watch.mjs', 'text'), // written by older engines only; still read without a fault
  F('retry-post:', 'src/retry-close.mjs', 'flag'), F('retry-closed:', 'src/retry-close.mjs', 'flag'), F('retry-rule-since', 'src/retry-close.mjs', 'ms'),
  F('answer-post:', 'src/questions.mjs', 'flag'), F('qneed:', 'src/questions.mjs', 'json'), F('owner-redo:', 'src/questions.mjs', 'flag'),
  F('unneeded:', 'src/questions.mjs', 'ms'), F('budget:', 'src/actions-budget.mjs', 'json'), F('push:', 'src/push.mjs', 'json'),
  F('capacity', 'src/owner-alerts.mjs', 'ms'), F('runner-changes', 'src/caller.mjs', 'json'), F('lineReasons:', 'src/proof-write.mjs', 'json'),
  F('stayswhy:', 'src/old-marks.mjs', 'text'), F('waiting:', 'src/waiting.mjs', 'json'), F('failedat:', 'adapters/agent/cells.mjs', 'json'), F('lifted:', 'adapters/agent/cells.mjs', 'json'), F('enginewait:', 'adapters/agent/cells.mjs', 'text'), F('cell:moved:', 'src/place.mjs', 'text'), F('cell:goes:', 'src/place.mjs', 'ms'),
  F('place:', 'adapters/agent/remote.mjs', 'text'), F('direct:', 'adapters/agent/remote.mjs', 'text'), F('receiver:down', 'adapters/agent/remote.mjs', 'ms'),
  F('remote:', 'adapters/agent/remote.mjs', 'text'), F('boundhere:', 'src/old-marks.mjs', 'flag'), F('need:', 'src/old-marks.mjs', 'json'),
  F('needlog:', 'src/old-marks.mjs', 'json'), F('releases:shipped', 'src/releases-check.mjs', 'json'), F('intent:owed:', 'src/fixes.mjs', 'text'),
  F('proofsched:', 'src/proof-schedule.mjs', 'text'), F('proofwait:', 'src/proof-schedule.mjs', 'json'), F('proofwhy:', 'src/proof-why.mjs', 'text'),
  F('proofunread:', 'src/proof-unread.mjs', 'text'), F('proofprint:', 'src/proof-print.mjs', 'json'), F('prooflook:', 'src/proof-look.mjs', 'text'),
  F('ghpoll:', 'src/github-poll.mjs', 'json'), F('ghfact:', 'src/kept-facts.mjs', 'json'), F('github:', 'src/github-kernel.mjs', 'json'),
  F('page-load:', 'src/page-loads.mjs', 'json'), F('page-planted:', 'src/page-loads.mjs', 'json'), F('page-before:', 'src/page-loads.mjs', 'flag'),
  F('page-name:', 'src/pages.mjs', 'text'), F('page-of:', 'src/pages.mjs', 'text'), F('press:', 'src/page-press.mjs', 'json'),
  F('chat-press:', 'src/chat-presses.mjs', 'json'), F('planted-chat-', 'src/chat-plant.mjs', 'json'),
  F('chat-plant:runs', 'src/chat-plant.mjs', 'text'), F('chats-press:', 'src/chat-presses.mjs', 'json'), F('checkpress:', 'src/check-presses.mjs', 'json'), F('chats-opens:ticket:', 'src/chats-opens.mjs', 'text'), F('chats-run:', 'src/chats-runs.mjs', 'json'), F('chats-runs:', 'src/chats-runs.mjs', 'text'), F('chatcase:', 'src/chat-answers.mjs', 'json'), F('ask-cause:', 'src/ask-cause.mjs', 'text'),
  F('sheets:ask', 'src/sheets.mjs', 'ms'), F('sheets:update', 'src/sheets.mjs', 'json'), F('sheets:enginedrop', 'src/sheets.mjs', 'ms'), F('runbook-hash:', 'src/controller.mjs', 'hash'), F('cleared:', 'src/restart-gate.mjs', 'json'),
  F('cleared-dropped:', 'src/restart-gate.mjs', 'json'), F('slotwait:', 'src/router.mjs', 'ms'), F('farheld:', 'src/router.mjs', 'text'),
  F('heatwait:', 'src/router.mjs', 'ms'), F('noline:', 'src/router.mjs', 'ms'), F('moot:', 'src/moot.mjs', 'json'), F('keyed:', 'src/outcomes.mjs', 'flag'),
  F('send:', 'src/outcomes.mjs', 'json'), F('engine:version', 'src/engine.mjs', 'text'), F('engine:claude-login', 'src/controller.mjs', 'json'),
  F('engine:claude-credit', 'src/controller.mjs', 'json'), F('oldwait:', 'src/old-waits.mjs', 'text'), F('hook:', 'src/hook-health.mjs', 'ms'),
  F('noability-asked:', 'src/old-marks.mjs', 'json'), F('no-ability:', 'src/old-marks.mjs', 'json'), F('refusal:', 'src/refused-call.mjs', 'hash'),
  F('refusalparts:', 'src/refused-call.mjs', 'json'), F('engine-opened:', 'src/inputs.mjs', 'ms'), F('look-after:', 'src/runner.mjs', 'ms'),
  F('merges:', 'src/runner.mjs', 'json'), F('finished:', 'src/runner.mjs', 'json'), F('savedSig:', 'src/controller.mjs', 'hash'),
  F('saved:', 'adapters/agent/cli.mjs', 'json'), F('stopheld:', 'adapters/agent/cli.mjs', 'json'), F('alarmcause:', 'src/alarm-fix.mjs', 'json'),
  F('alarmdue:', 'src/alarm-fix.mjs', 'ms'), F('alarmhold:', 'src/alarm-fix.mjs', 'json'), F('alarmpass:', 'src/alarm-fix.mjs', 'ms'),
  F('alarm-unfiled:', 'src/alarm-fix.mjs', 'json'), F('macwait:', 'src/mac-starts.mjs', 'json'), F('idlewait:', 'src/idle-wait.mjs', 'json'), F('stop-causes-since', 'src/stops-count.mjs', 'ms'),
  F('status-causes-since', 'src/stops-count.mjs', 'ms'), F('causes-since', 'src/cause.mjs', 'ms'), F('cause:', 'src/cause.mjs', 'json'),
  F('learn', 'src/lessons.mjs', 'text'), F('look:', 'src/watch.mjs', 'json'), F('lookStream:', 'src/watch.mjs', 'text'), F('lookDeadline:', 'src/watch.mjs', 'ms'),
  F('watch:', 'src/watch.mjs', 'json'),
  F('missed:', 'src/watch.mjs', 'ms'), F('homeless', 'src/intake.mjs', 'json'), F('periodic:', 'src/intake.mjs', 'ms'),
  F('rescan:', 'src/intake.mjs', 'text'), F('writeaudit:', 'src/write-audit.mjs', 'json'), F('stop:why:', 'src/main-red.mjs', 'json'),
  F('pull:', 'src/pull-record.mjs', 'json'), F('pullbranch:', 'src/pull-record.mjs', 'json'), F('pullaway:', 'src/pull-record.mjs', 'flag'),
  F('openpulls:', 'src/stale-prs.mjs', 'json'), F('pullcounts', 'src/pull-counts.mjs', 'json'),
  F('stepfail:', 'src/step-fails.mjs', 'json'), F('stephandled:', 'src/step-fails.mjs', 'json'), F('landing-hold-freed:', 'src/step-fails.mjs', 'ms'), F('version-rerun:', 'src/until.mjs', 'ms'),
  F('plan:', 'src/filing-door.mjs', 'json'), F('filing:', 'src/filing-door.mjs', 'text'),
  F('unfiled-named', 'src/unstick.mjs', 'json'), F('stream-set:', 'src/unstick.mjs', 'json'), F('cells:limit:', 'src/slot-counts.mjs', 'ms'),
  F('status:asked:', 'src/controller.mjs', 'ms'), F('pickwait:', 'src/controller.mjs', 'ms'), F('restart-spread:', 'src/controller.mjs', 'json'),
  F('mainred:', 'src/main-red.mjs', 'text'), F('mainwait:', 'src/main-red.mjs', 'ms'), F('parked-by-hand:', 'src/hand-park.mjs', 'ms'),
  F('burst:', 'adapters/agent/railway.mjs', 'text'), F('cellsave:', 'adapters/agent/cells.mjs', 'json'), F('pushfaults:', 'adapters/agent/cells.mjs', 'text'),
  F('report:', 'src/report.mjs', 'text'), F('livecheck:', 'src/live-check.mjs', 'json'), F('linear:', 'adapters/tracker/linear.mjs', 'text'),
  F('github-issues:', 'adapters/tracker/github-issues.mjs', 'json'), F('limiter:', 'src/limiter.mjs', 'json'), F('tracker:', 'adapters/tracker/core.mjs', 'json'),
  F('page-cursor', 'src/page-loads.mjs', 'text'), F('lastmsg:', 'adapters/agent/cli.mjs', 'text'), F('lastacts:', 'adapters/agent/cli.mjs', 'text'),
  F('remote-answer:', 'adapters/agent/cli.mjs', 'json'), F('remote-noanswer:', 'adapters/agent/cli.mjs', 'json'), F('line-links:', 'src/line-links.mjs', 'json'),
  F('build-filing:', 'src/end-checks.mjs', 'json'), F('unfinished:', 'src/fixes.mjs', 'text'), F('diagnose:', 'src/fixes.mjs', 'text'),
  F('unchanged:', 'src/controller.mjs', 'json'), F('left:', 'adapters/agent/remote.mjs', 'text'),
  F('filelist:', 'src/ticket-files.mjs', 'json'), F('upload:', 'src/ticket-files.mjs', 'flag'), F('look-route:', 'src/look-route.mjs', 'json'),
  F('livefollow:', 'src/live-follow.mjs', 'json'), F('question-state:', 'src/db.mjs', 'text'), F('linear-id:', 'adapters/tracker/linear.mjs', 'text'),
  F('stopped:', 'adapters/agent/cli.mjs', 'json'), F('refused-push:', 'adapters/agent/cli.mjs', 'text'), F('packtry:', 'adapters/agent/remote.mjs', 'json'),
  F('chatboot:', 'src/chat-service.mjs', 'text'), F('line-links', 'src/line-links.mjs', 'text'), F('stops:selftest', 'src/stops-unsaved.mjs', 'json'),
  F('herewait:', 'src/here-wait.mjs', 'ms'), F('herelast', 'src/here-wait.mjs', 'text'), F('herequeue', 'src/here-wait.mjs', 'json'),
  F('alarm:', 'src/fixes.mjs', 'text'), F('pause:', 'src/pause-record.mjs', 'json'), F('update:last', 'bin/of.mjs', 'ms'), F('home-opens:n', 'bin/of.mjs', 'json'),
];
// One check of an entry's body against the shape of its kind: addEntry, rewriteEntry and patchEntry all run it.
function assertBody(kind, body) {
  const shape = SCHEMAS.entry.$defs[kind];
  if (!shape) throw new Error(`an entry kind is not known: ${kind}`);
  const bad = validate(shape, body);
  if (bad.length) throw Object.assign(new Error(`invalid ${kind} entry body: ${bad.map(x => `${x.path}: ${x.message}`).join('; ')}`), { errors: bad });
}
// The shape of a stored value, one check for each shape word of a family: '' when it fits, else why not.
const SHAPE_CHECKS = {
  json: v => { try { JSON.parse(v); return ''; } catch { return 'not JSON'; } },
  ms: v => (/^\d+$/.test(v) ? '' : 'not a whole number of milliseconds'),
  flag: v => (v === '1' ? '' : 'not 1'),
  hash: v => (v.length ? '' : 'empty'),
  text: () => '',
};
const covers = (f, name) => (/[:-]$/.test(f.prefix) ? name.startsWith(f.prefix) : name === f.prefix);
// The family that owns a name, or null.
export const ownerOfKey = name => INTAKE_FAMILIES.find(f => covers(f, String(name))) ?? null;
// The pairs of families that cover a common name, as lines: [] when each name has one owner.
export function checkFamilies(list = INTAKE_FAMILIES) {
  const bad = [];
  list.forEach((a, i) => list.slice(i + 1).forEach(b => { if (covers(a, b.prefix) || covers(b, a.prefix)) bad.push(`${a.prefix} (${a.owner}) overlaps ${b.prefix} (${b.owner})`); }));
  return bad;
}
export const START_WHY = ['first', 'restart', 'resume', 'answer', 'send-back', 'retry', 'redo'];
// The two reads of the run list: every running run (index runs_state, a few rows), then the newest others (index runs_newest, skipping the few running).
export const RUN_PAGE_SQL = {
  active: `SELECT * FROM runs WHERE state='running' ORDER BY started DESC, id`,
  others: `SELECT * FROM runs WHERE state IS NOT 'running' ORDER BY started DESC, id LIMIT ? OFFSET ?`,
};
const RUN_SQL = 'SELECT * FROM runs WHERE id=?', RUNS_OF_SQL = 'SELECT * FROM runs WHERE ticket=? ORDER BY started, id';
const marks = list => list.map(() => '?').join(',');
const runsInSql = states => `SELECT * FROM runs WHERE state IN (${marks(states)})`;
const alarmsSql = tickets => `SELECT * FROM alarms WHERE count>0 AND text<>'' ${tickets.length ? `AND ticket IN (${marks(tickets)})` : ''} ORDER BY last DESC, key`;
const RUNBOOK_HASH_SQL = 'SELECT runbook_hash h FROM runs WHERE id=?';
// The first name past every name that starts with the prefix, in SQLite's order (by code point): the prefix with its last code point
// plus one. The surrogates are no code points of a name, and nothing comes after the last one, so that one takes a longer end.
function pastPrefix(prefix) {
  const points = Array.from(prefix), last = points.pop().codePointAt(0);
  if (last === 0x10ffff) return `${prefix}\u{10ffff}`;
  return points.join('') + String.fromCodePoint(last === 0xd7ff ? 0xe000 : last + 1);
}
const LINE_COLS = 'line, key, text, detail, state, value, evidence, run, at, method, next, wake, due, stopped, waits, proof, after, mark, edits, settled, removed';
const ON_CLOSED = new Set(['report', 'proof-check', 'filing']);
const JSON_COLS = ['waits', 'proof', 'after', 'mark', 'edits', 'settled', 'removed'];
// A line row as readers see it: its wait reason, proof and After keys parsed. Stored as JSON text, so a row read back compares and writes as stored.
export const lineRow = r => ({ ...r, ...Object.fromEntries(JSON_COLS.filter(c => r[c] != null).map(c => [c, JSON.parse(r[c])])) });
const waitsText = w => (w == null ? null : JSON.stringify(w));
// A line's After row (the keys, or { reason }); null with none. The row sits under the line as one of its detail rows; `rows` keeps
// them one to a line, as written.
function afterOf(text, rows) {
  const a = readAfter(`${text}\n${rows ?? ''}`);
  return a.reason ? { reason: a.reason } : a.after.length ? a.after : null;
}
// A line's check-ins are entries on its outcome, of kind sample (the stored name, kept so older rows still read), keyed by the line (its key, else its number) and the time the proof was made.
const sampleLine = l => l.key ?? `#${l.line}`;
const SAID = '@said', SHOWN = '@shown', SHOWN_SAVES = 20; // the two mixed lists of entryRows, beside its kinds
const samplePrefix = (outcome, l) => `sample:${outcome}:${sampleLine(l)}:`;
// Sample entries as check-ins, oldest proof first, each once with `got`: the last time a look returned it, and what that look said. A
// proof with a window (`first`) keeps what the first look said: a miss inside its window is never read away. Manual ones only with `manual`.
function gatherCheckIns(entries, manual = false, first = false) {
  const by = new Map();
  for (const e of entries) {
    if (e.body?.manual && !manual) continue;
    const k = e.key.split('@')[0], was = by.get(k);
    if (was && typeof e.body?.skipped === 'string') continue;
    if (!was || (!first && e.at >= was.got)) by.set(k, { ...e.body, got: e.at });
    else was.got = Math.max(was.got, e.at);
  }
  return [...by.values()].sort((a, b) => a.made - b.made);
}
// A changed proof never deletes a check-in. The line's new mark and edits after its stored proof becomes `proof`,
// by `by` at `at`: a new source or machine makes every earlier check-in history (the count restarts after `at`); a new target judges
// the stored check-ins again, those since the last source change; any other change (window, trigger) keeps the mark. The edit, with
// what changed (`changes`), is added to the line's edits; a first proof is no edit.
// The fields of a proof that only a reader uses: a save that sends none keeps the line's while what it counts (target and source) stays.
const READER_FIELDS = ['measure', 'kind', 'items'];
// The proof as an edit of `was` would store it.
export function keptProof(was, proof) {
  if (proofChanges(was, proof).some(c => c.field === 'target' || c.field === 'source')) return proof;
  return { ...proof, ...Object.fromEntries(READER_FIELDS.filter(k => was?.[k] && !(k in proof)).map(k => [k, was[k]])) };
}
// Whether an edit of line `l` opens it again: its proof met it, and its source or machine is now another.
export const editReopens = (l, proof) => !!l.proof && l.state === 'met' && !!l.evidence?.startsWith('its proof met')
  && proofChanges(l.proof, proof).some(c => c.field === 'source' || c.field === 'readOn');
const countedBy = p => (p ? { target: p.target, source: p.source, readOn: p.readOn } : null);
const SOURCE_FIELDS = ['source', 'readOn'];
export function recount(l, proof, changes, by, at) {
  const m = countedBy(proof), w = countedBy(l.proof ?? null), kept = { ...(l.mark?.done != null ? { done: l.mark.done } : {}), ...(l.mark?.merged != null ? { merged: l.mark.merged } : {}) };
  const edits = l.proof && changes.length ? [...(l.edits ?? []), { by, at, changes }] : l.edits ?? null;
  if (!w || JSON.stringify(m) === JSON.stringify(w)) return { mark: l.mark ?? null, edits };
  if (JSON.stringify([m.source, m.readOn]) !== JSON.stringify([w.source, w.readOn])) return { mark: { since: at, from: at, ...kept }, edits };
  const src = Math.max(...(l.edits ?? []).filter(e => e.changes.some(c => SOURCE_FIELDS.includes(c.field))).map(e => e.at)), since = l.mark?.since;
  const mark = { ...(since != null ? { since } : {}), ...(Number.isFinite(src) ? { from: src } : {}), ...kept };
  return { mark: Object.keys(mark).length ? mark : null, edits };
}
const madeAt = m => (typeof m === 'number' ? m : typeof m === 'string' ? Date.parse(m) : NaN);
const PENDING_LINE_MS = 7 * 24 * 3600 * 1000;
export const SCHEMA_VERSION = MIGRATIONS.length;

// The database holds the only copy of the decision records, so VACUUM INTO copies are kept in <db>.snapshots/: one before a
// migration climb, the rest on a timer (bin/of.mjs).
const KEEP = 5, KEEP_DAYS = 7, COMMIT_DAYS = 30;
const snapDir = path => `${path}.snapshots`;
// A copy is <time>-v<schema>.db, or <time>-v<schema>.db.gz once packed. A full copy whose packed one exists is not listed.
const COPY = /^(\d+-v\d+\.db)(\.gz)?$/;
const copiesIn = dir => {
  try {
    const names = readdirSync(dir), packed = new Set(names.filter(f => f.endsWith('.gz')).map(f => f.slice(0, -3)));
    return names.filter(f => COPY.test(f) && (f.endsWith('.gz') || !packed.has(f))).sort().reverse().map(f => join(dir, f));
  } catch { return []; }
};
export const snapshots = path => copiesIn(snapDir(path));
// The path a new copy takes once it is whole. It is written as <name>.part first.
function newCopy(path, version, at = Date.now()) {
  const dir = snapDir(path);
  mkdirSync(dir, { recursive: true });
  return join(dir, `${String(at).padStart(15, '0')}-v${version}.db`);
}
// The copy before a climb. It is taken inside open, from a file that open has just checked.
function snapshot(db, path, version) {
  const to = newCopy(path, version), tmp = `${to}.part`;
  const drop = () => { rmSync(tmp, { force: true }); rmSync(`${tmp}-journal`, { force: true }); };
  drop();
  try { db.exec(`VACUUM INTO '${tmp.replaceAll("'", "''")}'`); cover(path, tmp, basename(to)); } catch (e) { drop(); throw e; }
  renameSync(tmp, to);
  return to;
}
// The child ends itself when its parent is gone (a kill or a crash runs no exit handler) or its time is up. A thread of its own
// watches, as VACUUM INTO and quick_check hold the thread they run on.
const WATCH = `const alive = ${runs};
const { parent, limit } = require('node:worker_threads').workerData;
const end = () => process.kill(process.pid, 'SIGKILL');
setTimeout(end, limit);
setInterval(() => { if (alive(parent) && process.ppid === parent) return; end(); }, 500);`;
// The work of one child process at the lowest priority, so it never holds the event loop of the caller. With a second path it first
// copies the file there (VACUUM INTO reads one committed state, and writers go on meanwhile), checks the copy and links the stored
// files that its emptied rows point to (cover in src/blobs.mjs). It then runs the damage check (quick_check) on the file itself: a
// copy is built anew, so damage in the page map of the file does not show in it.
const CHILD = `const { DatabaseSync } = require('node:sqlite');
const [parent, limit, file, to, name, blobs, copyTo] = process.argv.slice(1);
new (require('node:worker_threads').Worker)(${JSON.stringify(WATCH)}, { eval: true, workerData: { parent: Number(parent), limit: Number(limit) } }).unref();
require('node:fs').statSync(file); // a missing file is never made here
const open = path => { const db = new DatabaseSync(path); db.exec('PRAGMA busy_timeout=5000'); return db; };
// null for a whole file, else the reason. A copy must also be there, with bytes and its schema version: an open makes a missing
// file, and quick_check calls an empty one ok.
const check = (path, copy) => {
  const size = copy && require('node:fs').statSync(path).size; // throws for a missing copy, before the open
  if (size === 0) return 'is empty';
  try {
    // Not opened read-only: quick_check then leaves out the CHECK rules. query_only still refuses every write.
    const db = open(path);
    db.exec('PRAGMA query_only=ON');
    const r = db.prepare('PRAGMA quick_check').all().map(x => Object.values(x)[0]);
    const unmarked = copy && r[0] === 'ok' && !(db.prepare("SELECT 1 FROM pragma_table_info('meta')").get() && db.prepare("SELECT 1 FROM meta WHERE key='version'").get());
    db.close();
    if (unmarked) return 'holds no schema version';
    return r.length === 1 && r[0] === 'ok' ? null : 'failed its integrity check (' + r.slice(0, 3).join('; ').replace(/\\s+/g, ' ') + ')';
  } catch (e) {
    if (![11, 26].includes(e.errcode & 255)) throw e; // only a damaged file or one that is no database says so: a lock or a full disk is no damage
    return 'cannot be read (' + e.message + ')';
  }
};
const said = { lost: [] }, told = e => ({ message: e.message, code: e.code, errcode: e.errcode, errstr: e.errstr });
(async () => {
  if (to) try { const db = open(file); db.prepare('VACUUM INTO ?').run(to); db.close(); said.copy = check(to, true); } catch (e) { said.failed = told(e); }
  if (to && !said.failed && !said.copy) try { (await import(blobs)).cover(file, to, name, { copyTo, lost: h => said.lost.push(h) }); } catch (e) { said.uncovered = told(e); }
  said.file = check(file);
  console.log(JSON.stringify(said));
})();`;
// The child writes to two files, not to pipes: with no free file handle node leaves its two pipes open for good when the start
// fails, and they keep the caller alive. Opening the files first makes a lack of handles a plain error here.
let checks = 0;
function inChild(args, what, { timeout, onChild = null, onExit = null }) {
  return new Promise((ok, no) => {
    const stem = join(tmpdir(), `damage-${process.pid}-${++checks}-${Date.now()}`), files = [`${stem}.out`, `${stem}.err`];
    let fds = [];
    const clean = () => { fds.forEach(fd => { try { closeSync(fd); } catch { /* shut already */ } }); fds = []; files.forEach(f => rmSync(f, { force: true })); };
    let child;
    try {
      fds = files.map(f => openSync(f, 'wx'));
      child = spawn(process.execPath, ['--no-warnings', '-e', CHILD, String(process.pid), String(timeout), ...args], { stdio: ['ignore', fds[0], fds[1]], timeout, killSignal: 'SIGKILL' });
    } catch (e) { clean(); return no(Object.assign(new Error(`${what} could not start: ${e.message}`), { code: e.code, syscall: e.syscall })); }
    // First of all: with no free file handle the child has no pid, only this event.
    child.on('error', e => { process.off('exit', end); clean(); no(Object.assign(new Error(`${what} could not start: ${e.message}`), { code: e.code, syscall: e.syscall })); });
    try { setPriority(child.pid, 19); } catch { /* the child runs at the normal priority */ }
    const end = () => { child.kill('SIGKILL'); onExit?.(); }; // a caller that exits takes the child, and its half file, with it
    process.once('exit', end);
    fds.forEach(fd => closeSync(fd)); fds = []; // the child holds its own copies
    onChild?.(child);
    child.on('close', (code, signal) => {
      process.off('exit', end);
      const read = f => { try { return readFileSync(f, 'utf8'); } catch { return ''; } };
      const out = read(files[0]), err = read(files[1]);
      clean();
      if (code === 0 && out.trim()) return ok(JSON.parse(out));
      no(new Error(`${what} did not end (${signal ?? `exit ${code}`}${err ? `: ${err.trim().split('\n').find(l => /Error\b/.test(l)) ?? ''}` : ''})`));
    });
  });
}
// Resolves to null for a whole file and to the reason for a damaged one; it throws when the check did not run to its end.
export const checkDamage = async (file, { timeout = 10 * 60_000, onChild = null } = {}) => (await inChild([file], `the damage check of ${file}`, { timeout, onChild })).file;
// The longest one copy and its checks may take. A half file written less than this ago may belong to a copy that another process
// is still making, so only an older one is a leftover. A name that holds the process number of its maker is one at once when that
// process is gone: an engine that is killed again and again would else fill the disk.
const COPY_LIMIT = 30 * 60_000;
// Removes what earlier copies left: half files and a copy that failed its check. No copy that any list shows has such a name.
const LEFT = /^\d+-v\d+\.db(\.gz|\.files)?(\.\d+)?\.(part(-journal|-wal|-shm)?|bad)$/;
// The age counts both ways: a half file dated in the future (the clock was set back) is no newer than one that old.
function beingMade(dir, f) {
  const maker = /\.(\d+)\.part/.exec(f)?.[1];
  return f.includes('.part') && (!maker || runs(+maker)) && Math.abs(Date.now() - statSync(join(dir, f), { throwIfNoEntry: false })?.mtimeMs) < COPY_LIMIT;
}
// Is a copy being made in this folder, by any process? Its half file is there before it reads the database, and until its list of
// stored files is whole and it has its name. Until then nobody else knows which files it needs, so none is removed.
const copying = dir => { try { return readdirSync(dir).some(f => /^\d+-v\d+\.db(\.\d+)?\.part$/.test(f) && beingMade(dir, f)); } catch { return false; } };
function sweep(dir) {
  try { for (const f of readdirSync(dir)) if (LEFT.test(f) && !beingMade(dir, f) && ![...busy].some(p => join(dir, f).startsWith(p))) rmSync(join(dir, f), { force: true }); } catch { /* no folder yet */ }
}
// The whole copies of a damaged live file, newest first.
const heldIn = (dir, end = '.db.held') => { try { return readdirSync(dir).filter(f => f.endsWith(end)).sort().reverse(); } catch { return []; } };
// A copy counts as good only after its damage check and once the stored files it needs are linked: until then it stays a .part, which no list, prune, pack or mirror reads as a copy.
// It throws when the copy or the live file fails, and the older copies then stay as they are. A copy that fails is kept aside as
// <name>.bad. A whole copy of a damaged live file may hold the newest rows: it is kept aside as <name>.held (the newest such one only,
// for KEEP_DAYS days, also when later copies pass: they may come from an older file that was restored). The leftovers go first: a full disk must get their space back before the copy needs it.
// A .held copy keeps its list of stored files, so prune leaves those too. `lost` is told of each stored file that no place holds.
async function checkedSnapshot(path, version, copyTo, lost) {
  for (const dir of [snapDir(path), copyTo]) if (dir) sweep(dir);
  const to = newCopy(path, version), part = `${to}.${process.pid}.part`, dir = snapDir(path);
  const drop = () => { for (const end of ['', '-journal', '-wal', '-shm']) rmSync(`${part}${end}`, { force: true });
    if (!existsSync(to) && !existsSync(`${to}.held`)) for (const end of ['', '.part']) rmSync(`${to}.files${end}`, { force: true }); // the list of a copy that did not come to be
  };
  busy.add(to); // prune leaves the files of a copy in work
  try {
    const said = await inChild([path, part, basename(to), new URL('./blobs.mjs', import.meta.url).href, copyTo ?? ''], 'the snapshot', { timeout: COPY_LIMIT, onExit: drop });
    said.lost.forEach(lost);
    const failed = ({ message, ...codes }, text = message) => Object.assign(new Error(text), codes); // the codes tell a short fault (a full disk) from others (src/error-kind.mjs)
    const live = said.file && `the work database ${said.file}`;
    if (said.failed) throw failed(said.failed, live ? `${live}, and no copy of it could be taken (${said.failed.message})` : undefined);
    if (said.copy) {
      renameSync(part, `${to}.bad`);
      throw new Error(`${live ? `${live}, and ` : ''}the new snapshot ${said.copy}: it is kept as ${to}.bad, and the older snapshots stay`);
    }
    if (live) {
      for (const f of heldIn(dir)) rmSync(join(dir, f), { force: true });
      renameSync(part, `${to}.held`);
      throw new Error(`${live}: the copy taken from it is kept as ${to}.held${said.uncovered ? ` (its stored files are not all beside it: ${said.uncovered.message})` : ''}, and the older snapshots stay`);
    }
    if (said.uncovered) throw failed(said.uncovered, `the stored files of the new snapshot could not be kept beside it (${said.uncovered.message}): it is dropped, and the older snapshots stay`);
    renameSync(part, to);
    return to;
  } finally { busy.delete(to); drop(); }
}
// What a folder of copies keeps: the newest KEEP, the newest pre-migration copy (one from an older schema version) and
// the newest copy of each of the last KEEP_DAYS days; an older .held copy and the leftovers (sweep) go too.
function prune(dir, now = Date.now()) {
  const files = copiesIn(dir), at = f => Number(basename(f).split('-')[0]), days = new Set();
  const keep = new Set([...files.slice(0, KEEP), files.find(f => Number(/-v(\d+)\.db(\.gz)?$/.exec(f)[1]) < SCHEMA_VERSION)]);
  const age = f => Math.floor(now / DAY) - Math.floor(at(f) / DAY);
  for (const f of heldIn(dir)) if (age(f) >= KEEP_DAYS) rmSync(join(dir, f), { force: true });
  for (const f of files) { const d = age(f); if (d < KEEP_DAYS && !days.has(d)) { days.add(d); keep.add(f); } }
  for (const f of files) if (!keep.has(f)) rmSync(f, { force: true });
  // A full copy that a packed one replaced is dropped only here, after the packed one was read back (pack below).
  sweep(dir);
  // The stored files that no copy kept here points to. A .bad copy has no list, so every file stays while there is one.
  if (!copying(dir)) sweepCopies(dir, [...copiesIn(dir), ...[...heldIn(dir), ...heldIn(dir, '.db.bad')].map(f => join(dir, f))]);
}
// Packing: a full copy becomes a gzip file at the lowest priority and with the memory of one gzip stream. The packed file is
// written beside it as .part, read back whole (gzip -t checks every block and the length), renamed, and only then is the full
// copy removed. A machine with no gzip keeps the full copy, which is still a good copy.
const busy = new Set(); // copies that are being checked or packed
const run = (cmd, args, io) => spawn(process.platform === 'win32' ? cmd : 'nice', process.platform === 'win32' ? args : ['-n', '19', cmd, ...args], io);
const exited = child => new Promise((ok, no) => { child.on('error', no); child.on('close', code => (code === 0 ? ok() : no(new Error(`${basename(child.spawnargs.at(-1))} exited ${code}`)))); });
export async function pack(file) {
  if (!/\.db$/.test(file) || !existsSync(file) || busy.has(file)) return null;
  busy.add(file);
  const to = `${file}.gz`, part = `${to}.part`;
  try {
    const out = openSync(part, 'w');
    try { await exited(run('gzip', ['-9c', file], { stdio: ['ignore', out, 'ignore'] })); } finally { closeSync(out); }
    await exited(run('gzip', ['-t', part], { stdio: 'ignore' }));
    renameSync(part, to);
    rmSync(file, { force: true });
    return to;
  } catch (e) { rmSync(part, { force: true }); return null; } finally { busy.delete(file); }
}
export const packAll = async dir => { const done = []; for (const f of copiesIn(dir)) if (!f.endsWith('.gz')) { const to = await pack(f); if (to) done.push(to); } return done; };
// Restores a copy (full or packed) to a database file and checks it; it throws when the copy does not pass.
export function restore(file, to) {
  rmSync(to, { force: true });
  if (file.endsWith('.gz')) {
    const out = openSync(to, 'w');
    try { const r = spawnSync('gzip', ['-dc', file], { stdio: ['ignore', out, 'pipe'] }); if (r.status !== 0) throw new Error(`the packed copy cannot be read: ${r.stderr || r.error}`); } finally { closeSync(out); }
  } else copyFileSync(file, to);
  const db = new DatabaseSync(to);
  try { const r = db.prepare('PRAGMA integrity_check').all().map(x => Object.values(x)[0]); if (r.length !== 1 || r[0] !== 'ok') throw new Error(`the copy failed its integrity check (${r.slice(0, 3).join('; ')})`); } finally { db.close(); }
  restoreFiles(file, to);
  return to;
}
// The second folder: each copy with the stored files it points to, those first. The steps are the file copies, run at once or
// (by the engine) off its loop; a null is no copy but a pause, for the engine's loop.
function* mirrored(path, dir) {
  mkdirSync(dir, { recursive: true });
  const seen = new Set();
  for (const f of snapshots(path)) { if (busy.has(f)) continue; yield* mirrorSteps(snapDir(path), dir, f, seen); const to = join(dir, basename(f)); if (!existsSync(to)) yield [f, to]; }
  // A full copy that an earlier run mirrored stays hidden once its packed copy is there: it goes after that copy was read back.
  for (const f of readdirSync(dir)) if (f.endsWith('.db.gz') && existsSync(join(dir, f.slice(0, -3))) && spawnSync('nice', ['-n', '19', 'gzip', '-t', join(dir, f)], { stdio: 'ignore' }).status === 0) rmSync(join(dir, f.slice(0, -3)), { force: true });
  prune(dir);
}
const mirror = (path, dir) => { for (const step of mirrored(path, dir)) if (step) copyWhole(...step); };
const mirrorAsync = async (path, dir) => { for (const step of mirrored(path, dir)) await (step ? copyWholeAsync(...step) : new Promise(ok => setImmediate(ok))); };
// A database that is not whole is never replaced by a fresh one: the engine refuses to start and names the newest copy.
function refuse(path, why, copyTo = null) {
  const newest = snapshots(path)[0], held = heldIn(snapDir(path))[0], stored = join(snapDir(path), 'files');
  const files = existsSync(stored) ? `, and copy the stored files with cp -R "${stored}/." "${filesDir(path)}/"` : '';
  const second = copyTo ? `; a second copy of both is in ${copyTo}${files ? ` and ${join(copyTo, 'files')}` : ''}` : '';
  const later = held && (!newest || held > basename(newest)) ? `. ${join(snapDir(path), held)} is newer and holds later rows (a whole copy of the damaged file): keep it, or restore it in place of the snapshot${newest ? '' : files}` : '';
  throw new Error(`the work database ${path} ${why}; ${newest ? `restore the newest snapshot: stop the engine, then ${newest.endsWith('.gz') ? `unpack ${newest} to ${path} with gzip -dc` : `copy ${newest} to ${path}`} and delete ${path}-wal and ${path}-shm${files}${second}` : 'no snapshot exists'}${later}`);
}
// The damage check reads the whole file, so only the engine start runs it (and an opener that is about to climb, which never
// migrates a damaged file). A job process or a command skips it: the engine checked at its start, and checks each hourly snapshot.
// Every opener refuses a missing file that has snapshots: that test is cheap.
function checkWhole(db, path, existed, check, copyTo) {
  if (!existed) { if (snapshots(path).length) refuse(path, 'is missing but snapshots of it exist', copyTo); return; }
  if (!check && Number(metaOf(db, 'version')) % MARK === SCHEMA_VERSION) return; // the number is raised by MARK while rows are emptied
  let r;
  try { r = db.prepare('PRAGMA quick_check').all().map(x => Object.values(x)[0]); } catch (e) { refuse(path, `cannot be read (${e.message})`, copyTo); }
  if (r.length !== 1 || r[0] !== 'ok') refuse(path, `failed its integrity check (${r.slice(0, 3).join('; ')})`, copyTo);
}
// A meta value, or null when there is none or it cannot be read (a new or old database with no meta table, or a damaged one).
function metaOf(db, key) { try { return db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value ?? null; } catch { return null; } }
// The engine start leaves this mark once the passes of open have run: the hash of this file, so other code never matches it. A job
// process of the same code then skips the passes whose result no later write can undo (the shape, report titles, unheld fixes).
// Read as the module loads: a newer file written under a running engine must not pass for the code it runs.
const CODE = createHash('sha256').update(readFileSync(new URL(import.meta.url))).digest('hex');

// The step-by-step chain that v0.3.1 to v0.3.5 shipped ended at 33. Such a database has the tables already: it takes the
// columns that chain lacked and this build's triggers in place of its own, and then carries this build's number. Those releases
// are still public with their package and app, so an install of one still writes 33 to 36 and updates to this build.
const RELEASED = 33, RELEASED_LAST = 36; // a database an older build took on to 36 (paused, act, question_views) is released too
const isReleased = v => v >= RELEASED && v <= RELEASED_LAST;
function fromReleased(db) {
  for (const { name } of db.prepare(`SELECT name FROM sqlite_master WHERE type='trigger'`).all()) db.exec(`DROP TRIGGER "${name}"`);
  addExtras(db);
  const has = (t, c) => db.prepare(`PRAGMA table_info(${t})`).all().some(x => x.name === c); // a build that went on to 36 may hold some of them already
  if (!has('tickets', 'labels')) db.exec(`ALTER TABLE tickets ADD COLUMN labels TEXT NOT NULL DEFAULT '[]'`);
  if (!has('alarms', 'until')) db.exec('ALTER TABLE alarms ADD COLUMN until INTEGER');
  db.exec(`
    UPDATE runs SET state='superseded' WHERE state='paused';
    ${PR_KEYS}
    CREATE INDEX IF NOT EXISTS events_ticket_at ON events(ticket, at, type);
    ${TRIGGERS}`);
  watchLines(db);
  lineKeys(db);
  typedOnly(db);
}

// Each table's write count, bumped by a trigger on every insert, update and delete from any connection, so the read view keeps a read
// until a table it names changes (open). Added without a schema number, like the extras: an older build ignores the table, and its
// writes still count. Last in every climb, as watchLines rebuilds a table and its triggers.
const unstamped = db => db.prepare(`SELECT name FROM sqlite_master m WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'stamps'
  AND NOT EXISTS (SELECT 1 FROM sqlite_master t WHERE t.type='trigger' AND t.name=m.name || '_stamp_delete')`).all().map(r => r.name);
function stampTables(db) {
  db.exec('CREATE TABLE IF NOT EXISTS stamps (tbl TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0)');
  for (const t of unstamped(db)) {
    db.prepare('INSERT OR IGNORE INTO stamps (tbl) VALUES (?)').run(t);
    for (const on of ['INSERT', 'UPDATE', 'DELETE'])
      db.exec(`CREATE TRIGGER IF NOT EXISTS ${t}_stamp_${on.toLowerCase()} AFTER ${on} ON ${t} BEGIN UPDATE stamps SET n=n+1 WHERE tbl='${t}'; END;`);
  }
}

// The hashes of deleted blob rows, so their files can be removed (src/blobs.mjs). A trigger, so a row an older release deletes is
// named too. Added without a schema number, as the stamps are.
const GONE = `CREATE TABLE IF NOT EXISTS blob_gone (hash TEXT PRIMARY KEY);
  CREATE TRIGGER IF NOT EXISTS blobs_gone AFTER DELETE ON blobs BEGIN INSERT OR IGNORE INTO blob_gone (hash) VALUES (OLD.hash); END;
  CREATE TRIGGER IF NOT EXISTS blobs_back AFTER INSERT ON blobs BEGIN DELETE FROM blob_gone WHERE hash=NEW.hash; END`;

function migrate(db, path, shaped) {
  climb(db, path, shaped);
  if (!shaped && db.prepare(`SELECT count(*) n FROM sqlite_master WHERE name IN ('blob_gone','blobs_gone','blobs_back')`).get().n < 3) {
    db.exec('BEGIN IMMEDIATE');
    try { db.exec(GONE); db.exec('COMMIT'); } catch (e) { try { db.exec('ROLLBACK'); } catch { /* already rolled back */ } throw e; }
  }
  if (unstamped(db).length) {
    db.exec('BEGIN IMMEDIATE');
    try { stampTables(db); db.exec('COMMIT'); } catch (e) { try { db.exec('ROLLBACK'); } catch { /* already rolled back */ } throw e; }
  }
}
// The shape the climb leaves: each table it makes with its columns, and each index with its text. The tables added after the climb
// (stamps, blob_gone) and the triggers are left out; a fresh database's shape is built once per process from an empty one. A database lacks part
// of it when a table of the fresh shape is missing or has other columns, or an index of it is missing or has other text; a table or
// index the fresh shape does not hold (a released chain's own) is not a lack.
const CLIMB_TABLES = `type='table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('stamps','blob_gone')`;
export function shapeOf(db) {
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE ${CLIMB_TABLES} ORDER BY name`).all().map(r => r.name);
  const cols = tables.map(t => `${t}(${db.prepare(`PRAGMA table_info(${t})`).all().map(c => c.name).sort().join(',')})`);
  const idx = db.prepare(`SELECT name, sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL ORDER BY name`).all()
    .map(r => `${r.name}:${r.sql.replace(/\s+/g, ' ')}`);
  return [...cols, ...idx];
}
export const lacksPart = db => { const have = new Set(shapeOf(db)); return freshShape().filter(p => !have.has(p)); };
let fresh;
export const freshShape = () => {
  if (fresh == null) { const m = new DatabaseSync(':memory:'); try { climb(m, null); fresh = shapeOf(m); } finally { m.close(); } }
  return fresh;
};
function climb(db, path, shaped = false) {
  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  // The number above MARK says that rows are emptied (src/blobs.mjs): an older release then finds it newer and refuses.
  const number = () => Number(db.prepare(`SELECT value FROM meta WHERE key='version'`).get()?.value ?? 0), at = () => number() % MARK;
  if (at() > SCHEMA_VERSION && !isReleased(at()))
    throw new Error(`database schema ${at()} is newer than this engine (${SCHEMA_VERSION}) or from another build of it: restore a snapshot or start a new database`);
  if (at() === SCHEMA_VERSION) {
    // The extras are added without a new schema number (an older build then still opens the database and ignores the column): a database at this
    // number whose tables, columns or indexes differ from a fresh one's takes them here, under one write lock. The fresh shape comes from the
    // same steps, so a column added in addExtras or lineKeys is checked with no second list to keep.
    if (!shaped && lacksPart(db).length) {
      db.exec('BEGIN IMMEDIATE');
      try { addExtras(db); lineKeys(db); db.exec('COMMIT'); } catch (e) { try { db.exec('ROLLBACK'); } catch { /* already rolled back */ } throw e; }
    }
    return;
  }
  // A copy before the climb, so a bad step can be undone by a restore. A climb that fails drops its copy and prunes nothing,
  // so a boot that fails again and again never rotates the good copies away.
  const copy = path && at() > 0 ? snapshot(db, path, at()) : null;
  // One write lock for the whole climb, so two processes opening at once never apply a step twice.
  db.exec('BEGIN IMMEDIATE');
  try {
    if (isReleased(at())) fromReleased(db);
    else for (let v = at(); v < SCHEMA_VERSION; v++) typeof MIGRATIONS[v] === 'string' ? db.exec(MIGRATIONS[v]) : MIGRATIONS[v](db);
    addExtras(db); lineKeys(db);
    db.prepare(`INSERT INTO meta (key,value) VALUES ('version',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
      .run(String(SCHEMA_VERSION + (number() >= MARK ? MARK : 0)));
    db.exec('COMMIT');
  } catch (e) { try { db.exec('ROLLBACK'); } catch { /* SQLite already rolled back (full disk, IO error) */ } if (copy) rmSync(copy, { force: true }); throw e; }
  if (copy) prune(snapDir(path));
}

// A done report's title is the outcome's goal: the "Parent: " that marks an outcome head on the tracker is not part of it (42 of
// 62 stored reports showed it, against the agreed design). The writer drops it, and a stored report that has it is rewritten
// at open while one is left (a cheap read when none is).
const PARENT = /^\s*Parent:\s*/i;
export const reportTitle = title => (typeof title === 'string' && PARENT.test(title) && title.replace(PARENT, '').trim()) || title;
function reportTitles(db) {
  const old = db.prepare(`SELECT outcome, body FROM reports WHERE json_extract(body, '$.title') LIKE 'Parent:%'`).all()
    .map(r => ({ outcome: r.outcome, b: JSON.parse(r.body) })).filter(r => reportTitle(r.b.title) !== r.b.title);
  if (!old.length) return;
  db.exec('BEGIN IMMEDIATE');
  const set = db.prepare('UPDATE reports SET body=? WHERE outcome=?');
  for (const { outcome, b } of old) set.run(JSON.stringify({ ...b, title: reportTitle(b.title) }), outcome);
  db.exec('COMMIT');
}

// An audit ruled no pick is not for the owner's look (src/roles.mjs noPick). A ticket stored with the owner-review role before
// that rule, or before its text got the ruling, loses the role at open while one is left (a cheap read when none is).
function noPickRoles(db) {
  const text = db.prepare('SELECT title, body FROM tickets WHERE id=?');
  const old = db.prepare(`SELECT id, title, body, kind, parent, roles FROM tickets WHERE roles LIKE '%owner-review%'`).all()
    .map(t => ({ id: t.id, had: t.roles, now: JSON.stringify(withAsked(JSON.parse(t.roles), t, t.parent ? text.get(t.parent) ?? null : null)) })).filter(t => t.now !== t.had);
  if (!old.length) return;
  db.exec('BEGIN IMMEDIATE');
  const set = db.prepare('UPDATE tickets SET roles=? WHERE id=?');
  for (const t of old) set.run(t.now, t.id);
  db.exec('COMMIT');
}

// The PostHog watcher is gone and its findings table with it: a database that still holds the table loses it at open (no schema number, so an
// older build still opens the database). The six faults it held as skipped are in posthog-skips.json at the top of the repository.
function dropFindings(db) {
  if (db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='watch_findings'`).get()) db.exec('DROP TABLE watch_findings');
}

// What a process that was not told needs to know of the stored files (src/blobs.mjs): where the second copy is, and, from the serving
// engine only, that it reads them. `tick` and `learn` pack too, and `learn` may run beside a serving engine: neither may take its place.
function fileReaders(db, copyTo, engine, serving) {
  const set = db.prepare('INSERT INTO meta (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value<>excluded.value');
  if (copyTo) set.run('copy_to', copyTo);
  else if (engine) db.prepare(`DELETE FROM meta WHERE key='copy_to'`).run();
  if (serving) set.run('files_engine', String(process.pid));
}

const WAKES = new Set(['event', 'run', 'ticket']);
// What a running agent does now ('act') is a run change for the stream, but no tick plans from it: it wakes nothing.
const shown = kind => (kind === 'act' ? 'run' : kind);

// How long a read trusts that no other process wrote, inside one turn of the event loop; and the writes of all connections of this process.
const LOOK_MS = 20;
let writes = 0;

// check: the start of serve, which runs the damage check. job: a job process, which skips what the engine start already did.
export const CACHE_KIB = job => (job ? -2_048 : -16_384); // page cache of one connection, in KiB (negative = KiB): a job reads little, serve rereads the same hot pages
// How much of the file serve reads as mapped memory. SQLite drops a connection's page cache each time another process writes, and jobs write
// all the time, so a larger page cache gave nothing on a live board. Mapped pages stay, and the system takes them back when it needs room.
export const MAP_BYTES = job => (job ? 0 : 4 * 2 ** 30);

// node:sqlite gives each row as an object with no prototype, which V8 keeps as a slow hash table: a copy of one takes 10 to 80 times as long
// as of a plain object. So a SELECT's rows are read as arrays and built here as plain objects, by one function for each list of columns.
const makers = new Map();
const makerOf = cols => {
  const key = JSON.stringify(cols);
  if (!makers.has(key)) { if (makers.size > 1000) makers.clear(); makers.set(key, new Function('r', `return {${cols.map((c, i) => `${JSON.stringify(c)}:r[${i}]`).join(',')}}`)); }
  return makers.get(key);
};
export function plainRows(p) {
  p.setReturnArrays(true);
  let make, width = -1;
  const row = r => {
    if (r === undefined) return r;
    if (r.length !== width) { make = makerOf(p.columns().map(c => c.name)); width = r.length; } // the first row, or a table that got a column
    return make(r);
  };
  const { prototype: own } = StatementSync; // looked up at each call, so a test that counts reads there still sees every one
  p.get = (...a) => row(own.get.apply(p, a));
  p.all = (...a) => { const rows = own.all.apply(p, a); for (let i = 0; i < rows.length; i++) rows[i] = row(rows[i]); return rows; };
  p.iterate = function* (...a) { for (const r of own.iterate.apply(p, a)) yield row(r); };
  return p;
}

// The one read-only open of a work database (or a copy of it): it never writes, never migrates, and a missing file fails here
// instead of being made. `timeout` is its busy wait in ms; none sets none.
export function openReader(path, timeout = null) {
  const db = new DatabaseSync(path, { readOnly: true });
  if (timeout != null) db.exec(`PRAGMA busy_timeout=${Number(timeout)}`);
  return db;
}

export function open(path = ':memory:', { now = () => Date.now(), copyTo = null, pack: packCopies = false, log = m => console.error(m), check = false, job = false, families = false } = {}) {
  const overlaps = checkFamilies();
  const toldFamilies = new Set(); // the families whose wrong value was already logged
  if (overlaps.length) throw new Error(`intake families overlap: ${overlaps.join('; ')}`);
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const existed = path !== ':memory:' && existsSync(path) && statSync(path).size > 0;
  let db;
  try { db = new DatabaseSync(path); } catch (e) { if (path !== ':memory:') refuse(path, `cannot be opened (${e.message})`, copyTo); throw e; }
  let lessonRules = { privateWords: [], min: 12, max: 300 };
  // First: switching to WAL takes a lock, and two processes opening at once must wait for it. A job waits longer than the engine: over a
  // hundred start in one pass, and one whose turn to write takes more than 5 s ended there and ran again. Its wait stops only itself.
  db.exec(`PRAGMA busy_timeout=${job ? 30_000 : 5000}`);
  try {
    if (path !== ':memory:') { checkWhole(db, path, existed, check, copyTo); db.exec('PRAGMA journal_mode=WAL'); }
    const done = job && metaOf(db, 'opened_by') === CODE;
    migrate(db, path !== ':memory:' ? path : null, done);
    if (path !== ':memory:' && (copyTo || packCopies)) fileReaders(db, copyTo, packCopies, packCopies && check);
    if (!done) { reportTitles(db); dropFindings(db); }
    noPickRoles(db); // at every open: a parent's text can rule a ticket's role after the engine started
    if (check && path !== ':memory:' && metaOf(db, 'opened_by') !== CODE) db.prepare(`INSERT INTO meta (key,value) VALUES ('opened_by',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(CODE);
  } catch (e) {
    try { db.close(); } catch {}
    if (existed && [11, 26].includes(e.errcode & 255)) refuse(path, `cannot be read (${e.message})`, copyTo); // damaged, or no database at all
    throw e;
  }
  // The pages read again in every pass stay in memory (SQLite keeps 2 MB unless told). A job process is short and reads little.
  db.exec(`PRAGMA cache_size=${CACHE_KIB(job)}; PRAGMA mmap_size=${MAP_BYTES(job)}`);
  let ticketsCache = null, tracker;
  const endedMarks = plainRows(db.prepare(`SELECT ticket, job, state, ended FROM runs WHERE state IN (${sqlList(ENDED_RUN)}) AND ended >= ?`));
  const ticketsAfter = plainRows(db.prepare('SELECT *, (SELECT count(*) FROM tickets) AS total FROM tickets WHERE change > ?'));
  const deepFreeze = t => { for (const v of Object.values(t)) if (v && typeof v === 'object') Object.freeze(v); return Object.freeze(t); };
  const thaw = t => { if (!t) return t; const c = { ...t }; for (const k in c) if (Array.isArray(c[k])) c[k] = [...c[k]]; return c; }; // a caller's own copy of a shared row
  // The board view when it is current: built for this ticket stamp. A lookup never builds it alone, as one row costs less than every row.
  const listed = () => (ticketsCache?.byId && ticketsCache.k === stampOf('tickets') ? ticketsCache : null);
  // The view: a read's rows are kept until a write changes a table its SQL names. Any write, from this connection (total_changes) or
  // another process (data_version), makes the view read each table's write count (stamps) once and drop the reads of the tables that
  // changed, so a job's step write keeps every ticket and question read. A read that names no table, or asks the clock or the
  // connection, is kept only until the next write. Each answer is a fresh copy, as callers fill rows in place. A rollback drops the view
  // and the board list: it undoes writes the counts still hold, and the next write can bring a count back to a number already seen.
  // Two plain statements that return arrays: the check runs on every read, and this is half the cost of one query that joins them.
  const ownWrites = db.prepare('SELECT total_changes()'), otherWrites = db.prepare('PRAGMA data_version');
  ownWrites.setReturnArrays(true); otherWrites.setReturnArrays(true);
  // Whether this connection may have written since the view last looked: a statement that is no plain read, or an exec. A pass makes
  // tens of thousands of reads with no write between them, and the count of its own writes was half the check of each one.
  let wrote = true;
  // Whether another process wrote costs two file locks to ask, so it is asked once for each turn of the event loop, and again after
  // LOOK_MS in a long one. News of another process's write always comes in a later turn. A write by any connection of this process, and
  // every BEGIN, makes the next read ask at once.
  let looked = -Infinity, lookedAt = -1;
  const turnEnds = () => { looked = -Infinity; };
  const prepare = db.prepare.bind(db), exec = db.exec.bind(db);
  const full = job ? 30_000 : 5000;
  const shortly = fn => { if (!saving.getStore()) return fn(); exec(`PRAGMA busy_timeout=${SAVE_LOCK_MS}`); try { return fn(); } finally { exec(`PRAGMA busy_timeout=${full}`); } };
  db.exec = sql => { wrote = true; writes++; try { return shortly(() => exec(sql)); } finally { writes++; } };
  db.prepare = sql => {
    const p = prepare(sql);
    if (!/^\s*(SELECT|PRAGMA)\b/i.test(sql)) for (const how of ['run', 'get', 'all', 'iterate']) { const f = p[how].bind(p); p[how] = (...a) => { wrote = true; try { return shortly(() => f(...a)); } finally { writes++; } }; }
    return /^\s*SELECT\b/i.test(sql) ? plainRows(p) : p;
  };
  const stampRows = db.prepare('SELECT tbl, n FROM stamps');
  const TABLES = new Set(stampRows.all().map(r => r.tbl)), ANY = '';
  const depsOf = sql => {
    const names = [...new Set((sql.match(/\b\w+\b/g) ?? []).filter(w => TABLES.has(w)))];
    return !names.length || /'now'|\brandom\(|changes\(|last_insert_rowid|pragma_|sqlite_/i.test(sql) ? [...names, ANY] : names;
  };
  // A part of the entries as a dependency: 'entries:<kind>' or 'entries#<the start of a key, up to its first colon>'. It moves when
  // such an entry is added, or when any entry changes in a way the view cannot place (addedEntries).
  // A derived dependency moves only when what a plan reads of a table moves, not on every write to it: a running job renews its claim, notes its
  // work and writes its running step all the time (live, 2026-12-27: each write made the plan over every ticket again, one core held). The
  // value is read again only when the table's write count changed since it was last read, so a pass of many asks reads it once.
  //  runs~: a run's row but for its claim time, what it is doing, its cost and its tokens; the runs that ended only by their number in each state.
  //  steps~: the steps that run, redo or wait (a waiting step with what it waits on), never a running step's count of tries.
  const DERIVED = {
    'runs~': { from: 'runs', sig: () => JSON.stringify([
      st(`SELECT * FROM runs WHERE state IN (${sqlList(OPEN_RUN)}) ORDER BY id`).all().map(r => { for (const k of ['act', 'act_at', 'pool', 'change', 'claim_until', 'cost', 'tokens', 'ci_minutes', 'ci_cost']) delete r[k]; return r; }),
      st(`SELECT state, count(*) n, max(ended) e FROM runs WHERE state NOT IN (${sqlList(OPEN_RUN)}) GROUP BY state ORDER BY state`).all()]) },
    'steps~': { from: 'steps', sig: () => JSON.stringify(st(`SELECT run, id, state, CASE WHEN state='waiting' THEN output END o, CASE WHEN state='waiting' THEN at END a FROM steps WHERE state IN ('running','redo','waiting') ORDER BY run, id`).all()) },
  };
  const derived = d => {
    const x = DERIVED[d], n = view.tabs.get(x.from), e = view.derived.get(d) ?? view.derived.set(d, { n: null, sig: null, moves: 0 }).get(d);
    if (e.n !== n) { e.n = n; const g = x.sig(); if (g !== e.sig) { e.sig = g; e.moves++; } }
    return `${d}${e.moves}`;
  };
  const partOf = d => (d.startsWith('entries:') || d.startsWith('entries#') ? `${view.parts.all}.${view.parts.get(d) ?? 0}` : DERIVED[d] ? derived(d) : view.tabs.get(d));
  const sigOf = deps => deps.map(d => (d === ANY ? view.at : partOf(d))).join(',');
  let view, proofEvents;
  const dropView = () => {
    proofEvents = { to: 0, list: [] };
    view = { at: null, tabs: new Map(), rows: new Map(), memo: new Map(), n: 0, parts: Object.assign(new Map(), { all: 0 }), book: new Map(), keyed: new Map(), size: 0, change: null, last: null, derived: new Map() };
    ticketsCache = null; wrote = true;
  };
  dropView();
  // The entries added since the view last looked, or null when anything else happened to the table (a changed or removed entry, one moved
  // to another ticket): then nothing kept from it is safe. Each insert counts twice in the stamps (the insert, and the change number its
  // trigger writes), so when the new rows past the last rowid make up the whole count, no other write is hidden among them.
  const newestEntry = db.prepare('SELECT (SELECT max(change) FROM entries) AS change, (SELECT max(rowid) FROM entries) AS last');
  const entriesPast = db.prepare('SELECT rowid AS id, key, ticket, kind FROM entries WHERE change > ?');
  const addedEntries = moved => {
    const { change, last } = view;
    Object.assign(view, newestEntry.get());
    if (change === null || last === null || moved > 2000) return null;
    const rows = entriesPast.all(change);
    return rows.length * 2 === moved && rows.every(r => r.id > last) ? rows : null;
  };
  const dropEntries = moved => {
    const rows = addedEntries(moved);
    if (!rows) { view.parts.all++; view.book.clear(); view.keyed.clear(); view.size = 0; return; }
    for (const p of view.keyed.keys()) if (rows.some(r => r.key.startsWith(p))) view.keyed.delete(p);
    for (const r of rows) {
      for (const d of [`entries:${r.kind}`, `entries#${r.key.split(':')[0]}`]) view.parts.set(d, (view.parts.get(d) ?? 0) + 1);
      const kinds = view.book.get(r.ticket);
      for (const k of ['', SAID, SHOWN, r.kind]) if (kinds?.has(k)) { view.size -= kinds.get(k).size; kinds.delete(k); }
    }
  };
  const moved = (t, d) => {
    view.t = t; view.d = d; view.at = `${t}:${d}`;
    const was = view.tabs;
    view.tabs = new Map(stampRows.all().map(r => [r.tbl, r.n]));
    if (view.tabs.get('entries') !== was.get('entries')) dropEntries(view.tabs.get('entries') - (was.get('entries') ?? 0));
    if (view.tabs.get('question_views') !== was.get('question_views')) { view.book.clear(); view.keyed.clear(); view.size = 0; }
    for (const [k, e] of view.rows) if (sigOf(e.deps) !== e.sig) { view.n -= e.rows.size; view.rows.delete(k); }
    for (const [k, e] of view.memo) if (sigOf(e.deps) !== e.sig) view.memo.delete(k);
  };
  const fresh = () => {
    if (!wrote && lookedAt === writes && performance.now() - looked < LOOK_MS) return;
    const t = wrote ? ownWrites.get()[0] : view.t, d = otherWrites.get()[0];
    wrote = false;
    if (looked === -Infinity) setImmediate(turnEnds).unref();
    looked = performance.now(); lookedAt = writes;
    if (t === view.t && d === view.d) return;
    try { moved(t, d); } catch (e) { dropView(); throw e; } // a read of what changed failed: the write is not counted as seen, so nothing kept before it is safe
  };
  const stampOf = t => { fresh(); return view.tabs.get(t); };
  // A value built from reads of the named tables, kept as long as their rows are.
  const memo = (name, deps, build) => {
    fresh();
    let e = view.memo.get(name);
    if (!e || e.sig !== sigOf(deps)) view.memo.set(name, e = { deps, sig: sigOf(deps), value: build() });
    return e.value;
  };
  // One ticket's entries, of one kind or all, kept until an entry of that ticket and kind is written: a note on one ticket leaves the
  // entries of every other ticket as they are. `text` is the stored row and `read` its frozen form with the body parsed, made at the
  // first ask. Bounded by the text it holds, as a ticket's saved work may be large.
  // The engine keeps up to 100 MB; a reader thread or a job (`job`) 48 MB, as a reader thread ends at 256 MB in all.
  const BOOK_TEXT = job ? 48e6 : 100e6, BOOK_LIST = 12e6;
  let bookLoaded = 0; // the text of every entry list read from the file so far, in characters: the cost of the reads, kept or not (api.entriesLoaded)
  const entryRows = (ticket, kind = '') => {
    fresh();
    const kinds = view.book.get(ticket) ?? view.book.set(ticket, new Map()).get(ticket);
    if (!kinds.has(kind)) {
      const text = entriesSt(kind).all(...(kind ? [ticket, kind] : [ticket]));
      const size = text.reduce((n, r) => n + r.body.length + 200, 100);
      bookLoaded += size;
      // One list over BOOK_LIST is read each time and never kept, and over the bound the oldest tickets go, not all of them: one
      // ticket with 66 MB of saves had each read of it empty what was kept of every other ticket (live 2026-12-30).
      if (size > BOOK_LIST) return { text, read: null, size };
      for (const [id, k] of view.book) {
        if (view.size + size <= BOOK_TEXT) break;
        if (id === ticket) continue;
        for (const x of k.values()) view.size -= x.size;
        view.book.delete(id);
      }
      kinds.set(kind, { text, read: null, size }); view.size += size;
    }
    return kinds.get(kind);
  };
  const [entriesAll, entriesKind] = ['', 'AND kind=?'].map(w => db.prepare(`SELECT * FROM entries WHERE ticket=? ${w} ORDER BY at, rowid`));
  // What a person may have said, and what a screen shows: neither reads the pile of saves and resumes a ticket can hold (the newest SHOWN_SAVES
  // of them are shown), so the text of the rest is never loaded.
  const entriesSaid = db.prepare("SELECT * FROM entries WHERE ticket=? AND ?<>'' AND kind IN ('answer','note','instruction') ORDER BY at, rowid");
  const entriesShown = db.prepare(`SELECT * FROM entries WHERE ticket=?1 AND ?2<>'' AND (kind NOT IN ('saved','resumed')
    OR rowid IN (SELECT rowid FROM entries WHERE ticket=?1 AND kind IN ('saved','resumed') ORDER BY rowid DESC LIMIT ${SHOWN_SAVES})) ORDER BY at, rowid`);
  const entriesSt = kind => (kind === SAID ? entriesSaid : kind === SHOWN ? entriesShown : kind ? entriesKind : entriesAll);
  // The entries whose key starts with the prefix, as stored: kept until an entry whose key starts with it is written (dropEntries). Kept by the
  // first part of the key alone, one new proof reading had the readings of every outcome read again: over a second on a live board (2026-12-30).
  const keyedRows = prefix => {
    fresh();
    const m = view.keyed;
    if (m.size > 2000) m.clear();
    if (!m.has(prefix)) m.set(prefix, keyedSt.all(prefix, `${prefix}\uffff`));
    return m.get(prefix);
  };
  const keyedSt = db.prepare('SELECT * FROM entries WHERE key >= ? AND key < ? ORDER BY at, rowid');
  const parsedKeyed = new WeakMap();
  // The events a proof can wait for (src/proof-schedule.mjs typedEvent), without the ticket copies most events carry and without the
  // engine's own copy of a merge (the merge wait stores it beside GitHub's, so one merge would wake a proof twice). Events are append
  // only, so each read adds the new rows to the list: a read of all of them parsed 147 MB on a live board and emptied the view of
  // every other read (2026-12-22), which held up every other answer of the engine.
  const newestEvent = db.prepare('SELECT MAX(rowid) AS id FROM events');
  const eventsPast = db.prepare(`SELECT rowid AS id, type, ticket, at, payload FROM events
      WHERE rowid > ?1 AND rowid <= ?2 AND type IN (${PROOF_TYPES}) AND NOT (type='pr.merged' AND source='engine')
    UNION ALL SELECT rowid, type, ticket, at, '{"intent":"closed"}' FROM events
      WHERE rowid > ?1 AND rowid <= ?2 AND type='ticket.upsert' AND json_extract(payload,'$.intent')='closed' ORDER BY id`);
  // The same events of a few tickets only, read by the index on the ticket: for a process that has not read the list. Each job is its own
  // process and asks once, as its run ends and with the database's write lock held: the whole list there read every event of the board
  // (0.5 to 4 s on a live board, 2026-12-25), and the engine and every other job stood still for it.
  const eventsNear = db.prepare(`SELECT type, ticket, at, CASE type WHEN 'ticket.upsert' THEN '{"intent":"closed"}' ELSE payload END AS payload FROM events
    WHERE ticket IN (SELECT value FROM json_each(?)) AND at > ? AND NOT (type='pr.merged' AND source='engine') AND (type IN ('pr.merged','check.finished','release.published','proof.met','report.landed','note')
      OR (type='ticket.upsert' AND json_extract(payload,'$.intent')='closed')) ORDER BY at, rowid`);
  const proofEventList = () => {
    const to = newestEvent.get().id ?? 0;
    if (to > proofEvents.to) proofEvents = { to, list: [...proofEvents.list, ...eventsPast.all(proofEvents.to, to).map(({ id, ...r }) => ({ ...r, payload: JSON.parse(r.payload) }))].sort((a, b) => a.at - b.at) };
    return proofEvents.list;
  };
  // The events of `all` (in the order of `at`) that arrived after `since`, of these tickets (null: of every ticket). The list is grouped by
  // ticket once, at the first ask: a plan asks for each ticket, and each ask went through every event.
  const eventPlaces = new WeakMap(); // a list of proof events -> ticket -> the places of its events in the list
  const eventsIn = (all, tickets, since) => {
    if (!tickets) { let i = all.length; while (i > 0 && all[i - 1].at > since) i--; return all.slice(i); }
    let places = eventPlaces.get(all);
    if (!places) {
      eventPlaces.set(all, places = new Map());
      all.forEach((e, i) => (places.get(e.ticket) ?? places.set(e.ticket, []).get(e.ticket)).push(i));
    }
    const want = new Set(tickets), at = [];
    for (const t of want) for (const i of places.get(t) ?? []) if (all[i].at > since) at.push(i);
    if (want.size > 1) at.sort((a, b) => a - b); // the order of the list
    return at.map(i => all[i]);
  };
  const ASKS = ['entries:question', 'entries:answer', 'entries#settled']; // what an open question is read from (src/stage.mjs openQuestionRows)
  const openByTicket = () => memo('openBy', ASKS, () => new Map(openQuestionRows(reads).map(r => [r.ticket, r])));
  const inView = (sql, p) => {
    const deps = depsOf(sql);
    const keep = r => r && Object.freeze(r);
    const copy = r => r && { ...r };
    const take = (how, a) => {
      if (a.some(x => x !== null && typeof x === 'object')) return p[how](...a); // named or binary values: read as asked
      fresh();
      if (view.n > 5000) { view.rows.clear(); view.n = 0; }
      const key = `${how}${a.map(x => `${typeof x}:${x}`).join('\0')}`;
      let e = view.rows.get(sql);
      if (!e) view.rows.set(sql, e = { deps, sig: sigOf(deps), rows: new Map() });
      if (!e.rows.has(key)) { const v = p[how](...a); e.rows.set(key, how === 'all' ? v.map(keep) : keep(v)); view.n++; }
      return e.rows.get(key);
    };
    // one and rows: the kept rows themselves, frozen, with no copy (api.shared).
    return { get: (...a) => copy(take('get', a)), all: (...a) => take('all', a).map(copy), one: (...a) => take('get', a), rows: (...a) => take('all', a), run: (...a) => p.run(...a) };
  };
  const cache = new Map();
  const bookText = new Map(); // the runbooks' texts by hash (runbookOf)
  // Lines by outcome, in line order, for the outcomes the WHERE clause picks.
  // The whole list reads past the view (allRead): its memo keeps the answer, and its rows (two for each ticket on a live board) went over
  // the view's cap of 5,000 rows, so each build copied every row and then emptied the view of every other read (2026-12-20: half the
  // cost of a whole-list build on a board of 3,200 tickets).
  const linesSql = where => `SELECT outcome, ${LINE_COLS} FROM lines ${where} ORDER BY outcome, line`;
  let allRead = null;
  const linesBy = (where, read = st(linesSql(where))) => {
    const out = new Map();
    for (const { outcome, ...line } of read.all()) (out.get(outcome) ?? out.set(outcome, []).get(outcome)).push(lineRow(line));
    return out;
  };
  const reads = { prepare: sql => st(sql) }; // the view, for the readers that take a database (src/stage.mjs)
  const st = sql => {
    let p = cache.get(sql);
    if (!p) { if (cache.size > 500) cache.clear(); p = db.prepare(sql); cache.set(sql, p = /^\s*SELECT\b/i.test(sql) ? inView(sql, p) : p); }
    return p;
  };
  // Rows are fresh objects from SQLite, so they are filled in place; most tickets have no blockers.
  const row = r => {
    if (r) { r.blockers = r.blockers === '[]' ? [] : r.blockers ? JSON.parse(r.blockers) : undefined; if (r.labels) r.labels = JSON.parse(r.labels); if (typeof r.roles === 'string') r.roles = r.roles === '[]' ? [] : JSON.parse(r.roles); }
    if (r && typeof r.line === 'string') r.line = r.line.split(',').map(Number).filter(n => Number.isInteger(n) && n >= 1); // a ticket may serve several lines
    if (r && 'signed' in r) { if (r.signed) r.signed = true; else delete r.signed; } // only a signed outcome carries the field
    if (r && typeof r.closedBlockers === 'string') { if (r.closedBlockers === '[]') delete r.closedBlockers; else r.closedBlockers = JSON.parse(r.closedBlockers); } // only a ticket with one carries the field
    return r;
  };

  let depth = 0;
  // 'event' wakes the controller; 'change' fires on each committed write (its kind), so the app stream pushes it; inside a transaction,
  // when it commits. A process that does not listen (a job, the command line) appends the kind to the wake file beside the database;
  // the engine watches it and never touches it, so its own writes do not wake it twice.
  const bus = new EventEmitter();
  const wakeFile = path === ':memory:' ? null : `${path}.wake`;
  let watcher = null;
  // One kind per line, read from a stored offset, so the listener wakes the controller only for what it plans from (an event, a run
  // or a ticket) and a notification that merges two writes loses neither kind.
  const touch = kind => { if (wakeFile && !watcher) try { appendFileSync(wakeFile, `${kind}\n`); } catch {} };
  const listen = () => {
    if (!wakeFile || watcher) return;
    writeFileSync(wakeFile, '');
    let at = 0;
    watcher = watch(wakeFile, () => {
      let text = '';
      try {
        const size = statSync(wakeFile).size;
        if (size < at) at = 0;
        const buf = Buffer.alloc(size - at);
        const fd = openSync(wakeFile, 'r');
        try { readSync(fd, buf, 0, buf.length, at); } finally { closeSync(fd); }
        at = size; text = buf.toString('utf8');
        if (size > 65536) { writeFileSync(wakeFile, ''); at = 0; } // a lost line is covered by the controller's own loop
      } catch { text = 'event\n'; } // unreadable: wake for everything
      const kinds = text.split('\n').filter(Boolean);
      if (kinds.some(k => WAKES.has(k))) bus.emit('event', { joined: true }); // another process wrote: its wake joins the next pass (src/pace.mjs)
      for (const k of new Set(kinds.map(shown))) bus.emit('change', k);
    });
    watcher.unref();
  };
  let held = [];
  const changed = kind => (depth ? held.push(kind) : (bus.emit('change', shown(kind)), touch(kind)));
  // What a question asks (its words, outbound-screen key and attached files) and the state it asks on. A step row reset for a redo is left out; an agent step's row counts each time it
  // runs (every step's row when the run keeps no runbook), any other step's only once it is done, so a step that fails again the same way is no change.
  const questionState = (ticket, q) => createHash('sha256').update([faultOf(q.text), faultOf(q.body), q.screen, ...(q.attachments ?? []).map(a => a?.hash ?? a), ...Object.values(st('SELECT title, body FROM tickets WHERE id=?').get(ticket) ?? {}),
    ...st('SELECT id FROM runs WHERE ticket=? ORDER BY rowid').all(ticket).flatMap(({ id }) => {
      const rb = api.runbookOf(id), agent = sid => { const [b, s] = sid.split('>').at(-1).split('/'); return !rb || (b === rb.id ? rb : rb.children?.[b])?.steps?.find(x => x.id === s)?.kind === 'agent'; };
      return api.runSteps(id).filter(s => s.state !== 'redo').map(s => `${id}/${s.id}:${s.state === 'done'}${agent(s.id) ? `@${s.change}` : ''}`);
    })].join('\n')).digest('hex');
  // An entry's body, parsed; a question's has its view (question_views) laid over text, choices and suggestion.
  const viewed = r => { const b = JSON.parse(r.body); if (r.kind !== 'question') return b; const v = st('SELECT body FROM question_views WHERE ticket=? AND round=?').get(r.ticket, r.round); return v ? { ...b, ...JSON.parse(v.body) } : b; };
  // line: one whole number, or a list of them (a ticket may serve several Done-when lines), stored as the number or 'a,b,c'.
  const lineList = l => (Array.isArray(l) ? [...new Set(l)].sort((a, b) => a - b) : l === null || l === undefined ? [] : [l]);
  const lineStore = l => { const a = lineList(l); return a.length === 0 ? null : a.length === 1 ? a[0] : a.join(','); };
  const files = blobStore(db, { path, copyTo, now, select: hash => st('SELECT hash, type, data FROM blobs WHERE hash=?').get(hash), tx: fn => api.tx(fn), inTx: () => depth > 0, log, copying: () => copying(snapDir(path)),
    // A lost file is found inside a read that may sit in a transaction that then rolls back, so its alarm waits for that to end.
    lost: hash => {
      const raise = () => { try { api.alarm({ key: `engine:blob-lost:${hash}`, text: `the stored file ${hash} is missing or damaged, and the database holds no other copy of it` }); } catch (e) { log(`alarm of the lost file ${hash}: ${e.message}`); } };
      if (depth) queueMicrotask(raise); else raise();
    },
    full: text => { try { if (text) api.alarm({ key: 'engine:blob-disk', text }); else api.clearAlarm('engine:blob-disk'); } catch (e) { log(`alarm of the full disk: ${e.message}`); } } });
  // The second copy of the packed copies. It ends after the snapshot was called good, so it raises and clears the snapshot alarm itself,
  // with a cause of its own that snapshotPass (src/engine-alarm.mjs) leaves standing.
  async function mirrorPacked() {
    let failed = null;
    if (copyTo) try { await mirrorAsync(path, copyTo); } catch (e) { failed = e; log(`the second copy of the snapshots failed: ${e.message}`); }
    try {
      if (failed) api.alarm({ key: 'engine:snapshot', cause: 'mirror', error: failed, text: `snapshot: the second copy in ${copyTo} failed: ${failed.message}` });
      else if (api.alarms().some(a => a.key === 'engine:snapshot' && a.cause === MIRROR_FAILED)) api.clearAlarm('engine:snapshot');
    } catch (e) { log(`alarm of the second copy: ${e.message}`); }
  }
  // The intake rows whose name starts with the prefix, read as a range of names, so a read costs what it returns and not the table.
  const under = (cols, prefix, order) => (prefix
    ? st(`SELECT ${cols} FROM intake WHERE name>=? AND name<? ORDER BY ${order}`).all(prefix, pastPrefix(prefix))
    : st(`SELECT ${cols} FROM intake ORDER BY ${order}`).all());
  const firsts = new Map();
  const firstsSt = db.prepare(`SELECT ticket, MIN(at) at FROM entries WHERE kind='stage' AND ticket IN (SELECT value FROM json_each(?)) AND json_extract(body, '$.stage')='done' GROUP BY ticket`);
  const api = {
    // A value built from reads of the named tables only, kept until a write changes one of them (the read view).
    viewMemo: (name, tables, build) => memo(name, tables, build),
    // The database file, for a reader that opens it read-only (the outcome review); null in memory.
    file: path === ':memory:' ? null : path,
    // With pack on (the engine), the full copies are packed in the background; the packed ones are what the folders keep and mirror.
    // The copy and the checks run in a child process. It rejects when the copy or the live file fails its damage check or a mirror fails.
    snapshot: async () => {
      if (path === ':memory:') return null;
      const copy = await checkedSnapshot(path, SCHEMA_VERSION, copyTo, files.alarmLost); prune(snapDir(path));
      if (!packCopies) { if (copyTo) mirror(path, copyTo); return copy; }
      // One after another: a second folder is never pruned while the copies of the last snapshot still go into it.
      api.packed = Promise.resolve(api.packed).then(() => packAll(snapDir(path))).then(async () => { prune(snapDir(path)); await mirrorPacked(); }).catch(e => log(`snapshot pack failed: ${e.message}`));
      return copy;
    },
    // Gives the empty pages of the file back to the disk (VACUUM) when more than half of it is empty. Meant for an engine start,
    // before any job runs. It skips, and says why, when a job is open or the disk lacks room for the rewrite, and it takes a
    // snapshot first. Returns { done, why, before, after }.
    shrinkQuiet: async ({ free = () => Infinity, log: say = log } = {}) => {
      if (path === ':memory:') return { done: false, why: 'in memory' };
      const size = statSync(path).size, [pages, empty] = ['page_count', 'freelist_count'].map(k => Object.values(db.prepare(`PRAGMA ${k}`).get())[0]);
      const skip = why => { say(`shrink skipped: ${why}`); return { done: false, why, before: size }; };
      if (!pages || empty * 2 <= pages) return { done: false, why: 'not half empty', before: size };
      const open = db.prepare(`SELECT count(*) n FROM runs WHERE state IN (${OPEN})`).get().n;
      if (open) return skip(`${open} job${open === 1 ? ' is' : 's are'} open`);
      const need = 2 * (size - empty * (size / pages)) + 64e6, room = free(); // the same room the manual `files shrink` asks for
      if (room < need) return skip(`too little free disk space (${(room / 2 ** 30).toFixed(2)} GB free, ${(need / 2 ** 30).toFixed(2)} GB needed)`);
      try { await api.snapshot(); } catch (e) { return skip(`no snapshot was taken (${e.message})`); }
      try { files.shrink(); } catch (e) { return skip(`the rewrite failed (${e.message})`); }
      const after = statSync(path).size;
      say(`shrink: the database file went from ${(size / 2 ** 20).toFixed(0)} MB to ${(after / 2 ** 20).toFixed(0)} MB`);
      return { done: true, before: size, after };
    },
    on: (name, fn) => { listen(); return bus.on(name, fn); },
    off: (name, fn) => bus.off(name, fn),
    wake: () => bus.emit('event'),
    wakeSoon: () => bus.emit('event', { joined: true }), // the end of background work: it joins the next pass (src/pace.mjs)
    now,
    // Whether a transaction is open: what it wrote may still be rolled back.
    inTx: () => depth > 0,
    // Runs fn with this connection's wait for the write lock cut to ms, then puts the old wait back: a save that must answer fast tries the
    // lock briefly and queues its write when another process (a job) holds it, instead of waiting the full busy time.
    busyFor(ms, fn) {
      const was = job ? 30_000 : 5000;
      db.exec(`PRAGMA busy_timeout=${Number(ms)}`);
      try { return fn(); } finally { db.exec(`PRAGMA busy_timeout=${was}`); }
    },
    // The rows this connection has written so far (src/pass-gate.mjs counts what a gated part wrote).
    writes: () => ownWrites.get()[0],
    tx(fn) {
      if (depth) {
        const sp = `sp${depth}`, kept = held.length;
        db.exec(`SAVEPOINT ${sp}`); depth++;
        try { const out = fn(); db.exec(`RELEASE ${sp}`); return out; }
        catch (e) { dropView(); try { db.exec(`ROLLBACK TO ${sp}; RELEASE ${sp}`); } catch { /* the outer transaction is already gone */ } held.length = kept; throw e; }
        finally { depth--; }
      }
      db.exec('BEGIN IMMEDIATE'); depth++;
      let out;
      try { out = fn(); db.exec('COMMIT'); } catch (e) { dropView(); try { db.exec('ROLLBACK'); } catch { /* SQLite already rolled back (full disk, IO error) */ } held = []; throw e; } finally { depth--; }
      const kinds = new Set(held); held = [];
      for (const k of kinds) changed(k);
      return out;
    },
    // The connected tracker (src/engine.mjs sets it at start; kept in meta, so another process on this database holds to it too).
    // With one other than the local board, every ticket on the board is a ticket of that tracker: a new ticket from any other
    // source is refused here, the one writer of tickets, and one already stored is filed there by src/off-tracker.mjs.
    setTracker(name) { tracker = name && name !== 'local' ? name : null; if (api.meta('tracker') !== tracker) api.meta('tracker', tracker); },
    tracker: () => (tracker === undefined ? (tracker = api.meta('tracker')) : tracker),
    offTracker: t => { const n = api.tracker(); return !!n && !!t && t.source !== n; },
    // opts.by 'engine': the engine's own write (a label, a blocker, a filed child). The record of what its newest run was started on moves
    // with it, in this write, so an engine write is never counted as a change a person made (src/inputs.mjs). Any other write is one.
    upsertTicket(t, opts = {}) {
      assertValid('ticket', t);
      return api.tx(() => {
      const cur = api.ticket(t.id) ?? {};
      if (!cur.source && api.offTracker(t)) throw Object.assign(new Error(`${t.id} is not in the connected tracker (${api.tracker()}): file it there first, through POST /api/filing`), { code: 'not_in_tracker' });
      // The app's, the command line's and the local board's own tickets may be edited by them; a ticket another source owns keeps its source.
      const own = s => s === 'ui' || s === 'cli' || s === 'local';
      if (cur.source && own(t.source) && !own(cur.source)) throw new Error(`ticket ${t.id} is owned by ${cur.source}`);
      if (t.seen && cur.seen && t.seen < cur.seen) return api.ticket(t.id);
      const m = { rank: 0, priority: 0, blockers: [], closedBlockers: [], labels: [], roles: [], parent: null, lane: null, job: null, kind: 'work', ...cur, ...t };
      const intent = t.intent ?? cur.intent ?? 'open';
      const opened = cur.intent && cur.intent !== 'open' && intent === 'open' ? now() : cur.opened ?? null;
      if (opened !== (cur.opened ?? null) && opts.by === 'engine') api.kv(`${ENGINE_OPENED}${t.id}`, String(opened)); // the engine opened it: no person did (src/inputs.mjs ownerInputAfter)
      // The creation time is written once: the tracker's when it gives one, else the first time the board stores the ticket.
      const created = t.created ?? cur.created ?? (cur.id ? null : now());
      // A new ticket's first stage is derived as it is stored; it is no change, so it writes no stage entry.
      const first = cur.stage ?? stageOf({ ...m, intent, opened }, stageFacts(reads, [m.id]).get(m.id));
      // line: a write that does not name it (a tracker pull, which never knows it) keeps the stored one; a line asked for before
      // the ticket was known (see setPendingLine) lands when it first arrives. A line its outcome has no row for is dropped and logged
      // (an outcome whose lines are not read yet has none to check against: readLines clears it later if it falls past the end).
      const pend = cur.id ? null : api.pendingLine(t.id);
      if (pend) api.dropPendingLine(t.id);
      let line = (t.line === undefined ? pend?.line ?? cur.line : t.line) ?? null;
      const o = m.outcome ?? m.parent, have = o ? api.lines(o) : [];
      if (line !== null && have.length) { const keep = lineList(line).filter(n => have.some(l => l.line === n)); if (keep.length !== lineList(line).length) log(`dropped line ${lineList(line).filter(n => !keep.includes(n)).join(',')} for ${t.id}: its outcome has no such Done-when line`); line = keep.length ? keep : null; }
      // A key in the title decides the line on every read; a title that names none keeps the stored line and is flagged.
      const tie = o && m.kind !== 'gate' ? tieOf(m.title, have) : { line: null, flag: null };
      if (tie.line) line = tie.line;
      const moved = opts.by === 'engine' ? [api.rebasing(t.id), ...(cur.id ? [] : [api.rebasing(m.parent)])] : [];
      st(`INSERT INTO tickets (id,source,outcome,title,body,repo,team,parent,blockers,rank,priority,stage,lane,job,kind,intent,opened,seen,line,updated,labels,roles,signed,closedBlockers,created)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET source=excluded.source, outcome=excluded.outcome,
        title=excluded.title, body=excluded.body, repo=excluded.repo, team=excluded.team, parent=excluded.parent, blockers=excluded.blockers, rank=excluded.rank, priority=excluded.priority,
        lane=excluded.lane, job=excluded.job, kind=excluded.kind, intent=excluded.intent, opened=excluded.opened, seen=excluded.seen, line=excluded.line, updated=excluded.updated, labels=excluded.labels, roles=excluded.roles, signed=excluded.signed, closedBlockers=excluded.closedBlockers, created=excluded.created`)
        .run(m.id, m.source, m.outcome ?? null, m.title ?? null, m.body ?? null, m.repo ?? null, m.team ?? null, m.parent, JSON.stringify(m.blockers), m.rank, m.priority, first, m.lane, m.job, m.kind ?? 'work', intent, opened, m.seen ?? null, lineStore(line), now(), JSON.stringify(m.labels), JSON.stringify(withAsked(m.roles ?? [], m, m.parent ? api.ticket(m.parent) : null)) /* a ticket whose text asks the owner is his to review, however it was filed; an audit ruled no pick is not */, m.signed ? 1 : 0, JSON.stringify(m.closedBlockers ?? []), created);
      if ((cur.tie ?? null) !== tie.flag) st('UPDATE tickets SET tie=? WHERE id=?').run(tie.flag, m.id);
      if (o && !CLOSED_STAGE.includes(cur.stage ?? first)) api.reopenLines(o, lineList(line).filter(n => !lineList(cur.line).includes(n)));
      if (t.body !== undefined) api.readLines(t.id, doneWhenDetail(t.body, { rows: true }));
      api.refreshStage(t.id);
      for (const move of moved) move();
      st(`INSERT OR IGNORE INTO outcomes (id,ord,created) SELECT ?,coalesce(max(ord),0)+1,? FROM outcomes`)
        .run(m.outcome ?? m.parent ?? m.id, now());
      changed('ticket');
      return api.ticket(t.id);
      });
    },
    // A ticket the tracker gave a new number (a Linear team move): its row, lines, history, runs and the links other tickets hold to it
    // move to the new number, so the board keeps one card. A row already stored under the new number keeps what the tracker said, and
    // the old copy's engine state (its line, verdicts, questions, runs) wins. The tracker's own inbound events keep the number they came with.
    renumber(from, to) {
      if (from === to || !api.ticket(from)) return false;
      api.tx(() => {
        const both = !!api.ticket(to);
        if (both) {
          // Two open runs cannot share a ticket: the old copy's one ends through the run door, while its ticket row still stands.
          if (st(`SELECT 1 FROM runs WHERE ticket=? AND state IN (${OPEN})`).get(to))
            for (const r of st(`SELECT id, state FROM runs WHERE ticket=? AND state IN (${OPEN})`).all(from)) api.moveRun(r.id, [r.state], 'cancelled', { reason: 'renumbered', by: 'renumbered' });
          const old = api.ticket(from);
          st('UPDATE tickets SET line=coalesce(line,?), tie=coalesce(tie,?), lane=coalesce(lane,?), created=coalesce(?,created) WHERE id=?').run(old.line == null ? null : lineStore(old.line), old.tie ?? null, old.lane ?? null, old.created ?? null, to);
          st('DELETE FROM tickets WHERE id=?').run(from);
          api.bumpChange(); // a delete fires no change trigger, and the ticket list is keyed on the change number
          for (const t of ['lines', 'reports']) if (st(`SELECT 1 FROM ${t} WHERE outcome=?`).get(from)) st(`DELETE FROM ${t} WHERE outcome=?`).run(to);
          st('DELETE FROM question_views WHERE ticket=? AND round IN (SELECT round FROM question_views WHERE ticket=?)').run(to, from);
          st('DELETE FROM outcomes WHERE id=? AND EXISTS (SELECT 1 FROM outcomes WHERE id=?)').run(to, from);
        } else st('UPDATE tickets SET id=? WHERE id=?').run(to, from);
        for (const [t, c] of [['tickets', 'parent'], ['tickets', 'outcome'], ['runs', 'ticket'], ['alarms', 'ticket'], ['question_views', 'ticket'],
          ['outcomes', 'id'], ['lines', 'outcome'], ['reports', 'outcome']]) st(`UPDATE ${t} SET ${c}=? WHERE ${c}=?`).run(to, from);
        st(`UPDATE layout SET id=? WHERE kind='cards' AND id=?`).run(to, from);
        for (const c of ['blockers', 'closedBlockers'])
          st(`UPDATE tickets SET ${c}=(SELECT json_group_array(CASE value WHEN ? THEN ? ELSE value END) FROM json_each(tickets.${c})) WHERE EXISTS (SELECT 1 FROM json_each(tickets.${c}) WHERE value=?)`).run(from, to, from);
        // A question and its answer never change; moving them to the ticket's new number is no change to what was asked or said, so the
        // guard is lifted for this one write and put back before the commit.
        db.exec('DROP TRIGGER entries_decision_kept');
        st('UPDATE entries SET ticket=? WHERE ticket=?').run(to, from);
        db.exec(DECISION_KEPT);
        for (const id of [to, ...st('SELECT id FROM tickets WHERE parent=?').all(to).map(r => r.id)]) api.refreshStage(id);
        changed('ticket');
      });
      log(`renumbered ${from} to ${to}`);
      return true;
    },
    // A ticket and a ticket's children come from the list read for this board change once it is read (api.board), else from their own row.
    ticket: id => { const b = listed(); return b ? thaw(b.byId.get(id)) : row(st('SELECT * FROM tickets WHERE id=?').get(id)); },
    outcome: id => { const o = st('SELECT id, ord, created FROM outcomes WHERE id=?').get(id); return o && { id: o.id, order: o.ord, created: o.created }; },
    outcomes: () => st('SELECT id, ord, created FROM outcomes ORDER BY ord, created, id').all().map(o => ({ id: o.id, order: o.ord, created: o.created })),
    placeOutcome(id, { order } = {}) {
      const cur = api.outcome(id);
      if (!cur) return null;
      st('UPDATE outcomes SET ord=? WHERE id=?').run(order ?? cur.order, id);
      changed('outcome');
      return api.outcome(id);
    },
    // Every ticket, read once per write to the tickets table: the tick and the API ask for this list many times between writes, and reading and
    // parsing every row each time kept the engine at a full core (live, 2026-12-19). The rows are frozen, as callers share them.
    tickets: () => {
      const k = stampOf('tickets');
      if (ticketsCache?.k !== k) {
        // The rows a write changed are read again and the rest are kept as they are (the same frozen objects), not every row of the
        // board. A row count that does not match the merge (a delete fires no change trigger) reads the whole list.
        const was = ticketsCache;
        let list = null, top = was?.top;
        const moved = top == null ? [] : ticketsAfter.all(top);
        if (moved.length) {
          const total = moved[0].total, byId = new Map(was.list.map(t => [t.id, t]));
          for (const r of moved) { delete r.total; byId.set(r.id, deepFreeze(row(r))); top = Math.max(top, r.change); }
          if (byId.size === total) list = Object.freeze([...byId.values()].sort((a, b) => (b.rank ?? -Infinity) - (a.rank ?? -Infinity) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)));
        }
        if (!list) {
          const all = st('SELECT * FROM tickets ORDER BY rank DESC, id').all();
          top = all.reduce((m, r) => Math.max(m, r.change), 0);
          list = Object.freeze(all.map(r => deepFreeze(row(r))));
        }
        ticketsCache = { k, top, list };
      }
      return ticketsCache.list;
    },
    // The tick's view of the board, one per board change: every ticket by id and each ticket's children, in list order. Shared and frozen.
    board: () => {
      const list = api.tickets();
      if (!ticketsCache.byId) {
        const byId = new Map(list.map(t => [t.id, t])), kids = new Map();
        for (const t of list) if (t.parent) (kids.get(t.parent) ?? kids.set(t.parent, []).get(t.parent)).push(t);
        Object.assign(ticketsCache, { byId, kids });
      }
      return ticketsCache;
    },
    children: id => { const b = listed(); return b ? (b.kids.get(id) ?? []).map(thaw) : st('SELECT * FROM tickets WHERE parent=? ORDER BY rank DESC, id').all(id).map(row); },
    parentIds: () => { const b = listed(); return new Set(b ? b.kids.keys() : st('SELECT DISTINCT parent FROM tickets WHERE parent IS NOT NULL').all().map(r => r.parent)); },
    page(table, { limit, offset }) {
      if (table !== 'runs') return { rows: st(`SELECT * FROM ${table} ORDER BY rank DESC, id LIMIT ? OFFSET ?`).all(limit, offset).map(table === 'tickets' ? row : r => r), total: st(`SELECT count(*) n FROM ${table}`).get().n };
      // Runs that are running come first, so a long-running one never falls past the page behind newer ended runs; then the newest
      // others. Each part is read in the order of its own index, never by a sort of every run (see RUN_PAGE_SQL).
      const active = st(RUN_PAGE_SQL.active).all();
      const head = active.slice(offset, offset + limit), room = limit - head.length;
      const rest = room > 0 ? st(RUN_PAGE_SQL.others).all(room, Math.max(0, offset - active.length)) : [];
      return { rows: head.concat(rest), total: st('SELECT count(*) n FROM runs').get().n };
    },
    changesAfter: (table, after) => st(`SELECT * FROM ${table} WHERE change > ? ORDER BY change`).all(after),
    topChange: table => st(`SELECT max(change) m FROM ${table}`).get().m ?? 0,
    countAfter: (table, after) => st(`SELECT count(*) n FROM ${table} WHERE change > ?`).get(after).n,
    stageCounts: () => Object.fromEntries(st('SELECT stage, count(*) n FROM tickets GROUP BY stage ORDER BY stage').all().map(r => [r.stage, r.n])),
    // Open tickets per repository: a reload may not drop a repository that still has one (src/config.mjs droppedRepos).
    openRepos: () => Object.fromEntries(st(`SELECT repo, count(*) n FROM tickets WHERE repo IS NOT NULL AND stage NOT IN (${sqlList(CLOSED_STAGE)}) GROUP BY repo`).all().map(r => [r.repo, r.n])),
    stoppedIds: () => st(`SELECT id FROM tickets WHERE stage='stopped' ORDER BY updated DESC, id`).all().map(r => r.id),
    // The one writer of the stage cache: it derives the stage and stores it when it differs, with a stage entry the tracker push reads.
    refreshStage(id, facts = stageFacts(reads, [id]).get(id)) {
      const t = api.ticket(id);
      if (!t) return null;
      const stage = stageOf(t, facts);
      if (stage !== t.stage) api.tx(() => {
        st('UPDATE tickets SET stage=?, updated=? WHERE id=?').run(stage, now(), id);
        api.addEntry({ ticket: id, kind: 'stage', body: { stage, ...(stage === 'stopped' ? api.stopCause(t, facts) : {}) }, key: `stage:${id}:${stage}:${now()}` });
        if (stage !== 'stopped') api.kvDelete(`${STOP_WHY}${id}`);
        changed('ticket');
      });
      return stage;
    },
    // Why a ticket is stopped, stored on its stage entry: a person (Drop it, or a move to Canceled in the tracker), a listed close (the
    // cause and its comment text were kept by setIntent), a failed run, or `run` for a cancelled run that no rule names (src/status-write.mjs).
    stopCause(t, facts) {
      if (t.intent === 'cancelled') {
        const why = api.kvJson(`${STOP_WHY}${t.id}`);
        return why?.cause ? { cause: why.cause, ...(why.text ? { text: String(why.text).slice(0, 1000) } : {}), ...(why.by ? { by: why.by } : {}) } : { cause: 'person' };
      }
      if (facts?.last?.state === 'failed') {
        if (!api.entries(t.id, 'finding').some(e => e.body?.dropped)) return { cause: 'failed' };
        const a = api.entries(t.id, 'answer').at(-1);
        return { cause: 'person', by: a ? `answer:${t.id}:${a.round}` : 'answer' };
      }
      return { cause: 'run' };
    },
    // Every ticket's stage cache read again from its runs and questions, at start: a rule that changed how a stage derives reaches the tickets already stored.
    refreshStages() {
      const facts = stageFacts(reads);
      let moved = 0;
      for (const { id } of st('SELECT id FROM tickets').all()) { const before = api.ticket(id)?.stage; if (api.refreshStage(id, facts.get(id) ?? {}) !== before) moved++; }
      return moved;
    },
    // `tracker`: the name of the tracker whose push writes statuses. Its tickets' intent is owed to it, never set here (OWED_INTENT).
    // A cancel names why (`why`: { cause, text?, by? }, src/status-write.mjs): a person's cancel with the record of the act, or a listed close
    // with the comment its write posts first. It is kept with the ticket until the stop is written.
    setIntent(id, intent, tracker = null, why = null) {
      const t = api.ticket(id);
      if (intent === 'cancelled' && why) api.kvJson(`${STOP_WHY}${id}`, why);
      if (tracked(t, tracker)) { if (t.intent !== intent) api.kv(`${OWED_INTENT}${id}`, intent); }
      else if (t) api.upsertTicket({ id, source: t.source, intent }, { by: 'engine' }); // setIntent is the engine's own write: a person's change comes in by the tracker read or the API
      return api.ticket(id)?.stage ?? null;
    },
    reopen(id, tracker = null) {
      return api.tx(() => {
        const t = api.ticket(id);
        if (t?.stage !== 'stopped') return null;
        const owed = tracked(t, tracker);
        if (owed && t.intent === 'cancelled') api.kv(`${OWED_INTENT}${id}`, 'open');
        st(`UPDATE tickets SET intent=CASE WHEN intent='cancelled' AND ?=0 THEN 'open' ELSE intent END, opened=? WHERE id=?`).run(owed ? 1 : 0, now(), id);
        return api.refreshStage(id);
      });
    },
    // A finished outcome the engine takes back (picks filed under it): open again, now. False when it is not done, and for every other
    // ticket: a done ticket never opens again (owner), new work is a new ticket (src/follow-up.mjs).
    reopenDone(id, tracker = null, { by = null, parentJob = 'review' } = {}) {
      return api.tx(() => {
        const t = api.ticket(id);
        if (t?.stage !== 'done' || t.job !== (parentJob ?? 'review')) return false;
        const owed = tracked(t, tracker), at = now();
        if (owed && t.intent !== 'open') api.kv(`${OWED_INTENT}${id}`, 'open');
        st(`UPDATE tickets SET intent=CASE WHEN ?=0 THEN 'open' ELSE intent END, opened=? WHERE id=?`).run(owed ? 1 : 0, at, id);
        if (by === 'engine') api.kv(`${ENGINE_OPENED}${id}`, String(at)); // the engine took it back: no person reopened it
        api.refreshStage(id);
        return true;
      });
    },
    // A parked ticket (held) whose earlier end the park lifts: it reads new, not stopped or done, until it runs again.
    lift(id) {
      return api.tx(() => {
        if (api.ticket(id)?.intent !== 'held') return null;
        const at = now();
        st('UPDATE tickets SET opened=? WHERE id=?').run(at, id);
        api.kv(`${ENGINE_OPENED}${id}`, String(at)); // the engine lifts the park when the question it waited on ended: no person opened it
        return api.refreshStage(id);
      });
    },
    lines: outcome => st(`SELECT ${LINE_COLS} FROM lines WHERE outcome=? ORDER BY line`).all(outcome).map(lineRow),
    // The lines of every outcome that has a line at wait, by outcome: the router's one read for its watch holds.
    watched: () => linesBy(`WHERE outcome IN (SELECT outcome FROM lines WHERE state='wait')`),
    // The lines that carry a proof, by outcome: the proof scheduler's one read on each tick (src/proof-schedule.mjs), never the
    // whole board's lines.
    proofLines: () => linesBy('WHERE proof IS NOT NULL'),
    // The lines whose proof the owner removed and that no answer has met yet, by outcome (src/proof-remove.mjs).
    removedLines: () => linesBy("WHERE removed IS NOT NULL AND state != 'met'"),
    // Takes the proof off line `line`: its reason is kept ({ by, at, reason, pick }), and its judged time is cleared so a review judges it again, its check-ins stay as history, nothing is scheduled.
    removeProof(outcome, line, { by, reason, pick = true }) {
      api.tx(() => {
        const l = api.lines(outcome).find(x => x.line === line);
        if (!l) throw new Error(`${outcome} has no Done-when line ${line}`);
        st('UPDATE lines SET proof=NULL, mark=NULL, next=NULL, at=NULL, removed=? WHERE outcome=? AND line=?').run(JSON.stringify({ by, at: now(), reason, pick }), outcome, line);
        changed('line');
      });
    },
    // The lines of every outcome, by outcome: a whole ticket list's one read of them, kept until a line is written (a step or act
    // write builds the list again but changes no line). Shared: a reader does not change it.
    allLines: () => memo('allLines', ['lines'], () => linesBy('', allRead ??= db.prepare(linesSql('')))),
    // The next look of a line at wait (ms), or null for none: the look clock of a proof line (src/watch.mjs restoreLookClocks).
    lookAt(outcome, line, at) {
      st(`UPDATE lines SET next=? WHERE outcome=? AND line=? AND state='wait'`).run(at, outcome, line);
      changed('line');
    },
    // The owner's answer at a line's date: a new date for lines still at wait, or stop (not met and `stopped`, so it cannot wait again).
    watchLines(outcome, lines, { due = null, stop = false }) {
      for (const n of lines) {
        if (stop) st(`UPDATE lines SET state='not met', next=NULL, wake=NULL, due=NULL, stopped=1 WHERE outcome=? AND line=? AND state='wait'`).run(outcome, n);
        else st(`UPDATE lines SET due=?, stopped=NULL WHERE outcome=? AND line=? AND state='wait'`).run(due, outcome, n);
      }
      changed('line');
    },
    // A new title written by the engine (a line's key put in it): stored now, so the tie holds at once, and sent to the tracker
    // by the next tick (src/outcomes.mjs sendKeys). The same for a text whose Done-when lines gained keys.
    // An engine change to a title or text, owed to the tracker. The send keeps the text the tracker held before it (`was`), so a
    // tracker edit made in between is pulled, never written over (src/outcomes.mjs sendKeys).
    retitle(id, title) { api.reword(id, 'title', title); },
    rebody(id, body) { api.reword(id, 'body', body); },
    reword(id, what, text) {
      const t = api.ticket(id); if (!t || t[what] === text) return;
      const key = `send:${what}:${id}`, owed = api.kv(key);
      api.upsertTicket({ id, source: t.source, [what]: text });
      if (owed === null || owed === '1') api.kvJson(key, { was: t[what] ?? null });
    },
    // line: one whole number from 1, a list of them (a ticket may serve several Done-when lines), or null.
    setLine(id, line) {
      const list = lineList(line);
      if (line !== null && !(list.length > 0 && list.every(n => Number.isInteger(n) && n >= 1))) throw new Error('line must be a whole number from 1, a list of them, or null');
      return api.tx(() => {
        const t = api.ticket(id);
        if (!t) return null;
        const o = t.outcome ?? t.parent;
        if (line !== null && !o) throw httpError(400, `${id} has no outcome to serve`, { code: 'no_outcome' });
        for (const n of line === null ? [] : list) if (!api.lines(o).some(l => l.line === n)) throw httpError(400, `${o} has no Done-when line ${n}`, { code: 'no_line' });
        st('UPDATE tickets SET line=?, updated=? WHERE id=?').run(lineStore(line), now(), id);
        if (!CLOSED_STAGE.includes(t.stage)) api.reopenLines(o, list.filter(n => !lineList(t.line).includes(n)));
        // The tie lives in the title: one line puts its key there, none takes the keys off; several are kept here and flagged, and
        // the title names each of their keys (one key alone would tie the ticket back to that one line on the next read).
        const keys = list.map(n => api.lines(o).find(l => l.line === n)?.key).filter(Boolean), key = list.length === 1 ? keys[0] : null;
        if (line === null || key) api.retitle(id, withKey(t.title, key));
        else if (keys.length > 1) api.retitle(id, withKey(t.title, keys.join('] [')));
        changed('ticket');
        return api.ticket(id);
      });
    },
    // A ticket still to do that joins a met line opens it again: its result is cleared, and the line's tick comes off the
    // outcome's text, sent to the tracker by the next tick (rebody).
    reopenLines(outcome, joined) {
      for (const l of api.lines(outcome).filter(x => x.state === 'met' && joined.includes(x.line))) {
        st(`UPDATE lines SET state='open', value=NULL, evidence=NULL, run=NULL, at=NULL WHERE outcome=? AND line=?`).run(outcome, l.line);
        // A proof line's mark is forgotten too, or it still reads as met and is never checked again; the old readings never count.
        const made = api.checkIns(outcome, l.line).map(x => x.made).filter(Number.isFinite);
        if (l.proof) api.markLine(outcome, l.line, { since: now(), ...(made.length ? { from: Math.max(...made) } : {}) });
        const body = tickLine(api.ticket(outcome)?.body, l.line, l.text, false);
        if (body !== null) api.rebody(outcome, body);
        changed('line');
      }
    },
    // A line asked for on a ticket the engine does not know yet (a filer made it in the tracker and calls before the next
    // pull): kept 7 days under intake `pendingLine:<id>`, applied when the ticket first arrives. { line, at } or null.
    setPendingLine(id, line) {
      api.prunePendingLines();
      if (line === null) api.dropPendingLine(id); else api.kvJson(`pendingLine:${id}`, { line, at: now() });
    },
    pendingLine(id) {
      const v = api.kv(`pendingLine:${id}`);
      if (v === null) return null;
      const p = JSON.parse(v);
      if (now() - p.at > PENDING_LINE_MS) { api.dropPendingLine(id); return null; }
      return p;
    },
    dropPendingLine: id => api.kvDelete(`pendingLine:${id}`),
    prunePendingLines() { for (const k of api.kvKeys('pendingLine:')) api.pendingLine(k.slice('pendingLine:'.length)); },
    // An outcome's Done-when lines, read again from its text. A line is matched to a stored one by its text (two that read alike
    // pair in order), so a line that moved keeps its state, evidence and the tickets that serve it; a reworded line is a new open
    // line, and a removed one drops the ticket references to it.
    readLines(outcome, lines) {
      api.tx(() => {
        const old = api.lines(outcome), used = new Set(), moved = new Map(), wasAt = [];
        // The After rows are checked as a set: a row that names no line or closes a cycle is stored as its reason.
        const next = checkAfter(lines.map((l, i) => {
          const { text, detail = null, key = null, rows = null } = typeof l === 'string' ? { text: l } : l;
          // A line keeps its key when reworded or moved: the key matches first, then the text. A reworded line is open again.
          const was = (key && old.find(o => o.key === key && !used.has(o.line))) || old.find(o => o.text === text && !used.has(o.line));
          if (was) { used.add(was.line); moved.set(was.line, i + 1); }
          wasAt[i] = was;
          const fresh = { state: 'open', value: null, evidence: null, run: null, at: null, method: null, next: null, wake: null, due: dueOf(text, now()), stopped: null, waits: null, mark: null, settled: null };
          // The proof stays with its line (key, then text): it is written by the one proof writer, never read from the text. So does the owner's
          // decision that it needs none (`removed`): a reworded line keeps it, and only a saved proof or a deleted line drops it.
          return { ...(was && was.text === text ? was : fresh), line: i + 1, key, text, detail, proof: was?.proof ?? null, removed: was?.removed ?? null, after: afterOf(text, rows ?? detail),
            mark: was?.proof ? (was.text === text ? was.mark : fresh.mark) ?? null : null, edits: was?.edits ?? null };
        }));
        const COLS = LINE_COLS.split(', ');
        const stored = (x, c) => (JSON_COLS.includes(c) ? waitsText(x[c]) : x[c]);
        for (const n of next) {
          const cur = old.find(o => o.line === n.line);
          if (cur && COLS.every(c => stored(cur, c) === stored(n, c))) continue;
          st(`INSERT INTO lines (outcome,${COLS}) VALUES (?,${COLS.map(() => '?')}) ON CONFLICT(outcome,line) DO UPDATE
            SET ${COLS.slice(1).map(c => `${c}=excluded.${c}`)}`).run(outcome, ...COLS.map(c => stored(n, c)));
        }
        st('DELETE FROM lines WHERE outcome=? AND line>?').run(outcome, lines.length);
        // Each ticket's line follows its line to where it moved; a line that is gone drops out (a list keeps the lines that remain).
        // A line set before the outcome had any stored lines has nothing to follow: it stays while the outcome has that many lines.
        const to = n => (old.some(o => o.line === n) ? moved.get(n) : n <= lines.length ? n : undefined);
        for (const t of st('SELECT id, line FROM tickets WHERE coalesce(outcome,parent)=? AND line IS NOT NULL').all(outcome)) {
          const all = lineList(typeof t.line === 'string' ? t.line.split(',').map(Number) : t.line);
          const kept = lineList(all.map(to).filter(Boolean));
          if (lineStore(kept) !== lineStore(all)) st('UPDATE tickets SET line=? WHERE id=?').run(lineStore(kept), t.id);
        }
        // Then each child ties again by the key in its title (a child read before its outcome is tied here).
        const now_ = api.lines(outcome);
        for (const c of st(`SELECT id, title, line, tie FROM tickets WHERE coalesce(outcome,parent)=? AND id<>? AND kind<>'gate'`).all(outcome, outcome)) {
          const tie = tieOf(c.title, now_);
          if (tie.line && String(tie.line) !== String(c.line)) st('UPDATE tickets SET line=? WHERE id=?').run(tie.line, c.id);
          if ((c.tie ?? null) !== tie.flag) st('UPDATE tickets SET tie=? WHERE id=?').run(tie.flag, c.id);
        }
        // A new line written with no proof gets its own judged proof from its words (src/line-proof.mjs); an old line never does.
        const { fresh, seen } = newLines({ old, next: next.map((n, i) => ({ ...n, was: wasAt[i] })), seen: api.kvJson(`${LINES_SEEN}${outcome}`), ticket: api.ticket(outcome), now: now() });
        if (JSON.stringify(seen) !== api.kv(`${LINES_SEEN}${outcome}`)) api.kvJson(`${LINES_SEEN}${outcome}`, seen);
        for (const n of fresh) api.setTypedProof(outcome, n, ownProof(outcome, next[n - 1]), OWN_PROOF_BY);
        changed('line');
      });
    },
    // verdicts: { line, state (met, wait or not met), value, evidence, method, settled (a met line the owner's answer waived or dropped), for a wait
    // its next look and wake events, and for a line not met its wait reason (the line numbers it waits on, or "owner") }.
    // A method left out keeps the line's last one, so the next look counts the same way. A verdict's `at` keeps the line's time (a proofed line's row).
    judgeLines(outcome, run, verdicts) {
      api.tx(() => {
        for (const v of verdicts) {
          const state = v.state, text = x => (x == null ? null : String(x));
          const r = st('UPDATE lines SET state=?, value=?, evidence=?, method=coalesce(?, method), next=?, wake=?, waits=?, settled=?, run=?, at=? WHERE outcome=? AND line=?')
            .run(state, text(v.value), text(v.evidence), text(v.method), state === 'wait' ? v.next : null, state === 'wait' ? v.wake ?? null : null,
              state === 'not met' ? waitsText(v.waits) : null, state === 'met' ? waitsText(v.settled) : null, run, 'at' in v ? v.at : now(), outcome, v.line);
          if (r.changes !== 1) throw new Error(`${outcome} has no Done-when line ${v.line}`);
        }
        changed('line');
      });
      return api.lines(outcome);
    },
    // The typed proof of line `line`, checked by its one writer first (src/proof-write.mjs writeProofs, which calls this): stored as
    // the line's proof, kept when the text is read again. by: who wrote it. A changed source restarts the count (and opens a line its proof met) and a changed target
    // judges the stored check-ins again (recount); no check-in is deleted, and the edit is recorded on the line.
    setTypedProof(outcome, line, proof, by = 'agent') {
      api.tx(() => {
        const at = api.lines(outcome).find(x => x.line === line);
        if (!at) throw new Error(`${outcome} has no Done-when line ${line}`);
        // A new line's own proof (src/line-proof.mjs) that nothing read yet stands in for no proof: a writer's proof lands as its first.
        const l = isOwnProof(at.proof) && !api.checkIns(outcome, line).length ? { ...at, proof: null, mark: null, edits: null } : at;
        const { mark, edits } = recount(l, proof, proofChanges(l.proof, proof), by, now());
        // A line its proof met, whose source or machine is now another, was met by a reading that no longer counts: it opens again.
        if (editReopens(l, proof)) api.reopenLines(outcome, [line]);
        // A first proof clears what was written before it existed: that value and evidence are no reading of the proof.
        if (!l.proof) st('UPDATE lines SET value=NULL, evidence=NULL WHERE outcome=? AND line=?').run(outcome, line);
        st('UPDATE lines SET proof=?, mark=?, edits=?, next=NULL, removed=NULL WHERE outcome=? AND line=?').run(JSON.stringify(keptProof(l.proof, proof)), waitsText(mark), waitsText(edits), outcome, line);
        changed('line');
      });
    },
    // The proof mark of a line (src/proof-watch.mjs): its state, count and reason, when counting began and the reading it restarted after.
    markLine(outcome, line, mark) {
      st('UPDATE lines SET mark=? WHERE outcome=? AND line=?').run(waitsText(mark), outcome, line);
      changed('line');
    },
    // The check-ins a look returns for line `line`, each { value, made (ms or ISO time the proof was made), source?, unread?, reason?, began? (when the run that read it began) },
    // or { skipped: <reason>, made? } for a look that read nothing on purpose (it counts neither way). It may carry `items` (the named things
    // behind the value, [{ name, ok, url? }]) and `itemsCut` (how many were left out), stored as given:
    // one entry each, so a check-in returned again (a look after a pause, or out of order) is counted once; a read one returned
    // again is kept as seen at this look (checkIns gives it `got`, the last look that returned it: a Clock line read today is not late,
    // whatever day its proof was made). A check-in whose source could not be read is stored unread, with no value, at the look's time
    // when it names none. Returns how many were new.
    addCheckIns(outcome, line, checkIns) {
      const l = api.lines(outcome).find(x => x.line === line);
      if (!l) throw new Error(`${outcome} has no Done-when line ${line}`);
      return api.tx(() => checkIns.reduce((n, r) => {
        const unread = r.unread === true, skipped = typeof r.skipped === 'string', made = madeAt(r.made ?? (unread || skipped ? now() : undefined));
        if (!Number.isFinite(made)) throw new Error(`a check-in of ${outcome} line ${line} has no time its proof was made`);
        const body = { line: sampleLine(l), value: unread || skipped ? null : r.value ?? null, source: r.source ?? (l.proof ? sourceText(l.proof) : null), made,
          ...(unread ? { unread: true, reason: r.reason ?? null, ...(typeof r.code === 'string' ? { code: r.code } : {}) } : {}), ...(skipped ? { skipped: r.skipped } : {}), ...(r.manual ? { manual: true } : {}), ...(r.by === 'owner' ? { by: 'owner' } : {}), ...(r.saw ? { saw: r.saw } : {}), ...(Array.isArray(r.items) ? { items: r.items } : {}), ...(r.itemsCut > 0 ? { itemsCut: r.itemsCut } : {}), ...(Number.isFinite(r.began) ? { began: r.began } : {}), ...(Array.isArray(r.detail) && r.detail.length ? { detail: r.detail } : {}) };
        const key = `${samplePrefix(outcome, l)}${made}`;
        if (api.addEntry({ ticket: outcome, kind: 'sample', key, body })) return n + 1;
        if (!unread) api.addEntry({ ticket: outcome, kind: 'sample', key: `${key}@${now()}`, body });
        return n;
      }, 0));
    },
    // A line's check-ins, oldest proof first, each once with `got`: the last time a look returned it. A manual check-in (one the
    // owner asked for: src/proof-read.mjs checkNow) is shown only, never counted, so only a reader that shows asks for it (manual: true).
    checkIns(outcome, line, { manual = false } = {}) {
      const l = api.lines(outcome).find(x => x.line === line);
      return l ? gatherCheckIns(api.keyed(samplePrefix(outcome, l)), manual, !!l.proof?.window) : [];
    },
    // The check-ins of every line in one read, as `(outcome, line record) => checkIns` with checkIns' shape: a whole ticket list's
    // one read of them, never one for each line.
    allCheckIns() {
      const by = memo('allCheckIns', ['entries#sample'], () => {
        const out = new Map();
        for (const e of api.keyed('sample:')) {
          const k = e.key.split('@')[0], prefix = k.slice(0, k.lastIndexOf(':') + 1);
          (out.get(prefix) ?? out.set(prefix, []).get(prefix)).push(deep(e));
        }
        return out;
      });
      return (outcome, l, { manual = false } = {}) => gatherCheckIns(by.get(samplePrefix(outcome, l)) ?? [], manual, !!l.proof?.window);
    },
    // The body of a `resumed` or `saved` entry is written again in place: how the start went, or the new ids of its commits. No other
    // kind changes once written. A job's handle has it, behind the fence (forRun). False: there is no such entry.
    rewriteEntry(key, body) {
      const row = st(`SELECT kind FROM entries WHERE key=? AND kind IN ('resumed','saved')`).get(key);
      if (row) assertBody(row.kind, body);
      const r = st(`UPDATE entries SET body=? WHERE key=? AND kind IN ('resumed','saved')`).run(JSON.stringify(body), key);
      if (r.changes) changed('entry');
      return r.changes === 1;
    },
    addEntry(e) {
      assertValid('entry', e);
      assertBody(e.kind, e.body);
      const key = e.key ?? `${e.ticket}:${e.kind}:${e.round ?? 0}:${JSON.stringify(e.body)}`;
      // The one writer of an owner question (src/questions.mjs, ask, writes through here). A question that repeats the ticket's last one,
      // which he answered with one of its choices and no words, on the same state is not written: the state is the words, the ticket's
      // text, which of its steps are done, and each agent round (owner, 2026-12-10: a ticket was asked five times in three minutes).
      const sig = e.kind === 'question' && questionState(e.ticket, e.body), was = sig && st(`SELECT q.round, q.body, a.body answer FROM entries q
        LEFT JOIN entries a ON a.ticket=q.ticket AND a.kind='answer' AND a.round=q.round WHERE q.ticket=? AND q.kind='question' ORDER BY q.round DESC LIMIT 1`).get(e.ticket);
      const said = was?.answer && JSON.parse(was.answer);
      if (said && !said.text?.trim() && api.kv(`question-state:${e.ticket}`) === `${was.round} ${sig}` && JSON.parse(was.body).choices?.some(c => c.label === said.choice)) return false;
      const r = st('INSERT OR IGNORE INTO entries (key,ticket,kind,round,body,at) VALUES (?,?,?,?,?,?)')
        .run(key, e.ticket, e.kind, e.round ?? null, JSON.stringify(e.body), now());
      if (r.changes === 1 && sig) api.kv(`question-state:${e.ticket}`, `${e.round} ${sig}`);
      if (r.changes === 1) changed('entry');
      return r.changes === 1;
    },
    // The one failure counter: a fault count and the time (until) before which the next try waits. A row with no text is only a
    // counter, never listed; text makes it an alarm. Returns the count, which a repeat raises from 1 again after a clear.
    // An alarm (text) has a class, a cause and episodes (see src/alarm-classes.mjs). `cause` is what failed, in a short reason code (no
    // ticket, pull request, run, count or time: they are removed); `error` is the fault that raised it (a short one makes it a wait);
    // `refused` ({ call, status, untried, named }) is a refused call; `class` is a writer's own class for a raise the table cannot tell.
    // A new episode starts at the first raise, at a raise after a clear and when the cause changes: first and count start again.
    // A repeat with the same cause and text changes count, last and until only, and sends no change.
    alarm({ key, ticket = null, text = '', until = null, cause = null, error = null, refused = null, class: explicit = null }) {
      text = String(text);
      if (text && OLD_MERGE_ALARM.test(key)) return 0; // a retired merge alarm: no writer, an older engine process included, stores one
      if (!text) {
        return st(`INSERT INTO alarms (key,ticket,text,count,first,last,until) VALUES (?,?,?,1,?,?,?) ON CONFLICT(key) DO UPDATE
          SET text=excluded.text, count=CASE WHEN alarms.count=0 THEN 1 ELSE alarms.count+1 END, last=excluded.last, until=excluded.until RETURNING count`)
          .get(key, ticket, text, now(), now(), until).count;
      }
      const cls = classOf(key, { short: !!error && isShortFault(error), refused, explicit }), why = causeOf(key, cause, refused), t = now();
      if (cls === 'wait' && until == null) until = t + WAIT_DEFAULT_MS;
      const row = st('SELECT text, count, cause FROM alarms WHERE key=?').get(key);
      if (!row || row.count === 0 || (row.cause != null && row.cause !== why)) {
        st(`INSERT INTO alarms (key,ticket,text,count,first,last,until,class,cause,acted,action,acted_at) VALUES (?,?,?,1,?,?,?,?,?,0,NULL,NULL) ON CONFLICT(key) DO UPDATE
          SET ticket=excluded.ticket, text=excluded.text, count=1, first=excluded.first, last=excluded.last, until=excluded.until, class=excluded.class, cause=excluded.cause,
          acted=0, action=NULL, acted_at=NULL, recovered_at=CASE WHEN alarms.cause IS excluded.cause THEN alarms.recovered_at ELSE NULL END`).run(key, ticket, text, t, t, until, cls, why);
        changed('alarm');
        return 1;
      }
      if (row.text === text && row.cause === why) return st('UPDATE alarms SET count=count+1, last=?, until=? WHERE key=? RETURNING count').get(t, until, key).count;
      const n = st('UPDATE alarms SET text=?, count=count+1, last=?, until=?, class=?, cause=? WHERE key=? RETURNING count').get(text, t, until, cls, why, key).count;
      changed('alarm');
      return n;
    },
    alarmed: key => ({ count: 0, until: null, ...st('SELECT count, until FROM alarms WHERE key=? AND count>0').get(key) }),
    // A cleared alarm keeps its row with count 0, a change the stream sends; a counter row is dropped. The row keeps its class, cause,
    // acted and acted_at, and adds the recovery to the list of the last day (recovered_at).
    // `counted: false` is a clear that is no recovery: a wait alarm past its end time, cleared by the alarm pass (src/alarm-fix.mjs).
    // An alarm of a refused call (engine:refused:<call>:<target>) is not cleared while the call's last logged answer for that target is a
    // refusal; a good answer, or a target taken out of the settings, clears it with `force`.
    clearAlarm(key, { counted = true, force = false } = {}) {
      if (!force && key.startsWith('engine:refused:')) {
        const rest = key.slice(15), at = rest.indexOf(':'), call = rest.slice(0, at), target = rest.slice(at + 1);
        const last = at > 0 ? st(`SELECT event FROM outbound_log WHERE call=? AND target=? AND event IN ('refused','good') ORDER BY id DESC LIMIT 1`).get(call, target) : null;
        if (last?.event === 'refused') return false;
      }
      st(`DELETE FROM alarms WHERE key=? AND text=''`).run(key);
      const t = now(), was = st(`SELECT recovered_at FROM alarms WHERE key=? AND count>0`).get(key);
      if (!was) return false;
      let list = []; try { list = JSON.parse(was.recovered_at ?? '[]'); } catch { /* unreadable: start the list again */ }
      list = [...list.filter(x => t - x < 24 * 3600_000), ...(counted ? [t] : [])];
      const r = st(`UPDATE alarms SET count=0, text='recovered', last=?, recovered_at=? WHERE key=? AND count>0`).run(t, JSON.stringify(list), key);
      if (r.changes) changed('alarm');
      return r.changes > 0; // true when an alarm was up and is now cleared (a recovery)
    },
    // Drops every alarm row of a retired cause, its recoveries too: the cause no longer exists, so its clear is no recovery and
    // must not count toward the repeat rule of the alarm pass (src/alarm-fix.mjs).
    dropAlarms(prefix) {
      const r = st('DELETE FROM alarms WHERE substr(key,1,?)=?').run(prefix.length, prefix);
      if (r.changes) changed('alarm');
      return r.changes;
    },
    // Something acted on a standing alarm (a fix ticket, a retry, a question): what it did and when.
    alarmActed(key, action) {
      const r = st(`UPDATE alarms SET acted=1, action=?, acted_at=? WHERE key=? AND count>0 AND text<>''`).run(String(action).slice(0, 300), now(), key);
      if (r.changes) changed('alarm');
      return r.changes > 0;
    },
    // Every alarm row with text, a cleared one too (its recoveries of the last day stay on it): what the alarm pass reads.
    alarmRows: () => st(`SELECT * FROM alarms WHERE text<>'' ORDER BY first, key`).all(),
    alarms: (...tickets) => st(alarmsSql(tickets)).all(...tickets),
    // The bodies are parsed once for each stored list (a list that changes is a new array), so a loop that asks for the same prefix again for each ticket parses nothing again.
    keyed: prefix => { const raw = keyedRows(prefix); let rows = parsedKeyed.get(raw); if (!rows) parsedKeyed.set(raw, rows = raw.map(r => ({ ...r, body: JSON.parse(r.body) }))); return rows.map(r => ({ ...r })); },
    // The stored events whose key starts with the prefix, oldest first (src/fault-untyped.mjs reads the second source of the fault records).
    eventsKeyed: prefix => st('SELECT key, type, ticket, at FROM events WHERE key >= ? AND key < ? ORDER BY at, rowid').all(prefix, `${prefix}\uffff`),
    // Add fields to the body of one stored entry (the fault record keeps the id of the fix ticket it filed or joined).
    patchEntry(key, patch) {
      const row = st('SELECT kind, body FROM entries WHERE key=?').get(key);
      if (!row) return false;
      const body = JSON.parse(JSON.stringify({ ...JSON.parse(row.body), ...patch })); // as stored: an undefined field is gone
      assertBody(row.kind, body);
      st('UPDATE entries SET body=? WHERE key=?').run(JSON.stringify(body), key);
      changed('entry');
      return true;
    },
    // The answers, notes and instructions of a ticket; and its entries as a screen shows them (the newest SHOWN_SAVES saves and resumes only).
    entriesLoaded: () => bookLoaded,
    // The tickets that hold more than `limit` rows of one kind (src/runaway-rows.mjs).
    entryRunaways: limit => st('SELECT ticket, kind, COUNT(*) AS n FROM entries GROUP BY ticket, kind HAVING COUNT(*) > ? ORDER BY n DESC').all(limit),
    saidEntries: ticket => entryRows(ticket, SAID).text.map(r => ({ ...r, body: viewed(r) })),
    shownEntries: ticket => entryRows(ticket, SHOWN).text.map(r => ({ ...r, body: viewed(r) })),
    entries: (ticket, kind) => entryRows(ticket, kind || '').text.map(r => ({ ...r, body: viewed(r) })),
    // The reader's wording of a question (see question_views): the view alone, or null.
    questionView: (ticket, round) => { const v = st('SELECT body FROM question_views WHERE ticket=? AND round=?').get(ticket, round); return v ? JSON.parse(v.body) : null; },
    setQuestionView(ticket, round, view) {
      st('INSERT INTO question_views (ticket, round, body, at) VALUES (?,?,?,?) ON CONFLICT(ticket, round) DO UPDATE SET body=excluded.body, at=excluded.at').run(ticket, round, JSON.stringify(view), now());
      changed('entry');
    },
    entrySeq: key => (key === undefined ? st('SELECT COALESCE(MAX(rowid),0) m FROM entries').get().m : st('SELECT rowid FROM entries WHERE key=?').get(key)?.rowid ?? 0),
    entriesAfter: (seq, { ticket = null, kind = null, source = null } = {}) => st(`SELECT e.rowid seq, e.key, e.ticket, e.kind, e.body FROM entries e WHERE e.rowid > ?1 AND (?2 IS NULL OR e.ticket=?2) AND (?3 IS NULL OR e.kind=?3)
      AND (?4 IS NULL OR EXISTS (SELECT 1 FROM tickets t WHERE t.id=e.ticket AND t.source=?4)) ORDER BY e.rowid`).all(seq, ticket, kind, source).map(r => ({ ...r, body: JSON.parse(r.body) })),
    // The outcomes a ticket's own filings made: the head of each, when it was new at that time (a reused one is not counted).
    // Each ticket's latest engine stop (a `stopped` entry, src/controller.mjs) that no run started after: its body and time, by ticket.
    // The card shows only the stops of CARD_STOPS; every other cut is written for the count of unsaved stops (src/stops-unsaved.mjs) and no more.
    // Kept until a stop or a run is written, and shared: a reader does not change it.
    stops: () => memo('stops', ['entries:stopped', 'runs'], () => {
      const shown = CARD_STOPS.map(x => `'${x}'`).join(',');
      return new Map(st(`SELECT e.ticket, e.body, e.at FROM entries e WHERE e.kind='stopped' AND json_extract(e.body,'$.reason') IN (${shown})
        AND e.rowid=(SELECT max(rowid) FROM entries WHERE kind='stopped' AND ticket=e.ticket AND json_extract(body,'$.reason') IN (${shown}))
        AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.ticket=e.ticket AND r.started > e.at)`).all().map(r => [r.ticket, { ...JSON.parse(r.body), at: r.at }]));
    }),
    // Kept until a filing or a ticket is written, and shared: a ticket's first entry never gets an earlier time.
    filedOutcomes: () => memo('filedOutcomes', ['entries:made', 'tickets'], () => {
      const out = new Map();
      for (const r of st(`SELECT e.key, t.id, e.at FROM entries e JOIN tickets t ON t.id=json_extract(e.body,'$.id')
        WHERE e.kind='made' AND e.key LIKE 'outcome:%:outcome' AND COALESCE((SELECT MIN(f.at) FROM entries f WHERE f.ticket=t.id), e.at) >= e.at - 60000 ORDER BY e.rowid`).all()) {
        const by = /^outcome:(?:pick:|fix:)?([^#:]+)/.exec(r.key)?.[1];
        if (by && by !== r.id) (out.get(by) ?? out.set(by, []).get(by)).push({ id: r.id, at: r.at });
      }
      return out;
    }),
    // One read of every open question answers each ticket's, until the next write.
    // Each ticket's open question from one index per view: a tick asks for every ticket's, and copying every open question per ask
    // took a fifth of a tick on a board of 3,000 tickets and 600 questions (live copy, 2026-12-20).
    openQuestion: ticket => { const r = openByTicket().get(ticket); return r ? { ...r, body: viewed(r) } : null; },
    openQuestionIds: () => [...openByTicket().keys()], // in the order asked
    // Open questions that hold work: a missed-look alarm and a producer question hold none (holdsNoWork). One query for the whole board,
    // its bodies read once per view.
    workQuestionIds: () => [...memo('workQuestions', ASKS, () => [...openByTicket().values()].filter(r => !holdsNoWork(JSON.parse(r.body))).map(r => r.ticket))],
    // The bytes of a blob are a file beside the database (src/blobs.mjs). A text is stored gzipped when that is smaller; the hash is
    // of the text. A row is gzipped when it starts with the gzip mark, which no UTF-8 text does, so a row stored raw before reads as it is.
    putBlob: (data, type = 'application/octet-stream') => files.put(data, type),
    blob: hash => files.get(hash),
    // The background pass that moves rows to files and removes the files of gone rows; `files` empties, fills back and shrinks.
    tidyFiles: options => files.tidy(options),
    emptyRows: options => files.drop(options),
    keepRows: () => files.keep(),
    filesStatus: () => files.status(),
    shrink: () => files.shrink(),
    // The inputs of runs that ended more than `days` ago are dropped with their blobs, except the pictures and documents a later run of
    // the ticket reads. A blob another row, a run's runbook or an entry still names stays. Returns the count of blobs deleted.
    // The entries are read once for all of them, a slice at a time with a turn between, so the engine answers meanwhile; one search of
    // every entry for each blob held it for over a minute. What was written during that read is read again inside the write.
    async pruneRunInputs(days = 14, { slice = 2000 } = {}) {
      const old = `run IN (SELECT id FROM runs WHERE ended IS NOT NULL AND ended < ?) AND role NOT IN ('pictures','documents')`, before = now() - days * DAY;
      const hashes = new Set(db.prepare(`SELECT DISTINCT hash FROM run_inputs WHERE ${old}`).all(before).map(r => r.hash));
      if (!hashes.size) return 0;
      const named = new Set();
      const note = rows => { for (const { body } of rows) for (const [hex] of body.matchAll(/[0-9a-f]{64,}/g)) {
        if (hex.length === 64) { if (hashes.has(hex)) named.add(hex); } else for (const h of hashes) if (hex.includes(h)) named.add(h);
      } };
      const from = db.prepare('SELECT COALESCE(MAX(change), 0) AS n FROM entries').get().n;
      const part = db.prepare('SELECT rowid AS id, body FROM entries WHERE rowid > ? ORDER BY rowid LIMIT ?');
      for (let at = 0, rows; (rows = part.all(at, slice)).length; at = rows.at(-1).id) { note(rows); await new Promise(ok => setImmediate(ok)); }
      return api.tx(() => {
        note(db.prepare('SELECT body FROM entries WHERE change > ?').all(from));
        st(`DELETE FROM run_inputs WHERE ${old}`).run(before);
        const used = new Set(db.prepare('SELECT hash FROM run_inputs UNION SELECT runbook_hash FROM runs WHERE runbook_hash IS NOT NULL').all().map(r => r.hash));
        let n = 0;
        for (const h of hashes) if (!named.has(h) && !used.has(h)) n += st('DELETE FROM blobs WHERE hash=?').run(h).changes;
        return n;
      });
    },
    // Fingerprint a run step's inputs ({ role: text }): each text is a blob, and a role gets a new row only when its
    // hash differs from the one last recorded for the step, so a resumed run with changed inputs records the change.
    recordInputs(run, step, inputs) {
      for (const text of Object.values(inputs)) if (text != null) files.stage(String(text), 'text/plain'); // the files first: none is written inside a transaction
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
    // The tries (src/tries.mjs): one row for each send of one agent step to one machine. tryOpen gives the try its number among the
    // step's tries and puts the machine on the run; tryEnd closes an open try once (the first end stands).
    tryOpen({ run, step, ticket = null, machine, sheet = null, needs = null, inputs = null }) {
      return api.tx(() => {
        const n = (st('SELECT max(n) AS n FROM tries WHERE run=? AND step=?').get(run, step)?.n ?? 0) + 1;
        const id = Number(st('INSERT INTO tries (run,step,n,ticket,machine,sheet,needs,inputs,start) VALUES (?,?,?,?,?,?,?,?,?)').run(run, step, n, ticket, machine, sheet, needs == null ? null : JSON.stringify(needs), inputs, now()).lastInsertRowid);
        st('UPDATE runs SET machine=? WHERE id=?').run(machine, run);
        return id;
      });
    },
    tryEnd: (id, ended, why = null, reach = null) => st('UPDATE tries SET "end"=?, ended=?, why=?, reach=? WHERE id=? AND ended IS NULL').run(now(), ended, why == null ? null : String(why).slice(0, 600), ended === 'lacked' ? reach : null, id).changes === 1,
    // One refusal of a slot (written by earlier versions): a new row, or the last time of the row moved when an hour has passed.
    refusalNote({ ticket, machine, reason, step = null }) {
      const at = now(), r = String(reason).slice(0, 300);
      return st('INSERT INTO slot_refusals (ticket,machine,reason,step,first,last) VALUES (?,?,?,?,?,?) ON CONFLICT(ticket,machine,reason) DO UPDATE SET last=excluded.last, step=excluded.step WHERE excluded.last - slot_refusals.last >= 3600000').run(ticket, machine, r, step, at, at).changes === 1;
    },
    macStart: ({ run, ticket, machine, waited }) => st('INSERT OR IGNORE INTO mac_starts (run,ticket,machine,waited,at) VALUES (?,?,?,?,?)').run(run, ticket, machine, waited ? 1 : 0, now()).changes === 1,
    routeStart: ({ run, ticket, kind, took, could, seen = '{}' }) => st('INSERT OR IGNORE INTO route_starts (run,kind,ticket,took,could,at,seen) VALUES (?,?,?,?,?,?,?)').run(run, kind, ticket, took, could, now(), seen).changes === 1,
    routeRows: hours => st('SELECT run, kind, ticket, took, could, at, seen FROM route_starts WHERE at >= ? ORDER BY at, rowid').all(now() - hours * 3_600_000),
    fallNote: ({ run, ticket, step, why, must }) => st('INSERT OR IGNORE INTO here_falls (run,ticket,step,why,must,at) VALUES (?,?,?,?,?,?)').run(run, ticket, step, String(why).slice(0, 300), must ? 1 : 0, now()).changes === 1,
    fallRows: hours => st('SELECT run, ticket, step, why, must, at FROM here_falls WHERE at >= ? ORDER BY at, rowid').all(now() - hours * 3_600_000),
    macStartRows: () => st('SELECT run, ticket, machine, waited, at FROM mac_starts ORDER BY at, rowid').all(),
    refusalRows: () => st('SELECT ticket, machine, reason, step, first, last FROM slot_refusals ORDER BY first, ticket').all(),
    // An engine start: every open try ends `restart`.
    triesRestart: () => st(`UPDATE tries SET "end"=?, ended='restart', why='the engine restarted' WHERE ended IS NULL`).run(now()).changes,
    triesOf: run => st('SELECT id, run, step, n, ticket, machine, sheet, needs, inputs, start, "end", ended, why, reach FROM tries WHERE run=? ORDER BY id').all(run).map(t => ({ ...t, needs: t.needs == null ? null : JSON.parse(t.needs) })),
    // The tries of a ticket and step that ended `lacked` (history of earlier versions: nothing places a run by them).
    lackedTries: (ticket, step) => (step == null ? st("SELECT id, run, step, ticket, machine, sheet, inputs, why, reach FROM tries WHERE ticket=? AND ended='lacked'").all(ticket) : st("SELECT id, run, step, ticket, machine, sheet, inputs, why, reach FROM tries WHERE ticket=? AND step=? AND ended='lacked'").all(ticket, step)),
    // Every lacked try, and the end of one's lack (src/old-marks.mjs): it stays in the table as a failed try and bars no place.
    lackedAll: () => st("SELECT id, why FROM tries WHERE ended='lacked'").all(),
    tryLackOver: id => st("UPDATE tries SET ended='failed', reach=NULL WHERE id=? AND ended='lacked'").run(id).changes === 1,
    // The rows `slots check --unnamed` counts (src/tries.mjs).
    firstTry: () => st('SELECT min(start) AS at FROM tries').get().at ?? null,
    triesSince: since => st('SELECT t.id, t.run, t.step, t.machine, t.sheet, t.ended, t.start, r.state AS runState FROM tries t LEFT JOIN runs r ON r.id=t.run WHERE t.start>=? OR t.ended IS NULL').all(since),
    // The tries since `since` with their needs, for `slots check --old-marks` (src/old-marks.mjs).
    triesFrom: since => st('SELECT id, run, step, ticket, machine, sheet, needs, start FROM tries WHERE start>=? ORDER BY id').all(since).map(t => ({ ...t, needs: t.needs == null ? null : JSON.parse(t.needs) })),
    sentSteps: since => st(`SELECT DISTINCT run, step FROM run_inputs WHERE role='prompt' AND at>=?`).all(since),
    slotRowsLeft: () => st("SELECT count(*) AS n FROM intake WHERE substr(name,1,6)='place:' OR substr(name,1,10)='cell:goes:'").get().n,
    slotRuns: () => st('SELECT id, state, slot FROM runs WHERE slot IS NOT NULL').all(),
    // The agent steps with an index file of the runs started since `since` (they recorded their rules), each with the hash of the last
    // record of what their instruction text held (role 'instructions'), or null (src/instructions.mjs, `instructions check`).
    instructionSteps: since => st(`SELECT i."run", i.step, (SELECT hash FROM run_inputs x WHERE x."run"=i."run" AND x.step=i.step AND x.role='instructions' ORDER BY rowid DESC LIMIT 1) AS record
      FROM run_inputs i JOIN runs ON runs."id"=i."run" WHERE i.role='rules' AND runs.started>=? GROUP BY i."run", i.step`).all(since),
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
    // An event the engine only keeps (handled: true, such as proof met or report landed) is stored as handled: no handler reads it,
    // nothing wakes for it, and only the proof scheduler reads it back (eventsOf).
    addEvent(ev, { handled = false } = {}) {
      assertValid('event', ev);
      const need = SCHEMAS.event.$defs.payloads.properties[ev.type];
      const wrong = need ? validate(need, ev.payload ?? {}) : [];
      if (wrong.length) throw new Error(`invalid ${ev.type} event payload: ${wrong.map(x => `${x.path}: ${x.message}`).join('; ')}`);
      const r = st('INSERT OR IGNORE INTO events (key,source,type,ticket,payload,at,handled) VALUES (?,?,?,?,?,?,?)')
        .run(ev.key, ev.source, ev.type, ev.ticket ?? null, JSON.stringify(ev.payload ?? {}), now(), handled ? 1 : 0);
      if (r.changes === 1 && !handled) { bus.emit('event', ev); touch('event'); }
      return r.changes === 1;
    },
    event: key => { const r = st('SELECT * FROM events WHERE key=?').get(key); return r && { ...r, payload: JSON.parse(r.payload) }; },
    // The number of the newest event: events are only added, so it moves with each one.
    newestEvent: () => newestEvent.get().id ?? 0,
    // The tickets of the events after that number that eventsOf reads: every other event (a run's, a ticket's own copy) moves no proof.
    proofEventsAfter: id => new Set(st(`SELECT DISTINCT ticket FROM events WHERE rowid > ? AND ((type IN (${PROOF_TYPES}) AND NOT (type='pr.merged' AND source='engine'))
      OR (type='ticket.upsert' AND json_extract(payload,'$.intent')='closed'))`).all(id).map(r => r.ticket)),
    // The stored events a proof can wait for, of these tickets (null: of every ticket), that arrived after `since`, oldest first (src/proof-schedule.mjs).
    eventsOf(tickets, since = -Infinity) {
      const want = tickets && new Set(tickets);
      if (want && !proofEvents.to) return eventsNear.all(JSON.stringify([...want]), since === -Infinity ? Number.MIN_SAFE_INTEGER : since).map(r => ({ ...r, payload: JSON.parse(r.payload) }));
      return eventsIn(proofEventList(), tickets, since);
    },
    // The times the ticket's pull requests merged, as eventsOf([ticket]) gives them, and none of its other events: each ticket.upsert event holds
    // a whole copy of the ticket (388 MB of the 400 MB of events on a live board), and the restart rule read them all for these few times.
    mergesOf: ticket => (proofEvents.to ? eventsIn(proofEventList(), [ticket], -Infinity).filter(e => e.type === 'pr.merged').map(e => e.at)
      : st(`SELECT at FROM events WHERE ticket=? AND type='pr.merged' AND source<>'engine' ORDER BY at, rowid`).all(ticket).map(e => e.at)),
    // The stored events of a type whose payload text holds `needle` (a SQL LIKE pattern), handled or not, oldest first.
    eventsOfType: (type, needle) => st('SELECT * FROM events WHERE type=? AND payload LIKE ? ORDER BY at, rowid').all(type, needle).map(r => ({ ...r, payload: JSON.parse(r.payload) })),
    eventSeen: (ticket, since, types) => !!st(`SELECT 1 FROM events WHERE ticket=? AND at>=? AND type IN (SELECT value FROM json_each(?))`).get(ticket, since, JSON.stringify(types)),
    pendingEvents: (at = now()) => st('SELECT * FROM events WHERE handled=0 AND (retry_at IS NULL OR retry_at<=?) ORDER BY at, rowid').all(at)
      .map(r => ({ ...r, payload: JSON.parse(r.payload) })),
    // after: the time the last read of the pending events used; a retry at or before it was read then, or skipped.
    nextEventRetry: (after = -Infinity) => st('SELECT MIN(retry_at) AS at FROM events WHERE handled=0 AND retry_at IS NOT NULL AND retry_at > ?').get(after).at ?? null,
    // The next try is due by the ladder (its last step repeats). After `max` tries the event is dead: marked handled, and this
    // returns true so the caller records it once.
    failEvent(key, max = DEFAULT_POLICY.eventTries, ladder = DEFAULT_POLICY.eventRetry) {
      const n = (st('SELECT attempts FROM events WHERE key=?').get(key)?.attempts ?? 0) + 1;
      if (n >= max) { st('UPDATE events SET attempts=?, retry_at=NULL, handled=1 WHERE key=?').run(n, key); return true; }
      st('UPDATE events SET attempts=?, retry_at=? WHERE key=?').run(n, now() + ladder[Math.min(n, ladder.length) - 1], key);
      return false;
    },
    // A passing fault (a stalled network): the event waits the last step of the ladder and is tried again; it never counts toward its drop.
    holdEvent(key, ladder = DEFAULT_POLICY.eventRetry, until = 0) { st('UPDATE events SET retry_at=? WHERE key=?').run(Math.max(now() + ladder[ladder.length - 1], until || 0), key); },
    markHandled: key => st('UPDATE events SET handled=1 WHERE key=?').run(key),
    // `allowed`: the rule that lets this start (src/restart-gate.mjs), written in the same statement as the run.
    startRun({ id, ticket, job, lane, ttl = DEFAULT_POLICY.claimTtl, owner, runbook, allowed }) {
      if (runbook) files.stage(JSON.stringify(runbook), 'application/json');
      return api.tx(() => {
        // The ticket must exist and be open: every caller used to check this its own way.
        const t = st('SELECT intent FROM tickets WHERE id=?').get(ticket);
        // Reports, proofs and filings work on outcomes that are already closed; every other job needs an open ticket.
        if (!t || (!ON_CLOSED.has(job) && (t.intent === 'closed' || t.intent === 'cancelled'))) return false;
        const rbHash = runbook ? api.putBlob(JSON.stringify(runbook), 'application/json') : null;
        const r = st(`INSERT OR IGNORE INTO runs (id,ticket,job,lane,state,claim_until,started,owner,runbook_hash,allowed) VALUES (?,?,?,?,'running',?,?,?,?,?)`)
          .run(id, ticket, job, lane ?? null, now() + ttl, now(), owner ?? null, rbHash, allowed ?? null);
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
    // With its pid, a job of this release says that it reads stored files (src/blobs.mjs drop).
    setJob: (id, pid, started) => api.tx(() => {
      api.meta(`files_job:${id}`, pid);
      return st('UPDATE runs SET job_pid=?, job_started=? WHERE id=?').run(pid, started ?? null, id).changes === 1;
    }),
    run: id => st(RUN_SQL).get(id),
    // The text of a runbook is kept by its hash, which names its content: a few dozen serve every run, and each read opened the stored
    // file again and checked its hash. The caller gets its own object each time.
    runbookOf(id) {
      const h = st(RUNBOOK_HASH_SQL).get(id)?.h;
      if (h && !bookText.has(h)) {
        let b = null;
        try { b = api.blob(h); } catch { /* a lost file has raised its alarm; the run is read as one that kept no runbook */ }
        if (!b) return null;
        if (bookText.size >= 200) bookText.clear();
        bookText.set(h, Buffer.from(b.data).toString('utf8'));
      }
      return h ? JSON.parse(bookText.get(h)) : null;
    },
    runs: () => st('SELECT * FROM runs').all(),
    // The tickets that have a run; with `ended`, those that have a run that ended. One row a ticket, never every run.
    runTickets: ({ ended = false } = {}) => (ended ? st(`SELECT DISTINCT ticket FROM runs WHERE state NOT IN (${marks(OPEN_RUN)})`).all(...OPEN_RUN) : st('SELECT DISTINCT ticket FROM runs').all()).map(r => r.ticket),
    // The record of what a run was started on, taken as its ticket stands when the run ends (src/inputs.mjs). A hash that cannot be
    // computed leaves the run with no record, so nothing holds the ticket, and raises one alarm.
    noteEnd(id) {
      const r = api.run(id);
      if (!r) return;
      const until = st('SELECT max(at) m FROM steps WHERE run=?').get(id)?.m ?? r.started;
      try { st('UPDATE runs SET inputs=?, inputs_until=? WHERE id=?').run(inputsOf(api, r.ticket, { runbook: r.runbook_hash, until }), until, id); }
      catch (e) { api.alarm({ key: `inputs:${r.ticket}`, ticket: r.ticket, text: `the inputs of the run ${id} could not be hashed, so no start of ${r.ticket} is held for them: ${e.message}` }); }
    },
    // The tickets whose last runs the restart rule can judge, in one query: with a record, or with a record of a withdrawn run.
    recordedTickets: withdrawn => new Set(st(`SELECT DISTINCT ticket FROM runs WHERE inputs IS NOT NULL AND state IN (${ENDED_RUN.map(() => '?').join(',')}) ${withdrawn ? "AND end_reason='withdrawn'" : ''}`).all(...ENDED_RUN).map(r => r.ticket)),
    // The newest ended run of a ticket that has a record (optionally of one job).
    recordOf: (ticket, job) => st(`SELECT * FROM runs WHERE ticket=? AND state IN (${ENDED_RUN.map(() => '?').join(',')}) AND inputs IS NOT NULL ${job ? 'AND job=?' : ''} ORDER BY ended DESC, rowid DESC LIMIT 1`).get(ticket, ...ENDED_RUN, ...(job ? [job] : [])),
    // The inputs of a ticket now, counted as a record is: with the run's runbook and the cut of a person's words.
    inputsNow: (ticket, rec) => inputsOf(api, ticket, { runbook: rec.runbook_hash, until: rec.inputs_until ?? Infinity }),
    // The engine wrote to a ticket (a label, a blocker, a filed child): the record of its newest run moves with the write when it matched
    // the ticket before it, so the engine's own write is never a change a person made. `before` is what rebasing(id) returned.
    rebasing(id) {
      const rec = id ? api.recordOf(id) : null;
      let same = false;
      try { same = !!rec && api.inputsNow(id, rec) === rec.inputs; } catch { same = false; }
      return () => { if (same) try { st('UPDATE runs SET inputs=? WHERE id=?').run(api.inputsNow(id, rec), rec.id); } catch { /* the next start reads the ticket as it is */ } };
    },
    activeSteps: () => st("SELECT r.ticket, r.id run, r.job, r.agent, r.act, r.act_at, r.pool, s.id step, s.state, s.at FROM runs r JOIN steps s ON s.run=r.id WHERE r.state IN ('running','waiting') AND s.state IN ('running','waiting') ORDER BY s.at, s.rowid").all(),
    // The waiting runs that joined another ticket's question: by = the run's ticket. The list of questions asks this for each question,
    // so it is one kept query for the few steps that join: 100 questions that each read 290 waiting runs took 230 ms (2026-12-25).
    joins: () => st(`SELECT r.ticket AS by, json_extract(s.output,'$.joins.ticket') AS ticket, json_extract(s.output,'$.joins.round') AS round
      FROM runs r JOIN steps s ON s.run=r.id WHERE r.state='waiting' AND s.state='waiting' AND json_type(s.output,'$.joins')='object' ORDER BY r.rowid`).all(),
    runsIn: (...states) => st(runsInSql(states)).all(...states),
    runsOf: ticket => st(RUNS_OF_SQL).all(ticket),
    // The runs of tickets on the board that completed one of `steps` at or after `since`: { run, ticket, step, at }. Read by the index steps_id, so its
    // cost follows the steps completed since then, not the size of the board.
    donePasses: (steps, since) => (steps.length ? st(`SELECT s.run, r.ticket, s.id AS step, s.at FROM steps s JOIN runs r ON r.id = s.run JOIN tickets t ON t.id = r.ticket
      WHERE s.id IN (${steps.map(() => '?').join()}) AND s.state = 'done' AND s.at >= ? AND (r.ended IS NULL OR r.ended >= ?)`).all(...steps, since, since) : []),
    runsEndedSince: since => st(`SELECT * FROM runs WHERE state IN (${sqlList(ENDED_RUN)}) AND ended >= ?`).all(since),
    // What a proof reads of each ended run, past the view: a whole list reads thousands of them and changes none.
    endedRunMarks: since => endedMarks.all(since),
    // When each of these tickets was first done: Map id -> ms, in one read. A ticket with no such record is left out. The first time never
    // moves once it is written, so it is kept: only a ticket with none is read again. A time read in an open write may still be undone.
    firstDone(ids) {
      const out = new Map(), ask = [];
      for (const id of ids) if (firsts.has(id)) out.set(id, firsts.get(id)); else ask.push(id);
      if (ask.length) for (const r of firstsSt.all(JSON.stringify(ask))) { out.set(r.ticket, r.at); if (!depth) firsts.set(r.ticket, r.at); }
      return out;
    },
    // When the last run of each ticket ended, a proof check's own run left out (it wakes no proof): Map ticket -> ms, one read for each
    // change of the runs (src/proof-schedule.mjs heard). Shared: a reader does not change it.
    lastEnds: () => memo('lastEnds', ['runs'], () => new Map(st(`SELECT ticket, max(coalesce(ended,0)) at FROM runs WHERE state IN (${marks(ENDED_RUN)}) AND job NOT IN ('proof-check','waiting') GROUP BY ticket`)
      .all(...ENDED_RUN).map(r => [r.ticket, r.at]))),
    doneRuns: limit => st(`SELECT * FROM runs WHERE state='done' AND ended IS NOT NULL ORDER BY ended DESC, rowid DESC LIMIT ?`).all(limit),
    runsEndedAfter: (since, seen, max) => st(`SELECT r.id, r.rowid rid, r.job, r.state, r.ended, t.id ticket, t.title FROM runs r LEFT JOIN tickets t ON t.id=r.ticket
      WHERE (r.ended > ? OR (r.ended = ? AND r.rowid > ?)) AND r.state IN (${sqlList(FINISHED_RUN)}) ORDER BY r.ended, r.rowid LIMIT ?`).all(since, since, seen, max),
    openRuns: () => st(runsInSql(OPEN_RUN)).all(...OPEN_RUN),
    checkingRuns: () => new Set(st(`SELECT DISTINCT run FROM steps WHERE state='waiting'`).all().map(x => x.run)),
    interruptSteps(run) {
      if (st(`UPDATE steps SET state='interrupted' WHERE run=? AND state='running'`).run(run).changes) { changed('step'); api.cutRun(run, 'interrupted'); }
    },
    // One `stopped` entry for each cut of a run (the only kind: the save writes none): key stopped:<run>, then stopped:<run>:<n>. A cut that
    // a place already wrote is not written again: an entry at or after the run's latest step write (or its start) is that cut.
    cutRun(run, reason, { on = [], outcome, ...extra } = {}) {
      const r = api.run(run);
      if (!r) return false;
      const since = st('SELECT max(at) a FROM steps WHERE run=?').get(run).a ?? r.started ?? 0;
      const mine = st(`SELECT at FROM entries WHERE ticket=? AND kind='stopped' AND json_extract(body,'$.run')=?`).all(r.ticket, run);
      if (mine.some(e => e.at >= since)) return false;
      const n = mine.length + 1;
      return api.addEntry({ ticket: r.ticket, kind: 'stopped', key: n === 1 ? `stopped:${run}` : `stopped:${run}:${n}`, body: { run, reason, on, ...(outcome && { outcome }), ...extra } });
    },
    // Every run transition goes through here: compare-and-set on the state, true when this call moved it. The ticket's stage is written in
    // the same transaction, so no reader sees a run moved and its stage not yet (keepStage leaves it for a wait check).
    // A job passes the epoch it holds: the move then applies only while the run is still at that epoch.
    // A withdrawal names its cause in `by` (the withdrawn_by column); a cleared reason clears it too.
    moveRun(id, from, to, { claimUntil, owner, keepStage = false, reason, by, epoch, stop } = {}) {
      return api.tx(() => {
      const was = to === 'cancelling' || to === 'cancelled' ? api.run(id)?.state : null; // a move out of cancelling only settles a cut already written
      const take = to === 'running' && !from.every(f => f === 'running');
      const set = to === 'running' ? ['claim_until=?', 'owner=COALESCE(?,owner)', ...(take ? ['epoch=epoch+1'] : [])] : to === 'cancelling' ? [] : to === 'interrupted' ? ['claim_until=NULL']
        : [to === 'waiting' ? 'left_slot=?' : 'ended=?', 'claim_until=NULL']; // a wait leaves the slot and ends nothing
      const args = to === 'running' ? [claimUntil ?? null, owner ?? null] : set.some(x => x.endsWith('=?') && /^(ended|left_slot)/.test(x)) ? [now()] : [];
      if (by != null && !CAUSES.includes(by)) throw new Error(`a run is cancelled for a cause on the list, not "${by}"`);
      if (reason) { set.push('end_reason=?'); args.push(reason); } else if (reason === null) set.push('end_reason=NULL');
      // The cause is stored on every cancel, with or without an end reason; the move from cancelling to cancelled, with none given, keeps it.
      if (by != null && (to === 'cancelled' || to === 'cancelling')) { set.push('withdrawn_by=?'); args.push(by); }
      const moved = st(`UPDATE runs SET state=?${set.map(x => ', ' + x).join('')} WHERE id=? AND state IN (${from.map(() => '?').join(',')})${epoch === undefined ? '' : ' AND epoch=?'}`)
        .run(to, ...args, id, ...from, ...(epoch === undefined ? [] : [epoch])).changes === 1;
      if (moved && !['running', 'interrupted', 'cancelling'].includes(to)) api.clearAlarm(`start:${id}`);
      if (moved && FINISHED_RUN.includes(to)) release(api, 'github', id); // a run that ended gives its unused turn back
      // Every cut is written, with its cause.
      if (moved && was && was !== 'cancelling') { const { reason: why, ...more } = stop ?? {}; api.cutRun(id, why ?? (reason === 'withdrawn' ? by ?? 'withdrawn' : 'cancel'), more); }
      // What was kept for the run's later agent starts and its merge check goes with it (src/runner.mjs mergesOnce, src/landing.mjs).
      if (moved && ENDED_RUN.includes(to)) st('DELETE FROM meta WHERE key IN (?,?)').run(`merges:${id}`, `seenmerged:${id}`);
      if (moved && ENDED_RUN.includes(to)) api.noteEnd(id);
      if (moved) { changed('run'); if (to !== 'running' || !keepStage && !from.every(f => f === 'running')) api.refreshStage(api.run(id).ticket); }
      return moved;
      });
    },
    noteRun(id, { model, account, cost, tokens, commit, ciMinutes, ciCost, agent } = {}) {
      if (agent) st('UPDATE runs SET agent=? WHERE id=?').run(String(agent), id);
      st(`UPDATE runs SET model=coalesce(?,model), account=coalesce(?,account), cost=coalesce(cost,0)+?, tokens=coalesce(tokens,0)+?,
        repo_commit=coalesce(repo_commit,?), ci_minutes=CASE WHEN ? IS NULL THEN ci_minutes ELSE coalesce(ci_minutes,0)+? END,
        ci_cost=CASE WHEN ? IS NULL THEN ci_cost ELSE coalesce(ci_cost,0)+? END WHERE id=?`)
        .run(model ?? null, account ?? null, cost ?? 0, tokens ?? 0, commit ?? null, ciMinutes ?? null, ciMinutes ?? null, ciCost ?? null, ciCost ?? null, id);
    },
    // What the agent is doing now: a short phrase, kept on the run. Throttled by the caller; a run that ended keeps none.
    noteAct(id, text) {
      if (isResult(text)) return; // a RESULT record ends a step: it is no activity
      if (st(`UPDATE runs SET act=?, act_at=? WHERE id=? AND state IN ('running','waiting')`).run(tidyAct(text).slice(0, 80), now(), id).changes) changed('act');
    },
    // Pool Shark is picking a login for the run's step (on) or the agent's session began or the step ended (off). A stream change like an act.
    notePool(id, on) {
      if (st(`UPDATE runs SET pool=? WHERE id=? AND state IN ('running','waiting') AND pool IS NOT ?`).run(on ? 1 : null, id, on ? 1 : null).changes) changed('act');
    },
    step: (run, id) => {
      const r = st('SELECT * FROM steps WHERE run=? AND id=?').get(run, id);
      return r && { ...r, output: r.output ? JSON.parse(r.output) : null };
    },
    runSteps: run => st('SELECT * FROM steps WHERE run=? ORDER BY at, rowid').all(run).map(r => ({ ...r, output: r.output ? JSON.parse(r.output) : null })),
    // The handle a job writes through: each run-scoped or ticket-scoped write first checks, inside its own transaction, that the run is
    // still at the job's epoch, and throws (lost) when it is not. The rule lives in the kernel, so no writer reaches around it.
    forRun(run, epoch) {
      const lost = () => Object.assign(new Error(`run ${run} was taken over`), { kind: 'fatal', lost: true });
      const held = () => { if (st('SELECT epoch FROM runs WHERE id=?').get(run)?.epoch !== epoch) throw lost(); };
      // Closed by default: every function is fenced except the ones named here (reads, listeners, pure helpers, the claim
      // calls that carry their own epoch), so a writer added later is fenced without anyone remembering to list it.
      const free = new Set(['on', 'off', 'wake', 'now', 'ticket', 'board', 'outcome', 'outcomes', 'tickets', 'lines', 'checkIns', 'watched', 'proofLines', 'removedLines', 'findings', 'alarms', 'alarmRows', 'alarmed', 'keyed', 'entries', 'questionView', 'allLines', 'capacityUntil', 'guardReason', 'heat', 'pr', 'openQuestion', 'openQuestionIds', 'workQuestionIds',
        'blob', 'runInputs', 'runRecord', 'runTickets', 'lastEnds', 'firstDone', 'inTx', 'writes', 'pendingEvents', 'nextEventRetry', 'run', 'runbookOf', 'runs', 'activeSteps', 'openRuns', 'checkingRuns', 'step', 'runSteps', 'forRun', 'lessonId', 'lessonRefusal',
        'lessons', 'lessonsFor', 'slotCount', 'slotRows', 'sheetRows', 'outboundLogs', 'outboundLast', 'kvKeys', 'kvPrefixed', 'triesOf', 'refusalNote', 'refusalRows', 'lackedTries', 'lackedAll', 'firstTry', 'triesSince', 'triesFrom', 'sentSteps', 'slotRuns', 'slotRowsLeft', 'allCheckIns', 'children', 'parentIds', 'page', 'changesAfter', 'topChange', 'countAfter', 'stageCounts', 'stoppedIds', 'runsIn', 'runsOf', 'runsEndedSince', 'endedRunMarks', 'doneRuns', 'runsEndedAfter',
        'entrySeq', 'failCount', 'tracker', 'offTracker', 'openRepos', 'stopCause', 'macStartRows', 'instructionSteps', 'joins', 'report', 'reports', 'layout', 'limitAsks', 'limitFaults', 'limitLogs', 'prOpened', 'eventsKeyed', 'entriesAfter', 'filedOutcomes', 'stops', 'recordOf', 'recordedTickets', 'inputsNow', 'event', 'eventSeen', 'eventsOf', 'newestEvent', 'eventsOfType', 'waitingStep', 'commitFiles', 'accountUsage', 'accountUntil', 'renewClaim', 'setLessonRules', 'close', 'viewMemo']);
      const h = { ...api };
      // These read or write by their arguments. A read takes no transaction: every one of them took the database's one write lock.
      const reads = { kv: a => a[1] === undefined, meta: a => a[1] === undefined, kvJson: a => a.length < 2 };
      for (const m of Object.keys(api))
        if (typeof api[m] === 'function' && !free.has(m)) h[m] = (...a) => reads[m]?.(a) ? api[m](...a) : api.tx(() => {
          held();
          return api[m](...a);
        });
      // Their files are written before the fence opens its transaction.
      const { putBlob, recordInputs } = h;
      h.putBlob = (data, type = 'application/octet-stream') => { files.stage(data, type); return putBlob(data, type); };
      h.recordInputs = (r, step, inputs) => { for (const text of Object.values(inputs)) if (text != null) files.stage(String(text), 'text/plain'); return recordInputs(r, step, inputs); };
      // The raw database is the engine's and the command line's, never a job's: a job that reaches for it gets a named fault, not "undefined".
      Object.defineProperty(h, 'raw', { get() { throw Object.assign(new Error('a job holds no raw database: it reads and writes through the methods of its own handle'), { faultCause: 'job-raw-database' }); } });
      for (const m of ['tidyFiles', 'emptyRows', 'keepRows', 'filesStatus', 'shrink', 'shrinkQuiet']) delete h[m]; // the engine's and the command line's, never a job's
      h.setStep = (r, id, state, output) => api.setStep(r, id, state, output, epoch);
      h.moveRun = (id, from, to, o = {}) => api.moveRun(id, from, to, { ...o, epoch });
      return h;
    },
    // A waiting step names what ends it (src/until.mjs): one stored with nothing to end it was started at every recheck and waited again.
    setStep(run, id, state, output, epoch) {
      const no = state === 'waiting' ? untilFault(output?.until) : null;
      if (no) throw Object.assign(new Error(`step ${id} of run ${run} is not written as waiting: ${no}`), { kind: 'fatal' });
      // Each wait also names its thing, typed (src/thing.mjs): the one the writer gave, else the one its `until` names.
      if (state === 'waiting') {
        const ticket = st('SELECT ticket FROM runs WHERE id=?').get(run)?.ticket ?? null;
        const { thing: _was, ...rest } = output ?? {}, thing = thingOf(output, { ticket }, { repoOf: t => api.ticket(t)?.repo ?? '', pr: api.pr(run) });
        output = thing ? { ...rest, thing } : rest;
      }
      // A step that goes from running to failed adds one handled event in the same write (the second source of src/fault-record.mjs).
      const failing = state === 'failed' && st('SELECT state FROM steps WHERE run=? AND id=?').get(run, id)?.state === 'running';
      const write = () => {
      const r = st(`INSERT INTO steps (run,id,state,attempts,output,at) SELECT ?,?,?,?,?,? WHERE ?7 IS NULL OR (SELECT epoch FROM runs WHERE id=?1)=?7
        ON CONFLICT(run,id) DO UPDATE SET state=excluded.state, attempts=CASE WHEN steps.state='running' AND excluded.state='running' THEN steps.attempts+1 WHEN excluded.state='redo' THEN 1 ELSE steps.attempts END,
        output=excluded.output, at=excluded.at`).run(run, id, state, state === 'running' ? 1 : 0, output === undefined ? null : JSON.stringify(output), now(), epoch ?? null);
      if (!r.changes) throw Object.assign(new Error(`run ${run} was taken over: step ${id} not written`), { kind: 'fatal', lost: true });
      changed('step');
      if (failing) api.addEvent({ key: `engine:step.failed:${run}:${id}:${api.failCount(run, id) + 1}`, source: 'engine', type: 'step.failed', ticket: st('SELECT ticket FROM runs WHERE id=?').get(run)?.ticket ?? null, payload: { run, step: id } }, { handled: true });
      };
      return failing ? api.tx(write) : write();
    },
    // How many times a step went from running to failed (the engine:step.failed events of the step).
    failCount: (run, id) => { const p = `engine:step.failed:${run}:${id}:`; return st('SELECT COUNT(*) n FROM events WHERE key >= ? AND key < ?').get(p, `${p}\uffff`).n; },
    // The reason of a start just written by setStep(.., 'running'): only an agent started anew (a send-back, a retry, a redo) counts toward
    // a loop; a start after an engine restart or a resume is no new start, and a first start or an answer is progress and clears the count.
    startedStep(run, id, why) {
      if (START_WHY.includes(why)) st(`UPDATE steps SET why=?, fresh=CASE WHEN ? IN ('first','answer') THEN 0 WHEN ? IN ('send-back','retry','redo') THEN fresh+1 ELSE fresh END WHERE run=? AND id=? AND state='running'`).run(why, why, why, run, id);
    },
    // The one rule for a lesson text, kept in the kernel for every writer. privateWords is a list (strings are whole words, regexes as
    // given) or a function read at each check; lessonId(text) is the one definition of "same lesson".
    setLessonRules(r = {}) { lessonRules = { privateWords: [], min: 12, max: 300, ...r }; },
    lessonId: text => createHash('sha256').update(String(text).trim().toLowerCase().replace(/\s+/g, ' ')).digest('hex').slice(0, 12),
    lessonRefusal(text) {
      const t = String(text ?? '').trim(), { privateWords, min, max } = lessonRules;
      if (t.length < min) return 'too short';
      if (t.length > max) return 'too long';
      let words;
      try { words = typeof privateWords === 'function' ? privateWords() : privateWords; } catch { return 'private word list unreadable'; }
      if ((words ?? []).some(w => w instanceof RegExp ? w.test(t) : new RegExp(`\\b${reEscape(w)}\\b`, 'i').test(t))) return 'private word';
      return null;
    },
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
    lessons: ({ scope, status } = {}) => st(`SELECT id, text, scope, status, runs, at, (SELECT json_group_array(json_object('at', at, 'status', status)) FROM
        (SELECT at, status FROM lesson_status WHERE lesson=lessons.id ORDER BY rowid)) history
      FROM lessons WHERE (?1 IS NULL OR scope=?1) AND (?2 IS NULL OR status=?2) ORDER BY at DESC, id`)
      .all(scope ?? null, status ?? null).map(l => ({ ...l, runs: JSON.parse(l.runs), history: JSON.parse(l.history) })),
    // A new text goes through the one rule and may not equal another lesson (a refusal throws with .refusal set); the row is re-keyed to
    // lessonId(text), so the id always matches the text.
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
    lessonsFor: t => st(`SELECT * FROM lessons WHERE status='kept' AND scope IN ('all', ?, ?) ORDER BY at, id`)
      .all(`repo:${t.repo ?? ''}`, `board:${t.team ?? t.source ?? ''}`).map(l => ({ ...l, runs: JSON.parse(l.runs) })),
    // A done report is checked against schemas/report.json before it is saved; one that does not fit throws with each reason
    // (e.errors) and nothing is written. It is read back exactly as it was given.
    saveReport(r) {
      if (reportTitle(r?.title) !== r?.title) r = { ...r, title: reportTitle(r.title) };
      assertValid('report', r);
      st('INSERT INTO reports (outcome,kind,at,body) VALUES (?,?,?,?) ON CONFLICT(outcome) DO UPDATE SET kind=excluded.kind, at=excluded.at, body=excluded.body')
        .run(r.outcome, r.kind, r.at, JSON.stringify(r));
      changed('report');
      // A named report landed: a proof whose trigger is report-landed wakes (src/proof-schedule.mjs).
      api.addEvent({ key: `engine:report.landed:${r.outcome}:${r.at}`, source: 'engine', type: 'report.landed', ticket: r.outcome, payload: { kind: r.kind } }, { handled: true });
      return api.report(r.outcome);
    },
    report: outcome => { const r = st('SELECT body FROM reports WHERE outcome=?').get(outcome); return r ? JSON.parse(r.body) : null; },
    reports: () => st('SELECT body FROM reports ORDER BY at DESC, outcome').all().map(r => JSON.parse(r.body)),
    // A work stream graph's layout, each item as it was written; only src/layout.mjs writes it, after its rules pass.
    layout(stream) {
      const out = { cards: {}, frames: {}, notes: {} };
      for (const r of st('SELECT kind, id, body FROM layout WHERE stream=? ORDER BY kind, id').all(stream)) out[r.kind][r.id] = JSON.parse(r.body);
      return out;
    },
    setLayoutItem(stream, kind, id, body) {
      if (body === null) st('DELETE FROM layout WHERE stream=? AND kind=? AND id=?').run(stream, kind, id);
      else st('INSERT INTO layout (stream,kind,id,body,at) VALUES (?,?,?,?,?) ON CONFLICT(stream,kind,id) DO UPDATE SET body=excluded.body, at=excluded.at')
        .run(stream, kind, id, JSON.stringify(body), now());
    },
    outboundLog: ({ call, target, signIn = 'login', event, answer = null, why = null }) => { st('INSERT INTO outbound_log (call,target,signIn,event,answer,why,at) VALUES (?,?,?,?,?,?,?)').run(String(call), String(target), String(signIn), event, answer == null ? null : String(answer), why, now()); },
    // The record, oldest first: { id, call, target, signIn, event, answer, why, at }; from a time on, optionally of one call.
    outboundLogs: ({ since = 0, call } = {}) => st(`SELECT id, call, target, signIn, event, answer, why, at FROM outbound_log WHERE at>=? ${call ? 'AND call=?' : ''} ORDER BY id`).all(...(call ? [since, call] : [since])),
    // The last refused or good row of one call and target: one indexed row, not the whole log of the call.
    outboundLast: (call, target) => st("SELECT event FROM outbound_log WHERE call=? AND target=? AND event IN ('refused','good') ORDER BY id DESC LIMIT 1").get(call, String(target))?.event ?? null,
    // Rows older than the keep time go, except the last refusal of a call that no good answer or allowed retry has followed.
    outboundPrune: before => st(`DELETE FROM outbound_log WHERE at<? AND NOT (event='refused' AND id=(SELECT max(r.id) FROM outbound_log r WHERE r.call=outbound_log.call AND r.target=outbound_log.target AND r.event='refused')
      AND NOT EXISTS (SELECT 1 FROM outbound_log g WHERE g.call=outbound_log.call AND g.target=outbound_log.target AND g.event IN ('good','allowed') AND g.id>outbound_log.id))`).run(before).changes,
    limitLog: (service, kind, event) => { st('INSERT INTO limiter_log (service,kind,event,at) VALUES (?,?,?,?)').run(service, kind, event, now()); },
    // A run's ask keeps its first time across refusals; an opened one is kept. limitAsks: { run, kind, asked, opened }, oldest ask first.
    limitAsk: (service, kind, run, at) => { st('INSERT INTO limiter_asks (service,run,kind,asked) VALUES (?,?,?,?) ON CONFLICT(service,run) DO NOTHING').run(service, run, kind, at); },
    limitOpened: (service, kind, run) => { st('UPDATE limiter_asks SET opened=? WHERE service=? AND run=? AND kind=? AND opened IS NULL').run(now(), service, run, kind); },
    limitUnask: (service, run) => { st('DELETE FROM limiter_asks WHERE service=? AND run=? AND opened IS NULL').run(service, run); },
    limitAsks: (service, kind, since = 0) => st('SELECT run, kind, asked, opened FROM limiter_asks WHERE service=? AND kind=? AND asked>=? ORDER BY asked').all(service, kind, since),
    limitFault: (service, kind, run, cause) => { st('INSERT INTO limiter_faults (service,kind,run,cause,at) VALUES (?,?,?,?,?)').run(service, kind, run, String(cause).slice(0, 300), now()); },
    // The failed writes, oldest first: { service, kind, run, cause, at }.
    limitFaults: ({ service, kind, since = 0 } = {}) => st('SELECT service, kind, run, cause, at FROM limiter_faults WHERE at>=? AND (? IS NULL OR service=?) AND (? IS NULL OR kind=?) ORDER BY id')
      .all(since, service || null, service || null, kind || null, kind || null),
    // The limiter's record, oldest first: { service, kind, event, at }; narrowed by service, kind, event and a time to start from.
    limitLogs: ({ service, kind, event, since = 0 } = {}) => st(`SELECT service, kind, event, at FROM limiter_log WHERE at>=? ${service ? 'AND service=?' : ''} ${kind ? 'AND kind=?' : ''} ${event ? 'AND event=?' : ''} ORDER BY id`)
      .all(since, ...[service, kind, event].filter(Boolean)),
    // Rows of the limiter's three tables older than `before` go; an ask not yet opened is kept while it is still asked.
    limitPrune: before => {
      let n = 0;
      n += st('DELETE FROM limiter_log WHERE at<?').run(before).changes;
      n += st('DELETE FROM limiter_faults WHERE at<?').run(before).changes;
      n += st('DELETE FROM limiter_asks WHERE opened<? OR (opened IS NULL AND asked<?)').run(before, before).changes;
      return n;
    },
    kv(name, value) {
      const sk = slotKey(name), row = sk && st('SELECT slot FROM runs WHERE id=?').get(sk[1]);
      if (row) {
        const cur = splitSlot(row.slot);
        if (value === undefined) return sk[0] === 'place' ? cur.place || null : cur.going ? '1' : null;
        const next = sk[0] === 'place' ? joinSlot(String(value), cur.going) : joinSlot(cur.place, true);
        st('UPDATE runs SET slot=? WHERE id=?').run(next, sk[1]);
        return value;
      }
      if (value === undefined) return st('SELECT value FROM intake WHERE name=?').one(name)?.value ?? null;
      if (families || job) {
        const fam = ownerOfKey(name), bad = fam && SHAPE_CHECKS[fam.shape]?.(String(value));
        const wrong = !fam ? `intake name ${name} is under no declared family (INTAKE_FAMILIES in src/db.mjs)` : bad ? `intake name ${name} must be shape ${fam.shape}: ${bad}` : null;
        // A wrong row of the list is a fault of the list, never of the work: a database in memory (a test) refuses the write, and a
        // file keeps the value and says so once for each family. Refusing stopped every proof check of a live board (2026-12-28).
        if (wrong && path === ':memory:') throw Object.assign(new Error(wrong), bad ? { faultCause: 'intake-shape' } : {});
        if (wrong && !toldFamilies.has(fam?.prefix ?? name.split(':')[0])) { toldFamilies.add(fam?.prefix ?? name.split(':')[0]); log(`${wrong}; kept`); }
      }
      st('INSERT INTO intake (name,value) VALUES (?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value').run(name, String(value));
      return value;
    },
    // The one reader and writer of JSON in the intake table: kvJson(name) is the parsed value, or null when nothing is stored or the
    // stored text is not JSON; kvJson(name, value) stores JSON.stringify(value).
    kvJson(name, ...value) {
      if (value.length) { api.kv(name, JSON.stringify(value[0])); return value[0]; }
      const text = api.kv(name);
      if (text == null) return null;
      try { return JSON.parse(text); } catch { return null; }
    },
    commitFiles: (repo, sha) => { const r = st('SELECT body FROM commit_files WHERE repo=? AND sha=?').get(String(repo).toLowerCase(), sha); return r ? JSON.parse(r.body) : null; },
    // Keeps one commit's { files, message }; rows older than COMMIT_DAYS go.
    keepCommitFiles(repo, sha, body) {
      const t = now();
      st('INSERT OR IGNORE INTO commit_files (repo,sha,body,at) VALUES (?,?,?,?)').run(String(repo).toLowerCase(), sha, JSON.stringify(body), t);
      st('DELETE FROM commit_files WHERE at<?').run(t - COMMIT_DAYS * DAY);
    },
    // The slot counts (src/slot-counts.mjs): the newest value of a name, all rows oldest first, and one new row.
    slotCount: name => st('SELECT new FROM slot_counts WHERE name=? ORDER BY id DESC LIMIT 1').get(name)?.new ?? null,
    slotRows: () => st('SELECT at, name, old, new, source FROM slot_counts ORDER BY id').all(),
    // The sheet rows (src/sheets.mjs). sheetPut adds a row for a new hash and moves the time of a row with the same hash; rows older than 30 days go.
    sheetRows: () => st('SELECT machine, hash, body, sent, at FROM machine_sheets ORDER BY at DESC, id DESC').all().map(r => ({ ...r, sent: !!r.sent })),
    sheetPut: ({ machine, hash, body, sent }) => {
      const t = now(), same = st('SELECT id FROM machine_sheets WHERE machine=? AND hash=? AND sent=?').get(machine, hash, sent ? 1 : 0);
      if (same) st('UPDATE machine_sheets SET at=?, body=? WHERE id=?').run(t, body, same.id);
      else st('INSERT INTO machine_sheets (machine,hash,body,sent,at) VALUES (?,?,?,?,?)').run(machine, hash, body, sent ? 1 : 0, t);
      st('DELETE FROM machine_sheets WHERE at<?').run(t - 30 * 86_400_000);
    },
    slotAdd: ({ name, old, value, source }) => { st('INSERT INTO slot_counts (at,name,old,new,source) VALUES (?,?,?,?,?)').run(now(), name, old ?? null, value, source); },
    kvDelete(name) {
      const sk = slotKey(name), row = sk && st('SELECT slot FROM runs WHERE id=?').get(sk[1]);
      if (row) {
        const cur = splitSlot(row.slot), next = sk[0] === 'place' ? joinSlot('', cur.going) : joinSlot(cur.place, false);
        if (next === (row.slot ?? null) || (sk[0] === 'place' ? !cur.place : !cur.going)) return false;
        st('UPDATE runs SET slot=? WHERE id=?').run(next, sk[1]);
        return true;
      }
      return st('DELETE FROM intake WHERE name=?').run(name).changes === 1;
    },
    kvKeys: prefix => [...api.kvPrefixed(prefix).keys()].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))),
    // The names and values under a prefix in one read: Map name -> value, in the order the names were first stored (+rowid keeps the
    // read on the names' index). The place and goes rows are read from runs.slot.
    kvPrefixed(prefix) {
      const out = new Map(under('name, value', prefix, '+rowid').map(x => [x.name, x.value]));
      if ('place:'.startsWith(prefix) || prefix.startsWith('place:') || 'cell:goes:'.startsWith(prefix) || prefix.startsWith('cell:goes:')) {
        for (const r of st('SELECT id, slot FROM runs WHERE slot IS NOT NULL').all()) {
          const cur = splitSlot(r.slot);
          if (cur.place && `place:${r.id}`.startsWith(prefix)) out.set(`place:${r.id}`, cur.place);
          if (cur.going && `cell:goes:${r.id}`.startsWith(prefix)) out.set(`cell:goes:${r.id}`, '1');
        }
      }
      return out;
    },
    meta(name, value) {
      if (value === undefined) return st('SELECT value FROM meta WHERE key=?').get(name)?.value ?? null;
      if (value === null) st('DELETE FROM meta WHERE key=?').run(name);
      else st('INSERT INTO meta (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(name, String(value));
      return value;
    },
    // The pairs below are keys two files share, each with one read verb and one write verb. A write that changes the value sends a 'gate'
    // change, which the engine turns into a config frame for the app.
    capacityUntil() { const t = Number(api.meta('capacity_until') ?? 0); return t > 0 ? t : null; },
    setCapacityUntil(t) { if ((t ?? null) !== api.capacityUntil()) { api.meta('capacity_until', t ?? null); changed('gate'); } },
    guardReason: () => api.meta('guard_reason'),
    setGuardReason(r) { if ((r ?? null) !== api.guardReason()) { api.meta('guard_reason', r ?? null); changed('gate'); } },
    // The heat cap the controller holds while Virama says hot: { total, reason: 'hot' }, or null when the Settings total applies.
    heat: () => JSON.parse(api.meta('heat') ?? 'null'),
    setHeat(h) { const v = h ? JSON.stringify(h) : null; if (v !== api.meta('heat')) { api.meta('heat', v); changed('gate'); } },
    pr: run => Number(api.meta(`pr:${run}`)) || null,
    setPr(run, n) { api.meta(`pr:${run}`, n); if (n != null && api.meta(`prat:${run}`) == null) api.meta(`prat:${run}`, now()); },
    // When the run opened its pull request (ms): the time it was stored, for a number stored before this was kept, the run's start.
    prOpened: run => (Number(api.meta(`prat:${run}`)) || api.run(run)?.started) ?? null,
    bumpChange() {
      st(`UPDATE meta SET value=value+1 WHERE key='change'`).run();
      return Number(st(`SELECT value FROM meta WHERE key='change'`).get().value);
    },
    waitingStep(run) {
      const h = st(`SELECT id, output, at FROM steps WHERE run=? AND +state='waiting' ORDER BY rowid LIMIT 1`).get(run); // + : the run's own few steps are read, not every waiting step of the board
      return h && { id: h.id, output: h.output ? JSON.parse(h.output) : null, at: h.at };
    },
    accountUsage: (account, since) => st('SELECT COALESCE(SUM(amount),0) s FROM account_usage WHERE account=? AND at>?').get(account, since).s,
    addAccountUsage: (key, account, amount, at) => st('INSERT OR IGNORE INTO account_usage (key,account,amount,at) VALUES (?,?,?,?)').run(key, account, amount, at),
    accountUntil: account => st('SELECT exhausted_until u FROM account_state WHERE account=?').get(account)?.u ?? 0,
    setAccountUntil: (account, t) => st('INSERT INTO account_state (account,exhausted_until) VALUES (?,?) ON CONFLICT(account) DO UPDATE SET exhausted_until=excluded.exhausted_until').run(account, t),
    close: () => { files.close(); watcher?.close(); cache.clear(); db.close(); },
  };
  // The handle is for tests that forge a state no verb can reach; no file in src/ reads it, and a job's fenced handle does not copy it.
  Object.defineProperty(api, 'raw', { value: db });
  // api.shared: the same database for the controller's pass. Its reads give the kept rows themselves, frozen, where api gives a copy:
  // copying them was most of the time of a pass. A list it returns is the caller's own (callers sort and push); a row or anything in
  // it is read only, and a write to one throws. Not enumerable, so a job's handle (forRun) never carries it.
  // ArrayBuffer views stay as they are: freezing one throws.
  const deep = v => {
    if (!v || typeof v !== 'object' || Object.isFrozen(v) || ArrayBuffer.isView(v)) return v;
    Object.freeze(v);
    for (const x of v instanceof Map ? v.values() : Object.values(v)) deep(x);
    return v;
  };
  // A value of one read of api, deep frozen, kept until one of its tables is written.
  const kept = (name, tables, key, build) => {
    const m = memo(`shared:${name}`, tables, () => new Map());
    if (!m.has(key)) m.set(key, deep(build()));
    return m.get(key);
  };
  // The waiting step of each run, as api.waitingStep gives it: one read of them all after a write of any step. A pass asks it for every
  // waiting run, and a read for each took a fifth of the pass on a live board. A step that did not change keeps its parsed form.
  const waitingAll = db.prepare(`SELECT run, id, output, at FROM steps WHERE state='waiting' ORDER BY rowid`);
  let waitingWas = new Map();
  const waitingSteps = () => memo('waitingSteps', ['steps'], () => {
    const now = new Map(), out = new Map();
    for (const h of waitingAll.all()) {
      if (now.has(h.run)) continue;
      const had = waitingWas.get(h.run), same = had && had.h.id === h.id && had.h.at === h.at && had.h.output === h.output;
      const e = same ? had : { h, v: deep({ id: h.id, output: h.output ? JSON.parse(h.output) : null, at: h.at }) };
      now.set(h.run, e); out.set(h.run, e.v);
    }
    waitingWas = now;
    return out;
  });
  const books = new Map(); // by runbook hash: a hash never changes what it holds
  // Every other verb is api's own, read at each call, so a verb replaced on api (a test's fault) is replaced here too.
  const shared = Object.assign(Object.create(api), {
    ticket: id => { const b = listed(); return b ? b.byId.get(id) : api.ticket(id); },
    children: id => { const b = listed(); return b ? [...(b.kids.get(id) ?? [])] : api.children(id); },
    run: id => st(RUN_SQL).one(id),
    runsOf: ticket => [...st(RUNS_OF_SQL).rows(ticket)],
    runsIn: (...states) => [...st(runsInSql(states)).rows(...states)],
    openRuns: () => [...st(runsInSql(OPEN_RUN)).rows(...OPEN_RUN)],
    alarms: (...tickets) => [...st(alarmsSql(tickets)).rows(...tickets)],
    lines: outcome => [...kept('lines', ['lines'], outcome, () => api.lines(outcome))],
    watched: () => kept('watched', ['lines'], '', () => api.watched()),
    proofLines: () => kept('proofLines', ['lines'], '', () => api.proofLines()),
    removedLines: () => kept('removedLines', ['lines'], '', () => api.removedLines()),
    checkIns: (outcome, line, opts) => (opts ? api.checkIns(outcome, line, opts) : [...kept('checkIns', ['lines', 'entries#sample'], `${outcome}\n${line}`, () => api.checkIns(outcome, line))]),
    entries: (ticket, kind) => { const e = entryRows(ticket, kind || ''); return [...(e.read ??= e.text.map(r => deep({ ...r, body: viewed(r) })))]; },
    waitingStep: run => waitingSteps().get(run),
    runSteps: run => [...kept('runSteps', ['steps'], run, () => api.runSteps(run))],
    runbookOf: id => {
      const h = st(RUNBOOK_HASH_SQL).one(id)?.h;
      if (!h || books.has(h)) return h ? books.get(h) : null;
      const b = deep(api.runbookOf(id));
      if (b) books.set(h, b);
      return b;
    },
    eventsOf: (tickets, since = -Infinity) => eventsIn(proofEventList(), tickets, since),
  });
  Object.defineProperty(api, 'shared', { value: shared });
  return api;
}
