import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { ask } from '../src/questions.mjs';

const T = (id, o = {}) => ({ id, source: 'test', job: 'build', ...o });

test('one open run per ticket: a second process cannot start a second run of the same ticket', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-kernel-'));
  try {
    const a = open(join(dir, 'w.db')), b = open(join(dir, 'w.db'));
    a.upsertTicket(T('K-1'));
    assert.equal(a.startRun({ id: 'K-1#a', ticket: 'K-1', job: 'build' }), true);
    assert.equal(b.startRun({ id: 'K-1#b', ticket: 'K-1', job: 'build' }), false, 'the database refuses the second open run');
    assert.equal(a.runsOf('K-1').length, 1);
    a.moveRun('K-1#a', ['running'], 'waiting');
    assert.equal(b.startRun({ id: 'K-1#c', ticket: 'K-1', job: 'build' }), false, 'a waiting run is still open');
    a.moveRun('K-1#a', ['waiting'], 'failed');
    assert.equal(b.startRun({ id: 'K-1#d', ticket: 'K-1', job: 'build' }), true, 'after the run ends a new one may start');
    a.close(); b.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a run ends once: an ended run never moves to another state', () => {
  const db = open(':memory:');
  db.upsertTicket(T('K-2'));
  db.startRun({ id: 'K-2#1', ticket: 'K-2', job: 'build' });
  assert.equal(db.moveRun('K-2#1', ['running'], 'done'), true);
  assert.throws(() => db.raw.prepare("UPDATE runs SET state='failed' WHERE id='K-2#1'").run(), /a run ends once/);
  assert.equal(db.run('K-2#1').state, 'done');
});

test('a stage change and its stage entry are written together or not at all', () => {
  const db = open(':memory:');
  db.upsertTicket(T('K-3'));
  db.raw.exec(`CREATE TRIGGER no_stage_entry BEFORE INSERT ON entries WHEN NEW.kind='stage' BEGIN SELECT RAISE(ABORT, 'refused'); END;`);
  const before = db.ticket('K-3').stage;
  // A run start writes its ticket's stage in the same transaction: refused together, nothing is left.
  assert.throws(() => db.startRun({ id: 'K-3#1', ticket: 'K-3', job: 'build' }), /refused/);
  assert.equal(db.ticket('K-3').stage, before, 'the stage did not change without its entry');
  assert.equal(db.run('K-3#1'), undefined, 'the run did not start without its stage');
});

test('a run move and its ticket stage are one write: no reader sees a run ended while its ticket still shows running', () => {
  const db = open(':memory:');
  db.upsertTicket(T('K-5'));
  db.startRun({ id: 'K-5#1', ticket: 'K-5', job: 'build' });
  assert.equal(db.ticket('K-5').stage, 'running');
  db.moveRun('K-5#1', ['running'], 'done');
  assert.equal(db.ticket('K-5').stage, 'done', 'the move wrote the stage itself');
  db.raw.exec(`CREATE TRIGGER no_stage_entry BEFORE INSERT ON entries WHEN NEW.kind='stage' BEGIN SELECT RAISE(ABORT, 'refused'); END;`);
  db.upsertTicket(T('K-6'));
  db.raw.exec('DROP TRIGGER no_stage_entry');
  db.startRun({ id: 'K-6#1', ticket: 'K-6', job: 'build' });
  db.raw.exec(`CREATE TRIGGER no_stage_entry BEFORE INSERT ON entries WHEN NEW.kind='stage' BEGIN SELECT RAISE(ABORT, 'refused'); END;`);
  assert.throws(() => db.moveRun('K-6#1', ['running'], 'failed'), /refused/);
  assert.equal(db.run('K-6#1').state, 'running', 'the run did not end without its stage');
});

test('a question and the stage it sets are one write', () => {
  const db = open(':memory:');
  db.upsertTicket(T('K-4'));
  // A ready ticket with no run: the question alone makes it waiting.
  db.raw.exec(`CREATE TRIGGER no_stage_entry BEFORE INSERT ON entries WHEN NEW.kind='stage' BEGIN SELECT RAISE(ABORT, 'refused'); END;`);
  assert.throws(() => ask(db, 'K-4', { suggestion: 'yes', evidence: 'a test', text: 'Which?' }), /refused/);
  assert.equal(db.entries('K-4', 'question').length, 0, 'no question without its stage');
});

test('a database with two open runs of one ticket migrates: the newer stays open, the older ends', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-kernel-'));
  try {
    const file = join(dir, 'w.db');
    const db = open(file); db.upsertTicket(T('K-5')); db.close();
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const raw = new DatabaseSync(file);
    raw.exec(`ALTER TABLE runs DROP COLUMN end_reason;DROP TRIGGER IF EXISTS runs_state_known; DROP TRIGGER IF EXISTS runs_state_known_update; DROP TRIGGER IF EXISTS steps_state_known; DROP TRIGGER IF EXISTS steps_state_known_update; DROP TRIGGER IF EXISTS tickets_intent_known; DROP TRIGGER IF EXISTS tickets_intent_known_update; DROP TRIGGER IF EXISTS entries_kind_known; DROP TRIGGER IF EXISTS entries_decision_kept; DROP TRIGGER IF EXISTS entries_decision_never_deleted; ALTER TABLE runs DROP COLUMN job_pid; ALTER TABLE runs DROP COLUMN job_started; DROP TRIGGER lessons_change_insert; DROP TRIGGER lessons_change_update; DROP INDEX lessons_change; ALTER TABLE lessons DROP COLUMN change;  DROP TRIGGER runs_end_once; DROP TRIGGER events_append_only; DROP TRIGGER events_never_deleted; DROP INDEX runs_one_open; DROP TRIGGER tickets_change_insert; DROP TRIGGER tickets_change_update; DROP TRIGGER runs_change_insert; DROP TRIGGER runs_change_update; DROP INDEX tickets_change; DROP INDEX runs_change; ALTER TABLE tickets DROP COLUMN change; ALTER TABLE runs DROP COLUMN change; ALTER TABLE tickets DROP COLUMN labels; ALTER TABLE tickets DROP COLUMN seen; ALTER TABLE tickets DROP COLUMN priority; DROP TABLE run_inputs; ALTER TABLE runs DROP COLUMN model; ALTER TABLE runs DROP COLUMN account; ALTER TABLE runs DROP COLUMN cost; ALTER TABLE runs DROP COLUMN tokens; ALTER TABLE runs DROP COLUMN ci_minutes; ALTER TABLE runs DROP COLUMN ci_cost; ALTER TABLE runs DROP COLUMN repo_commit; 
      DROP TRIGGER steps_run_open; DROP TRIGGER steps_done_final; DROP TRIGGER steps_run_open_update; DROP TRIGGER steps_change_insert; DROP TRIGGER steps_change_update; DROP INDEX steps_change; ALTER TABLE steps DROP COLUMN change; DROP TRIGGER entries_change_insert; DROP TRIGGER entries_change_update; DROP INDEX entries_change; ALTER TABLE entries DROP COLUMN change; DROP TRIGGER outcomes_change_insert; DROP TRIGGER outcomes_change_update; DROP INDEX outcomes_change; ALTER TABLE outcomes DROP COLUMN change; DROP TRIGGER lines_change_insert; DROP TRIGGER lines_change_update; DROP INDEX lines_change; ALTER TABLE lines DROP COLUMN change; DROP TRIGGER alarms_change_insert; DROP TRIGGER alarms_change_update; DROP INDEX alarms_change; ALTER TABLE alarms DROP COLUMN change; ALTER TABLE runs DROP COLUMN epoch; ALTER TABLE runs DROP COLUMN runbook_hash; ALTER TABLE events DROP COLUMN attempts; ALTER TABLE events DROP COLUMN retry_at; DROP TABLE account_usage; DROP TABLE account_state; UPDATE meta SET value='10' WHERE key='version';
      INSERT INTO runs (id,ticket,job,state,started) VALUES ('K-5#old','K-5','build','waiting',1), ('K-5#new','K-5','build','running',2);`);
    raw.close();
    const again = open(file);
    assert.equal(again.run('K-5#new').state, 'running');
    assert.equal(again.run('K-5#old').state, 'cancelled');
    again.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an old paused run ends as superseded at the climb, and the kernel refuses the state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-kernel-'));
  try {
    const file = join(dir, 'w.db');
    const db = open(file); db.upsertTicket(T('K-5p')); db.close();
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const raw = new DatabaseSync(file);
    raw.exec(`DROP TRIGGER runs_state_known; INSERT INTO runs (id,ticket,job,state,started) VALUES ('K-5p#1','K-5p','build','paused',1); UPDATE meta SET value='33' WHERE key='version';`);
    raw.close();
    const again = open(file);
    assert.equal(again.run('K-5p#1').state, 'superseded');
    assert.throws(() => again.raw.exec(`UPDATE runs SET state='paused' WHERE id='K-5p#1'`), /not known/);
    again.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an older tracker update never overwrites a newer one', () => {
  const db = open(':memory:');
  db.upsertTicket(T('K-6', { title: 'new title', seen: '2026-12-08T10:00:00.000Z' }));
  db.upsertTicket(T('K-6', { title: 'old title', seen: '2026-12-08T09:00:00.000Z' }));
  assert.equal(db.ticket('K-6').title, 'new title');
  db.upsertTicket(T('K-6', { title: 'newest', seen: '2026-12-08T11:00:00.000Z' }));
  assert.equal(db.ticket('K-6').title, 'newest');
});

test('a pull whose events fail to store does not move the read position', async () => {
  const { pullAndTick } = await import('../src/intake.mjs');
  const db = open(':memory:');
  let committed = 0;
  const evs = [{ key: 'e1', source: 'test', type: 'ticket.upsert', ticket: 'K-7', payload: T('K-7') }, { key: 'bad', source: 'test' }];
  evs.commit = () => committed++;
  const warns = [];
  await pullAndTick({ cfg: {}, db, adapters: { tracker: { pull: async () => evs } }, ctl: { tick: async () => 0 } }, { warn: m => warns.push(m) });
  assert.equal(committed, 0, 'the read position stays');
  assert.equal(db.pendingEvents().length, 0, 'no half of the pull is stored');
  assert.match(warns[0], /pull failed/);
});

test('a pull whose read position fails to save stores no event, so a crash between the two cannot replay or lose one', async () => {
  const { pullAndTick } = await import('../src/intake.mjs');
  const db = open(':memory:');
  const evs = [{ key: 'e1', source: 'test', type: 'ticket.upsert', ticket: 'K-8', payload: T('K-8') }];
  evs.commit = () => { throw new Error('crash between the store and the cursor'); };
  await pullAndTick({ cfg: {}, db, adapters: { tracker: { pull: async () => evs } }, ctl: { tick: async () => 0 } }, { warn: () => {} });
  assert.equal(db.pendingEvents().length, 0, 'the events and the position are one write');
});

test('a done step is final and an ended run takes no step writes', () => {
  const db = open(':memory:');
  db.upsertTicket(T('K-9'));
  db.startRun({ id: 'K-9#1', ticket: 'K-9', job: 'build' });
  db.setStep('K-9#1', 's', 'running');
  db.setStep('K-9#1', 's', 'done', true);
  assert.throws(() => db.setStep('K-9#1', 's', 'running'), /final/, 'a stale writer cannot run a done step again');
  db.setStep('K-9#1', 's', 'redo');
  db.setStep('K-9#1', 's', 'running');
  db.moveRun('K-9#1', ['running'], 'failed');
  assert.throws(() => db.setStep('K-9#1', 's', 'done'), /run is open/, 'an ended run takes no step write');
  assert.throws(() => db.setStep('K-9#1', 'new', 'running'), /run is open/);
  assert.equal(db.endRun, undefined);
});

test('the kernel refuses a run state, a step state, a ticket intent and an entry kind it does not know', () => {
  const db = open(':memory:');
  db.upsertTicket(T('K-10'));
  db.startRun({ id: 'K-10#1', ticket: 'K-10', job: 'build' });
  assert.throws(() => db.moveRun('K-10#1', ['running'], 'canceled'), /run state is not known/);
  assert.equal(db.run('K-10#1').state, 'running');
  assert.throws(() => db.setStep('K-10#1', 's', 'finished', null), /step state is not known/);
  assert.throws(() => db.raw.prepare("UPDATE tickets SET intent='archived' WHERE id='K-10'").run(), /intent is not known/);
  assert.throws(() => db.addEntry({ ticket: 'K-10', kind: 'qustion', body: {} }), /entry kind is not known/);
  assert.throws(() => db.addEntry({ ticket: 'K-10', kind: 'stage', body: { stage: 'later' } }), /invalid stage entry body: \$\.stage/);
  assert.throws(() => db.addEntry({ ticket: 'K-10', kind: 'ticked', body: { line: '1' } }), /invalid ticked entry body: \$\.line/);
  assert.throws(() => db.addEntry({ ticket: 'K-10', kind: 'finding', body: { error: 5 } }), /invalid finding entry body: \$\.error/);
});

test('a question and an answer are never changed or deleted', () => {
  const db = open(':memory:');
  db.upsertTicket(T('K-11'));
  db.addEntry({ ticket: 'K-11', kind: 'question', round: 1, key: 'q:K-11:1', body: { text: 'Which?', choices: [], class: 'other', suggestion: 'A', evidence: 'e' } });
  db.addEntry({ ticket: 'K-11', kind: 'answer', round: 1, key: 'a:K-11:1', body: { choice: 'A', text: 'A' } });
  for (const key of ['q:K-11:1', 'a:K-11:1']) {
    assert.throws(() => db.raw.prepare("UPDATE entries SET body='{}' WHERE key=?").run(key), /never changed/);
    assert.throws(() => db.raw.prepare('DELETE FROM entries WHERE key=?').run(key), /never deleted/);
  }
});
