// A refusal by the job sender before any job started holds no ticket: that run fails on that place and goes to the next one, with the
// refusal's own words. Many equal
// refusals in a short time are one fault, so they raise one alarm (adapters/agent/cells.mjs noteRefusal).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { farLost, farWorked, failedAt } from '../adapters/agent/cells.mjs';
import { PLACE, remoteOf } from '../adapters/agent/remote.mjs';
import { placeRun } from '../src/place.mjs';
import { ALARM_CLASSES } from '../src/alarm-classes.mjs';

const remote = remoteOf({ cmd: ['x'], slots: 9, repos: ['desk'] }), book = { id: 'build', steps: [{ id: 'make', kind: 'agent' }] };
function world() {
  const clock = { now: 1_800_000_000_000 }, db = open(':memory:', { now: () => clock.now });
  const refuse = (id, words = `the brief asks to push to branch x-${id}, but this job may push only to of/${id}`, more = {}) => {
    db.upsertTicket({ id, source: 's', job: 'build', intent: 'open', title: id, repo: 'desk' });
    const run = `${id}#1`;
    assert.ok(db.startRun({ id: run, ticket: id, job: 'build', lane: 'main', ttl: 600_000, runbook: book }));
    db.kv(`${PLACE}${run}`, 'remote');
    return farLost(db, run, Object.assign(new Error(words), { remoteDown: true, reason: words, refused: words, ...more }), 300, { remote });
  };
  return { db, clock, refuse, alarms: () => db.alarms().filter(a => a.count > 0 && a.key !== 'x') };
}

test('a refusal keeps its own words, never names the repository as missing, and holds no ticket', () => {
  const w = world();
  const e = w.refuse('T-1', 'the call has no branch');
  assert.match(e.message, /could not run this step \(its job was refused: the call has no branch\)/);
  assert.deepEqual(failedAt(w.db, 'T-1#1'), [{ at: 'other', why: 'its job was refused: the call has no branch' }]);
  assert.doesNotMatch(e.message, /desk/);
  assert.equal(w.db.kv('stayswhy:T-1#1'), null, 'no stay mark');
  assert.equal(placeRun(w.db, w.db.ticket('T-1'), { remote, total: 12, run: 'T-1#1' }), 'local', 'with no Railway cell in the settings the run goes to this machine');
  assert.equal(placeRun(w.db, w.db.ticket('T-1'), { remote, total: 12 }), 'remote', 'its next run goes there again');
  assert.deepEqual(w.alarms(), []);
});

test('equal refusals of many tickets raise one alarm, and it ends when jobs are taken again', () => {
  const w = world();
  w.refuse('T-1'); w.refuse('T-2');
  assert.equal(w.alarms().length, 0, 'two are no flood');
  for (const id of ['T-3', 'T-4', 'T-5', 'T-6']) w.refuse(id);
  assert.equal(w.alarms().length, 1);
  assert.deepEqual([w.alarms()[0].key, w.alarms()[0].count, w.alarms()[0].ticket ?? null], ['engine:job-refused', 1, null]);
  assert.match(w.alarms()[0].text, /3 or more tickets with the same words.*may push only to/);
  assert.ok(ALARM_CLASSES['engine:job-refused']);
  farWorked(w.db, 'T-9#1');
  assert.equal(w.alarms().length, 1, 'one job taken does not end it while the refusals are new');
  w.clock.now += 31 * 60_000;
  farWorked(w.db, 'T-9#1');
  assert.equal(w.alarms().length, 0);
});

test('refusals with other words, or of one ticket again and again, or spread over hours, raise none', () => {
  const w = world();
  w.refuse('T-1', 'no branch'); w.refuse('T-2', 'no prompt'); w.refuse('T-3', 'no kind');
  for (const id of ['S-1', 'S-2', 'S-3']) { w.clock.now += 40 * 60_000; w.refuse(id, 'no timeout'); }
  assert.equal(w.alarms().length, 0);
  const one = world();
  one.refuse('T-1', 'no branch');
  for (let i = 0; i < 4; i++) { one.db.kv(`${PLACE}T-1#1`, 'remote'); farLost(one.db, 'T-1#1', { remoteDown: true, refused: 'no branch', message: 'no branch' }, 300, { remote }); }
  assert.equal(one.alarms().length, 0);
});

test('a job taken while refusals are still in the window does not end the alarm, so it does not recover and raise again', () => {
  const w = world();
  for (const id of ['T-1', 'T-2', 'T-3']) w.refuse(id);
  assert.equal(w.alarms().length, 1);
  w.clock.now += 20 * 60_000;
  w.refuse('T-7');
  w.clock.now += 15 * 60_000; // the first three are past the window, T-7 is not
  farWorked(w.db, 'T-9#1');
  assert.equal(w.alarms().length, 1, 'a refusal of the same words is still new');
  w.clock.now += 31 * 60_000;
  farWorked(w.db, 'T-9#1');
  assert.equal(w.alarms().length, 0);
});

test('no refusal is excused as by design any more: the job sender sends no key flag, so every refusal counts toward the alarm', () => {
  const w = world();
  for (const id of ['T-1', 'T-2', 'T-3', 'T-4']) w.refuse(id, '[cell] unknown argument --secret-env', { secretsRefused: true });
  assert.equal(w.alarms().length, 1, 'a flag an older sender set is not read');
  assert.match(failedAt(w.db, 'T-1#1')[0].why, /unknown argument --secret-env/, 'the run moves on with the words');
});
