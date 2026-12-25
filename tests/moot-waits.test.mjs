// A wait ends when what it waits for is gone (src/moot.mjs, src/thing.mjs). Each test makes a waiting run on one typed thing, takes the
// thing away, and checks that the wait ends at once with no timer and no person, with the reason in the next instruction.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { open } from '../src/db.mjs';
import { time, question } from '../src/until.mjs';
import { mootCheck, typeWaits, lookThing, readOf, CHECK_KEY, HOUR } from '../src/moot.mjs';
import { mootParts, mootCount } from '../src/stops-moot.mjs';
import { startOf } from '../src/proc-start.mjs';
import { thingFault } from '../src/thing.mjs';

const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent' }] };
const SID = 'build/make';
const FAR = 10 * 24 * HOUR;

function world() {
  let t = 1_000_000_000;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'W-1', source: 'local', title: 'Watch the export', job: 'build', intent: 'open', repo: 'app' });
  db.upsertTicket({ id: 'B-1', source: 'local', title: 'Another ticket', job: 'build', intent: 'open', repo: 'app' });
  const w = { db, add: ms => (t += ms), saved: [], gone: [] };
  w.wait = (output, run = 'W-1#1', ticket = 'W-1') => {
    assert.ok(db.startRun({ id: run, ticket, job: 'build', lane: 'x', ttl: 60_000, runbook: BUILD }));
    db.setStep(run, SID, 'waiting', output);
    assert.ok(db.moveRun(run, ['running'], 'waiting'));
    return run;
  };
  w.check = readers => mootCheck(db, { readers, save: async r => { w.saved.push(r.id); }, repoGone: async (r, th, why) => { w.gone.push([r.id, th.repo, why]); } });
  w.instructions = ticket => db.entries(ticket, 'instruction').filter(e => e.key.startsWith('moot:'));
  return w;
}
const far = db => time(db.now() + FAR);

test('a wait on a ticket that is done ends at once, with the work saved and the reason in the next instruction', async () => {
  const w = world();
  w.wait({ look: { n: 1 }, thing: { type: 'ticket', id: 'B-1' }, until: far(w.db) });
  assert.equal((await w.check({})).ended.length, 0, 'the ticket is open: the wait stays');
  w.db.upsertTicket({ id: 'B-1', source: 'local', intent: 'closed' }, { by: 'engine' });
  const out = await w.check({});
  assert.equal(out.ended.length, 1);
  assert.deepEqual(w.saved, ['W-1#1'], 'the work is saved first');
  const held = w.db.waitingStep('W-1#1');
  assert.equal(held.output.until.kind, 'time');
  assert.ok(held.output.until.at <= w.db.now(), 'due now: no timer and no person');
  assert.equal(held.output.moot.thing.id, 'B-1');
  const [i] = w.instructions('W-1');
  assert.match(i.body.text, /ticket B-1 \(B-1 is done\)/);
  assert.match(i.body.text, /Your work is saved/);
  await w.check({});
  assert.equal(w.instructions('W-1').length, 1, 'found gone twice, it acts once');
  assert.deepEqual(w.saved, ['W-1#1']);
});

test('a wait on a question that is not open any more ends; one that is open stays', async () => {
  const w = world();
  w.wait({ until: question('B-1', 3), error: 'x' });
  assert.equal(w.db.waitingStep('W-1#1').output.thing.type, 'question', 'the thing comes from the until');
  assert.equal(w.db.waitingStep('W-1#1').output.thing.repo, 'app', 'a wait on a question names its repository');
  const out = await w.check({});
  assert.equal(out.ended.length, 1);
  assert.match(w.instructions('W-1')[0].body.text, /question 3 of B-1 is closed/);
});

test('a wait on a pull request that is merged or missing ends; a read that fails keeps the wait and is read again', async () => {
  const w = world();
  w.wait({ thing: { type: 'pull-request', repo: 'app', number: 7 }, look: { n: 1 }, until: far(w.db) });
  let state = new Error('rate limited');
  const readers = { pr: async () => { if (state instanceof Error) throw state; return state; } };
  const a = await w.check(readers);
  assert.equal(a.unread, 1);
  assert.equal(a.ended.length, 0, 'a failed read is not gone');
  assert.equal(readOf(w.db, 'W-1#1').ok, null, 'no read has succeeded');
  state = 'open';
  w.add(HOUR + 1);
  await w.check(readers);
  assert.equal(readOf(w.db, 'W-1#1').ok, w.db.now(), 'the time of the last read that succeeded is kept');
  state = 'merged';
  w.add(30 * 60_000);
  assert.equal((await w.check(readers)).ended.length, 0, 'a pull request is read at most once an hour');
  w.add(HOUR);
  assert.equal((await w.check(readers)).ended.length, 1);
  assert.match(w.instructions('W-1')[0].body.text, /pull request 7 of app is merged/);
});

test('a wait on a process that has ended ends; a process on another machine is not read', async () => {
  const w = world();
  const child = spawn('sleep', ['30'], { stdio: 'ignore' });
  const started = startOf(child.pid);
  assert.ok(started);
  w.wait({ look: { n: 1 }, thing: { type: 'process', machine: 'here', pid: child.pid, started }, until: far(w.db) });
  w.wait({ look: { n: 1 }, thing: { type: 'process', machine: 'elsewhere', pid: 1, started: 'x' }, until: far(w.db) }, 'B-1#1', 'B-1');
  assert.equal((await w.check({ machine: 'here' })).ended.length, 0);
  child.kill('SIGKILL');
  await new Promise(ok => child.on('exit', ok));
  const out = await w.check({ machine: 'here' });
  assert.deepEqual(out.ended.map(e => e.run), ['W-1#1']);
  assert.equal(out.unread, 1, 'the other machine is unread, never gone');
  assert.match(w.instructions('W-1')[0].body.text, /process \d+ has ended/);
});

test('a wait on a release whose tool is off the list ends', async () => {
  const w = world();
  w.wait({ release: { tool: 'cli', machine: 'm1', version: '1.2.3' }, until: { kind: 'event', events: ['release-wait'], recheck: false } });
  assert.deepEqual(w.db.waitingStep('W-1#1').output.thing, { type: 'release', tool: 'cli', machine: 'm1', repo: 'app' });
  assert.equal((await w.check({ release: () => true })).ended.length, 0);
  w.add(HOUR + 1);
  assert.equal((await w.check({ release: () => false })).ended.length, 1);
});

test('a repository that is gone ends the run with its work saved and one question that names it', async () => {
  const w = world();
  w.wait({ thing: { type: 'repository', repo: 'app' }, archived: { n: 1 }, until: { kind: 'event', events: ['repo.unarchived'], recheck: false } });
  const out = await w.check({ repo: async () => 'gone' });
  assert.equal(out.ended.length, 1);
  assert.deepEqual(w.saved, ['W-1#1']);
  assert.deepEqual(w.gone.map(g => g.slice(0, 2)), [['W-1#1', 'app']]);
  assert.match(w.gone[0][2], /repository app no longer exists/);
});

test('a time wait is never read; an empty pass still records that it ran', async () => {
  const w = world();
  const empty = await w.check({});
  assert.deepEqual(empty, { read: 0, unread: 0, ended: [] });
  assert.equal(Number(w.db.kv(CHECK_KEY)), w.db.now(), 'the check records its run with nothing waiting');
  w.wait({ kind: 'retry', retryAt: w.db.now() + 5, until: time(w.db.now() + 5) });
  assert.deepEqual(w.db.waitingStep('W-1#1').output.thing, { type: 'time', at: w.db.now() + 5, repo: 'app' }, 'a retry names its repository');
  assert.equal((await w.check({})).read, 0);
});

test('a look-again names a typed thing: none is sent back once, a thing that ended is refused with the news', async () => {
  const w = world();
  const w1 = await lookThing(w.db, undefined, {});
  assert.match(w1.fault, /names no thing/);
  assert.match((await lookThing(w.db, { type: 'question', ticket: 'B-1', round: 1, repo: 'app' }, {})).fault, /watches a ticket, pull-request, release or process/);
  assert.match((await lookThing(w.db, { type: 'process', machine: 'm' }, {})).fault, /process id/);
  assert.match((await lookThing(w.db, { type: 'ticket', id: 'W-1' }, { ticket: { id: 'W-1' } })).fault, /itself/);
  // The same thing in a list of one, or as JSON text, is still the thing; a list of two or plain words are not.
  const one = { type: 'ticket', id: 'W-1' }, other = { ticket: { id: 'W-2' } };
  assert.match((await lookThing(w.db, [one], { ticket: { id: 'W-1' } })).fault, /itself/);
  assert.match((await lookThing(w.db, JSON.stringify(one), { ticket: { id: 'W-1' } })).fault, /itself/);
  assert.match((await lookThing(w.db, [one, one], other)).fault, /names no thing/);
  assert.match((await lookThing(w.db, 'the build', other)).fault, /names no thing/);
  const child = spawn('sleep', ['30'], { stdio: 'ignore' });
  await new Promise(ok => setTimeout(ok, 50));
  child.kill('SIGKILL');
  await new Promise(ok => child.on('exit', ok));
  const dead = await lookThing(w.db, { type: 'process', pid: child.pid }, {});
  assert.match(dead.gone, /already ended/);
  w.db.upsertTicket({ id: 'B-1', source: 'local', intent: 'closed' }, { by: 'engine' });
  assert.match((await lookThing(w.db, { type: 'ticket', id: 'B-1' }, { ticket: { id: 'W-1' } })).gone, /B-1 is done/);
  const ok = await lookThing(w.db, { type: 'process', pid: process.pid }, {});
  assert.equal(thingFault(ok.thing), null);
  assert.ok(ok.thing.started);
});

test('a wait stored before things existed gets its thing from its until; one with none runs its step once', () => {
  const w = world();
  w.wait({ until: { kind: 'ticket', ticket: 'B-1' } });
  w.db.raw.prepare(`UPDATE steps SET output=? WHERE run='W-1#1'`).run(JSON.stringify({ until: { kind: 'ticket', ticket: 'B-1' } }));
  w.db.upsertTicket({ id: 'N-1', source: 'local', title: 'No repo', job: 'build', intent: 'open' });
  w.wait({ wake: 'x', until: { kind: 'event', events: ['x'] } }, 'N-1#1', 'N-1');
  w.db.raw.prepare(`UPDATE steps SET output=? WHERE run='N-1#1'`).run(JSON.stringify({ wake: 'x', until: { kind: 'event', events: ['x'] } }));
  const { once } = typeWaits(w.db);
  assert.deepEqual(once, ['N-1#1']);
  assert.deepEqual(w.db.waitingStep('W-1#1').output.thing, { type: 'ticket', id: 'B-1' });
  assert.equal(w.db.waitingStep('N-1#1').output.until.kind, 'time', 'its step runs once');
});

test('stops --moot-waits adds each part: untyped, gone for an hour, unread for two hours, and a check that did not run', async () => {
  const w = world(), { db } = w;
  assert.deepEqual(mootParts(db), { untyped: 0, gone: 0, unread: 0, idle: 1 }, 'a check that never ran counts 1');
  await w.check({});
  assert.equal(mootCount(db), 0, 'no waiting runs and a check that ran: 0');
  // untyped: a stored wait that names no thing
  w.wait({ until: { kind: 'ticket', ticket: 'B-1' } });
  db.raw.prepare(`UPDATE steps SET output=? WHERE run='W-1#1'`).run(JSON.stringify({ until: { kind: 'ticket', ticket: 'B-1' } }));
  assert.equal(mootParts(db).untyped, 1);
  db.raw.prepare(`UPDATE steps SET output=? WHERE run='W-1#1'`).run(JSON.stringify({ thing: { type: 'ticket', id: 'B-1' }, until: far(db) }));
  assert.equal(mootCount(db), 0);
  // unread: a thing with no successful read for more than 2 hours
  w.add(2 * HOUR + 1);
  assert.deepEqual(mootParts(db), { untyped: 0, gone: 0, unread: 1, idle: 1 }, 'no read and no check in two hours');
  await w.check({});
  assert.deepEqual(mootParts(db), { untyped: 0, gone: 0, unread: 0, idle: 0 });
  // gone for more than 1 hour: found gone, the wait did not end
  db.kv('moot:read:W-1#1', JSON.stringify({ sig: JSON.stringify({ type: 'ticket', id: 'B-1' }), at: db.waitingStep('W-1#1').at, ok: db.now(), tried: db.now(), gone: db.now() - HOUR - 1 }));
  assert.equal(mootParts(db).gone, 1);
});

test('the controller reads the waits on each tick: a gone repository ends the run and asks once; a failing read keeps the wait', async () => {
  const { createController } = await import('../src/controller.mjs');
  const { local } = await import('../adapters/tracker/local.mjs');
  const w = world(), { db } = w;
  let reply = Object.assign(new Error('HTTP 502'), { status: 502 });
  const github = { archived: async () => { if (reply instanceof Error) throw reply; return reply; } };
  const ctl = createController(db, { lanes: [{ id: 'main', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: BUILD }, code: {}, adapters: { tracker: local({ db }), github }, policy: {} });
  w.wait({ thing: { type: 'repository', repo: 'app' }, archived: { n: 1 }, until: { kind: 'event', events: ['repo.unarchived'], recheck: false } });
  await ctl.tick();
  assert.equal(db.run('W-1#1').state, 'waiting', 'a read that fails (HTTP 502) is not gone');
  assert.ok(readOf(db, 'W-1#1').tried > 0 && readOf(db, 'W-1#1').ok === null);
  reply = Object.assign(new Error('HTTP 404: Not Found'), { status: 404 });
  w.add(HOUR + 1);
  await ctl.tick();
  assert.equal(db.run('W-1#1').state, 'cancelled');
  assert.equal(db.run('W-1#1').withdrawn_by, 'norepo');
  const q = db.openQuestion('W-1');
  assert.ok(q, 'the card shows a question');
  const asked = db.entries('W-1', 'question')[0].body;
  assert.equal(asked.need.kind, 'ticket');
  assert.match(asked.text, /repository app/);
  await ctl.tick();
  assert.equal(db.entries('W-1', 'question').length, 1, 'one question');
  assert.ok(Number(db.kv(CHECK_KEY)) > 0);
});
