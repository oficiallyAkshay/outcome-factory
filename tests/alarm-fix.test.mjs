// The alarm pass files one fix ticket for each alarm cause that keeps coming back, through the fix index (src/alarm-fix.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { actOnAlarms, unactedCount, survey, GRACE, STAND } from '../src/alarm-fix.mjs';
import { FIXES, FIX_TITLE } from '../src/fixes.mjs';
import { fault, healed } from '../src/engine-alarm.mjs';

const HOUR = 3600_000;
function board() {
  let t = 1_000_000_000;
  const db = open(':memory:', { now: () => t });
  const tracker = local({ db }), adapters = { tracker };
  db.upsertTicket({ id: 'P', source: 'local', title: 'Outcome', job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'W', source: 'local', title: 'Work', parent: 'P', job: 'build', intent: 'open', repo: 'engine' });
  const b = { db, adapters, tracker, into: { under: 'P', repo: 'engine' }, at: () => t, tick: ms => { t += ms; }, boot: 0,
    run: (o = {}) => actOnAlarms(db, adapters, { into: b.into, bootAt: b.boot, ...o }),
    fixes: () => db.tickets().filter(x => /^Fix the recurring alarm/.test(x.title ?? '')) };
  return b;
}
const raise = (b, key = 'stuck:a', ticket = 'W', text = 'it is stuck') => b.db.alarm({ key, ticket, text, cause: 'merge' });

test('the fix index has an alarm entry, and it is the only writer', () => {
  assert.ok(FIXES.alarm);
  assert.deepEqual(FIXES.alarm.causes({ cause: 'stuck:merge' }), ['alarm:stuck:merge']);
  assert.equal(FIXES.alarm.title({ cause: 'stuck:merge' }), 'Fix the recurring alarm stuck:merge');
});

test('a cause raised 3 times files exactly one fix ticket, under the outcome of its ticket, with the body asked for', async () => {
  const b = board();
  raise(b); raise(b);
  assert.deepEqual(await b.run(), []);
  raise(b);
  const [id] = await b.run();
  assert.equal(b.fixes().length, 1);
  const fix = b.db.ticket(id);
  assert.equal(fix.parent, 'P');
  assert.equal(fix.title, 'Fix the recurring alarm stuck:merge');
  assert.match(fix.body, /stuck:a/); assert.match(fix.body, /it is stuck/); assert.match(fix.body, /3 times/); assert.match(fix.body, /why this alarm keeps firing/);
  assert.equal(fix.repo, 'engine');
  assert.deepEqual(await b.run(), []);
  assert.equal(b.db.ticket('W').blockers.length, 0, 'the raising ticket does not wait on the fix');
  assert.match(b.db.alarms().find(a => a.key === 'stuck:a').action, new RegExp(`fix ${id}`));
});

test('a cause recovered 3 times in 24 hours files one fix ticket', async () => {
  const b = board();
  for (let i = 0; i < 3; i++) { raise(b); b.tick(HOUR); b.db.clearAlarm('stuck:a'); assert.equal(b.fixes().length, 0); if (i < 2) assert.deepEqual(await b.run(), []); }
  assert.equal((await b.run()).length, 1);
  assert.deepEqual(await b.run(), []);
  assert.equal(b.fixes().length, 1);
});

test('recoveries spread over more than a day file nothing', async () => {
  const b = board();
  for (let i = 0; i < 4; i++) { raise(b); b.db.clearAlarm('stuck:a'); b.tick(13 * HOUR); assert.deepEqual(await b.run(), []); }
});

test('a row that has stood for 1 hour files one fix ticket', async () => {
  const b = board();
  raise(b);
  b.tick(STAND - 1000); raise(b); // a second raise keeps the row fresh, still under the hour and under 3 raises
  assert.deepEqual(await b.run(), []);
  b.tick(2000);
  assert.equal((await b.run()).length, 1);
});

test('two hundred raises of one cause over several tickets leave one open fix ticket, and an alarm on that ticket files nothing', async () => {
  const b = board();
  for (let i = 0; i < 6; i++) b.db.upsertTicket({ id: `T${i}`, source: 'local', title: `T${i}`, parent: 'P', job: 'build', intent: 'open', repo: i % 2 ? 'engine' : 'other' });
  for (let i = 0; i < 200; i++) { raise(b, `stuck:t${i % 6}`, `T${i % 6}`); if (i % 20 === 0) await b.run(); }
  await b.run();
  assert.equal(b.fixes().length, 1);
  const [fix] = b.fixes();
  b.db.alarm({ key: 'merge-stuck', ticket: fix.id, text: 'its pull request is stuck', cause: 'merge' });
  for (let i = 0; i < 5; i++) b.db.alarm({ key: 'merge-stuck', ticket: fix.id, text: 'its pull request is stuck', cause: 'merge' });
  assert.deepEqual(await b.run(), []);
  assert.equal(b.fixes().length, 1);
  assert.equal(b.db.alarms().find(a => a.key === 'merge-stuck').action, `fix ${fix.id}`);
});

test('an owner-class alarm files no ticket, and a wait alarm acts only on its recoveries', async () => {
  const b = board();
  for (let i = 0; i < 5; i++) b.db.alarm({ key: 'engine:restart', ticket: 'W', text: 'restart needed' });
  b.tick(2 * HOUR);
  for (let i = 0; i < 5; i++) b.db.alarm({ key: 'engine:load', text: 'a job could not load', until: b.at() + HOUR, cause: 'job-load' });
  assert.deepEqual(await b.run(), []);
  assert.equal(b.fixes().length, 0);
  for (let i = 0; i < 3; i++) { b.db.clearAlarm('engine:load'); b.db.alarm({ key: 'engine:load', text: 'a job could not load', until: b.at() + HOUR, cause: 'job-load' }); }
  assert.equal((await b.run()).length, 1);
});

test('a wait alarm over 10 minutes past its end is cleared and the clear is no recovery', async () => {
  const b = board();
  b.db.alarm({ key: 'engine:load', text: 'a job could not load', until: b.at() + 60_000, cause: 'job-load' });
  b.tick(60_000 + GRACE - 1); await b.run();
  assert.equal(b.db.alarmed('engine:load').count, 1);
  b.tick(2); await b.run();
  assert.equal(b.db.alarmed('engine:load').count, 0);
  assert.equal(b.db.alarmRows().find(r => r.key === 'engine:load').recovered_at, '[]');
});

test('a canceled fix ticket keeps its cause quiet', async () => {
  const b = board();
  for (let i = 0; i < 3; i++) raise(b);
  const [id] = await b.run();
  b.db.setIntent(id, 'cancelled');
  b.boot = b.at() + 1000; b.tick(2000);
  for (let i = 0; i < 10; i++) raise(b);
  b.tick(2 * HOUR); raise(b);
  assert.deepEqual(await b.run(), []);
  assert.equal(b.fixes().length, 1);
});

test('a new cause files again; the same cause after its ticket is done and a restart files one ticket that names the old one', async () => {
  const b = board();
  for (let i = 0; i < 3; i++) raise(b);
  const [first] = await b.run();
  for (let i = 0; i < 3; i++) b.db.alarm({ key: 'ghpoll', ticket: 'W', text: 'github is down', cause: 'github-down' });
  const [other] = await b.run();
  assert.ok(other && other !== first);
  b.db.setIntent(first, 'closed');
  b.db.clearAlarm('stuck:a'); b.tick(1000);
  for (let i = 0; i < 3; i++) raise(b);
  assert.deepEqual(await b.run(), [], 'the fix is live only after the next engine start');
  b.boot = b.at() + 10; b.tick(100);
  b.db.clearAlarm('stuck:a'); for (let i = 0; i < 3; i++) raise(b);
  const filed = await b.run();
  assert.equal(filed.length, 1);
  assert.match(b.db.ticket(filed[0]).body, new RegExp(first));
  assert.deepEqual(await b.run(), []);
  assert.equal(b.fixes().filter(t => !['closed', 'cancelled'].includes(t.intent)).length, 2);
});

test('a failed ticket that still holds counts as open', async () => {
  const b = board();
  for (let i = 0; i < 3; i++) raise(b);
  const [id] = await b.run();
  b.db.startRun({ id: `${id}#1`, ticket: id, job: b.db.ticket(id).job }); b.db.moveRun(`${id}#1`, ['running'], 'failed'); b.db.refreshStage(id);
  assert.equal(b.db.ticket(id).stage, 'stopped');
  b.boot = b.at() + 5; b.tick(10);
  b.db.clearAlarm('stuck:a'); for (let i = 0; i < 3; i++) raise(b);
  assert.deepEqual(await b.run(), []);
});

test('an open ticket of the outcome that covers the cause is named, and nothing is filed', async () => {
  const b = board();
  b.db.upsertTicket({ id: 'C', source: 'local', title: 'Fix the recurring alarm stuck:merge now', parent: 'P', job: 'build', intent: 'open', repo: 'engine' });
  for (let i = 0; i < 3; i++) raise(b);
  assert.deepEqual(await b.run(), []);
  assert.equal(b.db.alarms().find(a => a.key === 'stuck:a').action, 'fix C');
});

test('a row whose writer filed its own fix ticket is adopted, and no second one is filed', async () => {
  const b = board();
  b.db.upsertTicket({ id: 'U', source: 'local', title: 'Fix: unread proof', parent: 'P', job: 'build', intent: 'open' });
  for (let i = 0; i < 3; i++) raise(b);
  b.db.alarmActed('stuck:a', 'fix U');
  assert.deepEqual(await b.run(), []);
  assert.equal(b.fixes().length, 0);
});

test('an alarm about a closed ticket is not acted on', async () => {
  const b = board();
  b.db.upsertTicket({ id: 'X', source: 'local', title: 'X', parent: 'P', job: 'build', intent: 'closed' });
  for (let i = 0; i < 5; i++) raise(b, 'stuck:x', 'X');
  assert.deepEqual(await b.run(), []);
});

test('no outcome or no tracker makes an owner alarm, never silence; the pass files when an outcome is there', async () => {
  const b = board();
  b.into = null; b.db.upsertTicket({ id: 'N', source: 'local', title: 'Loose', job: 'build', intent: 'open' });
  for (let i = 0; i < 3; i++) raise(b, 'stuck:n', 'N');
  assert.deepEqual(await b.run(), []);
  const a = b.db.alarms().find(x => x.key.startsWith('alarm-unfiled:'));
  assert.equal(a.class, 'owner'); assert.match(a.text, /stuck:merge/);
  assert.deepEqual(await actOnAlarms(b.db, {}, {}), []);
  b.into = { under: 'P' };
  assert.equal((await b.run()).length, 1);
  assert.equal(b.db.alarms().some(x => x.key.startsWith('alarm-unfiled:')), false);
});

test('a paused engine files nothing and keeps the counts; a refused filing is held, not tried each tick', async () => {
  const b = board();
  for (let i = 0; i < 3; i++) raise(b);
  assert.deepEqual(await b.run({ paused: true }), []);
  assert.equal(b.db.alarmed('stuck:a').count, 3);
  let calls = 0;
  const create = b.tracker.create;
  b.adapters.tracker = { ...b.tracker, create: async () => { calls++; throw new Error('tracker refused'); } };
  b.adapters.tracker.parentJob = 'review'; b.adapters.tracker.name = 'local';
  await b.run(); await b.run(); await b.run();
  assert.equal(calls, 1);
  assert.ok(b.db.alarms().some(a => a.key === 'engine:alarm-fix'));
  b.adapters.tracker = { ...b.tracker, create };
  b.tick(31 * 60_000);
  assert.equal((await b.run()).length, 1);
  assert.equal(b.db.alarms().some(a => a.key === 'engine:alarm-fix'), false);
});

test('a stop between the filing and the record files nothing twice', async () => {
  const b = board();
  for (let i = 0; i < 3; i++) raise(b);
  const [id] = await b.run();
  for (const k of b.db.kvKeys('alarmcause:')) b.db.kvDelete(k);
  b.db.kvDelete('alarm:stuck:merge');
  for (const r of b.db.alarmRows()) b.db.alarmActed(r.key, 'x'); // the rows lost the mark too
  b.db.alarm({ key: 'stuck:a', ticket: 'W', text: 'other words', cause: 'merge' });
  const again = await b.run();
  assert.equal(b.fixes().length, 1);
  assert.deepEqual(again, [], 'the fix already filed covers the cause');
  assert.equal(JSON.parse(b.db.kv('alarmcause:stuck:merge')).ticket, id);
});

test('a standing row last raised over a day ago is not acted on until it is raised again', async () => {
  const b = board();
  for (let i = 0; i < 3; i++) raise(b);
  b.tick(25 * HOUR);
  assert.deepEqual(await b.run(), []);
  raise(b);
  assert.equal((await b.run()).length, 1);
});

test('unacted counts what the pass left, and is 0 once it ran and filed', async () => {
  const b = board();
  assert.equal(unactedCount(b.db, { bootAt: 0 }), 2, 'the pass never ran and never filed');
  for (let i = 0; i < 3; i++) raise(b);
  await b.run();
  assert.equal(unactedCount(b.db, { bootAt: 0 }), 0);
  b.tick(GRACE + 1);
  assert.equal(unactedCount(b.db, { bootAt: 0 }), 1, 'the pass did not run in the last 10 minutes');
  await b.run();
  assert.equal(unactedCount(b.db, { bootAt: 0 }), 0);
});

test('unacted counts a due cause with no ticket after 10 minutes, a second open fix for one cause, near-copy causes, a wait without an end', async () => {
  const b = board();
  b.into = null;
  for (let i = 0; i < 3; i++) raise(b, 'stuck:a', null);
  await b.run(); b.tick(GRACE + 1); await b.run();
  assert.equal(unactedCount(b.db, { bootAt: 0 }), 2, 'one due cause unfiled, no ticket ever filed');
  b.into = { under: 'P' };
  await b.run();
  assert.equal(unactedCount(b.db, { bootAt: 0 }), 0);
  const mk = (id, c) => b.db.upsertTicket({ id, source: 'local', title: `Fix the recurring alarm ${c}`, parent: 'P', job: 'build', intent: 'open' });
  mk('D1', 'stuck:merge'); assert.equal(unactedCount(b.db, { bootAt: 0 }), 1);
  mk('D2', 'other:t12'); mk('D3', 'other:t34');
  assert.equal(unactedCount(b.db, { bootAt: 0 }), 2, 'the causes other:t12 and other:t34 differ only by a ticket');
});

test('survey reads and writes nothing', async () => {
  const b = board();
  for (let i = 0; i < 3; i++) raise(b);
  const before = JSON.stringify([b.db.kvKeys(''), b.db.alarmRows()]);
  const s = survey(b.db, { bootAt: 0 });
  assert.equal(s.groups[0].state, 'due');
  assert.equal(JSON.stringify([b.db.kvKeys(''), b.db.alarmRows()]), before);
  assert.equal(b.fixes().length, 0);
  fault(b.db, 'tick', new Error('boom')); healed(b.db, 'tick');
});

test('after a finished fix, recoveries of alarms raised before the restart file nothing; those raised after it do', async () => {
  const b = board();
  for (let i = 0; i < 3; i++) raise(b, 'leak:a'), raise(b, 'leak:b'), raise(b, 'leak:c');
  const [first] = await b.run();
  b.db.setIntent(first, 'closed');
  await b.run();
  b.boot = b.at() + 10; b.tick(100);
  for (const k of ['leak:a', 'leak:b', 'leak:c']) b.db.clearAlarm(k); // the old code's alarms, cleared by the new code
  b.tick(100);
  assert.deepEqual(await b.run(), [], 'three clears of alarms raised before the restart are no recovery');
  for (const k of ['leak:a', 'leak:b', 'leak:c']) { raise(b, k); b.tick(10); b.db.clearAlarm(k); b.tick(10); }
  assert.equal((await b.run()).length, 1, 'three episodes raised and recovered after the restart count');
});

test('a cause that returns after two finished fixes files one redesign ticket naming both, never a third fix', async () => {
  const b = board();
  const cycle = async () => {
    b.db.clearAlarm('stuck:a'); b.tick(1000);
    for (let i = 0; i < 3; i++) raise(b);
    await b.run();
    b.boot = b.at() + 10; b.tick(100);
    b.db.clearAlarm('stuck:a'); for (let i = 0; i < 3; i++) raise(b);
    return b.run();
  };
  for (let i = 0; i < 3; i++) raise(b);
  const [first] = await b.run();
  b.db.setIntent(first, 'closed');
  const [second] = await cycle();
  assert.match(b.db.ticket(second).title, /^Fix the recurring alarm/);
  b.db.setIntent(second, 'closed');
  const [third] = await cycle();
  const t = b.db.ticket(third);
  assert.doesNotMatch(t.title, /^Fix the recurring alarm/);
  assert.match(t.title, /^Redesign at the cause/);
  assert.match(t.body, new RegExp(first)); assert.match(t.body, new RegExp(second));
  assert.equal(b.fixes().filter(x => !['closed', 'cancelled'].includes(x.intent)).length, 0);
});

test('a cause record with only a prior, and two closed fix tickets on the board, files one redesign naming both', async () => {
  const b = board();
  const old = (id, title) => b.db.upsertTicket({ id, source: 'local', title, parent: 'P', job: 'build', intent: 'closed', repo: 'engine' });
  old('F1', 'Fix the recurring alarm stuck:merge'); old('F2', 'Fix the recurring alarm stuck:merge');
  b.db.kv('alarmcause:stuck:merge', JSON.stringify({ ticket: 'F2', at: 1, done: 1, prior: 'F1' })); // the shape a live record has: no priors list
  b.boot = b.at() + 10; b.tick(100);
  for (let i = 0; i < 3; i++) raise(b);
  const [id] = await b.run();
  const t = b.db.ticket(id);
  assert.match(t.title, /^Redesign at the cause of the recurring alarm stuck:merge$/);
  assert.match(t.body, /F1/); assert.match(t.body, /F2/);
});

test('an open redesign ticket counts as an open fix ticket for unactedCount and the owner alerts', async () => {
  const { messagesCount } = await import('../src/owner-alerts.mjs');
  const b = board();
  const mk = (id, title) => b.db.upsertTicket({ id, source: 'local', title, parent: 'P', job: 'build', intent: 'open', repo: 'engine' });
  mk('R1', 'Redesign at the cause of the recurring alarm stuck:merge');
  const base = unactedCount(b.db, { bootAt: 0 });
  mk('D1', 'Fix the recurring alarm stuck:merge');
  assert.equal(unactedCount(b.db, { bootAt: 0 }), base + 1, 'a redesign and a fix for one cause are two open tickets for it');
  b.db.alarm({ key: 'x:1', ticket: 'W', text: 'x', cause: 'stuck:merge' });
  assert.ok(messagesCount(b.db) >= 2, 'both forms count in the owner-alert count');
});

test('titles shaped as the engine files them, with a bracketed line key, still match and give the cause', () => {
  assert.equal(FIX_TITLE.exec('Fix the recurring alarm engine:stuck [agents-get-current]')?.[1], 'engine:stuck');
  assert.equal(FIX_TITLE.exec('Redesign at the cause of the recurring alarm saved [a-line]')?.[1], 'saved');
  assert.equal(FIX_TITLE.exec('Fix the recurring alarm stuck:merge')?.[1], 'stuck:merge');
});

test('two closed fix tickets that carry a line key give the redesign title', async () => {
  const b = board();
  const old = (id, title) => b.db.upsertTicket({ id, source: 'local', title, parent: 'P', job: 'build', intent: 'closed', repo: 'engine' });
  old('K1', 'Fix the recurring alarm stuck:merge [a-line]'); old('K2', 'Fix the recurring alarm stuck:merge [a-line]');
  b.db.kv('alarmcause:stuck:merge', JSON.stringify({ ticket: 'K2', at: 1, done: 1, prior: 'K1' }));
  b.boot = b.at() + 10; b.tick(100);
  for (let i = 0; i < 3; i++) raise(b);
  const [id] = await b.run();
  assert.match(b.db.ticket(id).title, /^Redesign at the cause of the recurring alarm stuck:merge$/);
});
