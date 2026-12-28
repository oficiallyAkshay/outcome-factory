// api.shared (src/db.mjs), the handle of the controller's pass: the kept rows with no copy, read only. api stays copies, and a job's
// handle has no shared one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';

function board() {
  let t = 1000;
  const db = open(':memory:', { now: () => t++ });
  db.upsertTicket({ id: 'G', source: 'test', title: 'goal', body: '## Done when\n- [A] one holds\n- [B] two holds\n' });
  db.upsertTicket({ id: 'K', source: 'test', title: 'work', parent: 'G', blockers: ['G'] });
  db.startRun({ id: 'K#1', ticket: 'K', job: 'build', lane: 'm', ttl: 60_000, owner: 'me', runbook: { id: 'build', steps: [{ id: 'w', kind: 'wait' }] } });
  db.setStep('K#1', 'build/w', 'waiting', { until: { kind: 'time', at: 9e12 } });
  db.addCheckIns('G', 1, [{ line: 'A', value: 1, source: 'x', made: 500 }]);
  db.alarm({ key: 'a:K', ticket: 'K', text: 'up' });
  db.addEvent({ key: 'e1', source: 'github', type: 'pr.merged', ticket: 'K', payload: { number: 1 } }, { handled: true });
  db.addEvent({ key: 'e2', source: 'github', type: 'release.published', ticket: 'G', payload: {} }, { handled: true });
  db.addEvent({ key: 'e3', source: 'github', type: 'check.finished', ticket: 'K', payload: {} }, { handled: true });
  return db;
}
const READS = [['ticket', 'K'], ['children', 'G'], ['run', 'K#1'], ['runsOf', 'K'], ['runsIn', 'waiting', 'running'], ['openRuns'], ['alarms'], ['alarms', 'K'],
  ['lines', 'G'], ['watched'], ['proofLines'], ['checkIns', 'G', 1], ['waitingStep', 'K#1'], ['runSteps', 'K#1'], ['runbookOf', 'K#1'],
  ['eventsOf', ['G', 'K']], ['eventsOf', ['K'], 0], ['eventsOf', null]];
const frozen = v => !v || typeof v !== 'object' || (Object.isFrozen(v) && Object.values(v).every(frozen));

test('a shared read gives what api gives, read only, and api still gives copies', () => {
  const db = board();
  db.board();
  for (const [verb, ...args] of READS) assert.deepEqual(db.shared[verb](...args), db[verb](...args), `${verb} ${args}`);
  for (const [verb, ...args] of [['ticket', 'K'], ['run', 'K#1'], ['waitingStep', 'K#1'], ['runbookOf', 'K#1']])
    assert.ok(frozen(db.shared[verb](...args)), verb);
  for (const [verb, ...args] of [['children', 'G'], ['runsOf', 'K'], ['openRuns'], ['alarms'], ['lines', 'G'], ['runSteps', 'K#1']]) {
    const list = db.shared[verb](...args);
    assert.ok(!Object.isFrozen(list) && list.length && list.every(frozen), verb); // the list is the caller's own, its rows are not
  }
  assert.throws(() => { db.shared.ticket('K').blockers.push('x'); }, TypeError);
  assert.throws(() => { db.shared.run('K#1').state = 'done'; }, TypeError);
  db.ticket('K').blockers.push('x');
  db.run('K#1').state = 'done';
  db.lines('G')[0].state = 'met';
  db.runSteps('K#1')[0].output.until.at = 1;
  assert.deepEqual([db.shared.ticket('K').blockers, db.shared.run('K#1').state, db.shared.lines('G')[0].state, db.shared.runSteps('K#1')[0].output.until.at], [['G'], 'running', 'open', 9e12]);
  db.close();
});

test('a shared read follows a write, also one rolled back', () => {
  const db = board();
  db.board();
  assert.equal(db.shared.run('K#1').state, 'running');
  assert.throws(() => db.tx(() => { db.moveRun('K#1', ['running'], 'waiting'); assert.equal(db.shared.run('K#1').state, 'waiting'); throw new Error('undo'); }), /undo/);
  assert.equal(db.shared.run('K#1').state, 'running');
  db.moveRun('K#1', ['running'], 'waiting');
  assert.equal(db.shared.run('K#1').state, 'waiting');
  db.close();
});

test('the shared handle is not part of a job handle', () => {
  const db = board();
  const job = db.forRun('K#1', db.run('K#1').epoch);
  assert.equal(job.shared, undefined);
  job.ticket('K').title = 'mine';
  db.close();
});

test('the waiting step of a run follows each write, and the step of another run keeps its parsed form', () => {
  const db = board();
  db.upsertTicket({ id: 'L', source: 'test', title: 'more work' });
  db.startRun({ id: 'L#1', ticket: 'L', job: 'build', lane: 'm', ttl: 60_000, owner: 'me', runbook: { id: 'build', steps: [{ id: 'w', kind: 'wait' }] } });
  assert.equal(db.shared.waitingStep('L#1'), undefined);
  const k = db.shared.waitingStep('K#1');
  db.setStep('L#1', 'build/w', 'waiting', { until: { kind: 'time', at: 8e12 } });
  assert.deepEqual(db.shared.waitingStep('L#1'), db.waitingStep('L#1'));
  assert.equal(db.shared.waitingStep('L#1').output.until.at, 8e12);
  assert.equal(db.shared.waitingStep('K#1'), k, 'not parsed again');
  db.setStep('K#1', 'build/w', 'waiting', { until: { kind: 'time', at: 7e12 } });
  assert.equal(db.shared.waitingStep('K#1').output.until.at, 7e12);
  db.setStep('K#1', 'build/w', 'done');
  assert.equal(db.shared.waitingStep('K#1'), undefined);
  assert.equal(db.waitingStep('K#1'), undefined);
});
