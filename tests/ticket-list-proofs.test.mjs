// GET /api/tickets gives each proof line what its card draws (state, reason, lock, newest check-ins, next check), the same as
// GET /api/tickets/:id, and both take the next check from the proof scheduler's own rule (src/proof-schedule.mjs nextCheckOf).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { scheduleProofs, checkEnded } from '../src/proof-schedule.mjs';
import { recheckOn } from '../src/proof-look.mjs';
import { proveLines } from '../src/proof-watch.mjs';
import { typedProof } from './fixtures/proof.mjs';
import { validate } from '../src/schema.mjs';
import { readFileSync } from 'node:fs';

const spec = JSON.parse(readFileSync(new URL('../docs/openapi.json', import.meta.url), 'utf8'));
// The errors of a value against an openapi component (its allOf parts each checked, as src/schema.mjs has no allOf).
const fits = (name, v) => (spec.components.schemas[name].allOf ?? [spec.components.schemas[name]]).flatMap(part => validate({ components: spec.components, ...part }, v));

const MIN = 60_000, T0 = Date.UTC(2026, 11, 21, 8, 0);
const HOURLY = typedProof({ trigger: { type: 'clock', every: 60, unit: 'minutes' }, target: { comparison: '>=', number: 50, unit: 'count' } });
const AFTER_UP = typedProof({ trigger: { type: 'event', event: 'proof-met', line: 'up' } });
const ON_MERGE = typedProof({ trigger: { type: 'event', event: 'pr-merged' } });
const ON_RUN = typedProof({ trigger: { type: 'event', event: 'run-ended' } });
const ON_RELEASE = typedProof({ trigger: { type: 'event', event: 'release-published' } });

async function serve(db, fn) {
  const srv = createApi(db).listen(0);
  await new Promise(r => srv.once('listening', r));
  const get = async path => (await fetch(`http://127.0.0.1:${srv.address().port}${path}`)).json();
  try { return await fn(get); } finally { srv.close(); }
}

// An open outcome with an hourly proof (line 1, "up"), a proof that waits for line 1's proof (line 2) and one that waits for a merge.
function board(clock) {
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 'local', title: 'goal', intent: 'open' });
  db.readLines('G', [{ text: 'The site stays up', key: 'up' }, { text: 'The feed follows', key: 'feed' }, { text: 'The fix ships', key: 'ships' }]);
  db.setTypedProof('G', 1, HOURLY);
  db.setTypedProof('G', 2, AFTER_UP);
  db.setTypedProof('G', 3, ON_MERGE);
  return db;
}

test('a proof on every 60 minutes, checked 20 minutes ago, is next checked 40 minutes from now, and a second read gives the same time', async () => {
  const clock = { now: T0 };
  const db = board(clock);
  scheduleProofs(db, T0); // the unlock
  clock.now = T0 + 60 * MIN;
  assert.deepEqual(scheduleProofs(db, clock.now).map(x => x.lines), [[1, 3]], 'due on the hour, with the merge line never read');
  await serve(db, async get => {
    assert.deepEqual((await get('/api/tickets/G')).lines[0].typedProof.next, { kind: 'running', at: T0 + 60 * MIN, phase: 'queued' }, 'a check that waits for its run says so');
  });
  checkEnded(db, 'G');
  clock.now = T0 + 80 * MIN; // checked 20 minutes ago
  await serve(db, async get => {
    const first = (await get('/api/tickets/G')).lines[0];
    assert.equal(first.nextCheck, clock.now + 40 * MIN, '40 minutes from now');
    assert.deepEqual(first.typedProof.next, { kind: 'clock', at: clock.now + 40 * MIN });
    clock.now += 7 * MIN;
    assert.equal((await get('/api/tickets/G')).lines[0].nextCheck, T0 + 120 * MIN, 'a later read gives the same time');
    assert.equal((await get('/api/tickets')).find(t => t.id === 'G').lines[0].nextCheck, T0 + 120 * MIN, 'and so does the list');
  });
  clock.now = T0 + 121 * MIN;
  await serve(db, async get => assert.deepEqual((await get('/api/tickets/G')).lines[0].typedProof.next, { kind: 'due', at: T0 + 120 * MIN }, 'a check that is due says so'));
});

test('an event proof gives the event it waits for, with the line it names', async () => {
  const clock = { now: T0 };
  const db = board(clock);
  await serve(db, async get => {
    const [, feed, ships] = (await get('/api/tickets/G')).lines;
    assert.deepEqual([feed.nextCheck, feed.typedProof.next], [null, { kind: 'event', at: null, event: 'proof-met', line: 'up' }]);
    assert.deepEqual(ships.typedProof.next, { kind: 'event', at: null, event: 'pr-merged' });
    const listed = (await get('/api/tickets')).find(t => t.id === 'G').lines;
    assert.deepEqual(listed.map(l => l.typedProof.next), [{ kind: 'clock', at: T0 + 60 * MIN }, feed.typedProof.next, ships.typedProof.next]);
  });
  db.upsertTicket({ id: 'B', source: 'local', parent: 'G', job: 'build', intent: 'open', title: 'Build the fix', line: 3 });
  await serve(db, async get => assert.equal((await get('/api/tickets/G')).lines[2].typedProof.next, null, 'a locked proof has no next check'));
});

test('a heard event, a recheck and a spent event make the next check due or daily, the same in the list; a closed outcome has none', async () => {
  const clock = { now: T0 };
  const db = board(clock);
  db.addCheckIns('G', 1, [{ value: 60, made: T0 }]);
  await proveLines(db, 'G');
  assert.deepEqual(scheduleProofs(db, T0).map(x => x.lines), [[2]], 'line 1 met: its proof-met event makes line 2 due');
  checkEnded(db, 'G');
  db.addEvent({ key: 'gh:merged:1', source: 'github', type: 'pr.merged', ticket: 'G', payload: { number: 1 } }, { handled: true });
  clock.now = T0 + 60 * MIN;
  await serve(db, async get => {
    const [up, feed, ships] = (await get('/api/tickets/G')).lines;
    assert.equal(up.typedProof.next, null, 'a met proof has no next check');
    assert.deepEqual(feed.typedProof.next, { kind: 'daily', at: T0 + 1440 * MIN, event: 'proof-met', line: 'up' }, 'an event that cannot come again: a day after the last check');
    assert.deepEqual(ships.typedProof.next, { kind: 'due', at: clock.now, event: 'pr-merged' }, 'a merge came after the last check');
    const listed = (await get('/api/tickets')).find(t => t.id === 'G').lines;
    assert.deepEqual(listed.map(l => l.typedProof.next), [up, feed, ships].map(l => l.typedProof.next));
  });
  recheckOn(db, 'G', db.lines('G')[1]);
  await serve(db, async get => assert.equal((await get('/api/tickets/G')).lines[1].typedProof.next.kind, 'due', 'a recheck is due'));
  db.upsertTicket({ id: 'G', source: 'local', title: 'goal', intent: 'closed' });
  await serve(db, async get => assert.deepEqual((await get('/api/tickets/G')).lines.map(l => l.typedProof.next), [null, null, null], 'a closed outcome is not checked'));
});

test('the list and the single-ticket read give the same state, reason, lock, check-ins and next check for each line; the list keeps the newest 7 check-ins', async () => {
  const clock = { now: T0 };
  const db = board(clock);
  scheduleProofs(db, T0);
  db.addCheckIns('G', 1, Array.from({ length: 9 }, (_, i) => ({ value: 45 + i, made: T0 + i * MIN })));
  db.addCheckIns('G', 2, [{ unread: true, reason: 'the page did not load', made: T0 + MIN }, { value: true, made: T0 + 2 * MIN }]);
  clock.now = T0 + 30 * MIN;
  await serve(db, async get => {
    const one = (await get('/api/tickets/G')).lines, listed = (await get('/api/tickets')).find(t => t.id === 'G').lines;
    assert.equal(one[0].typedProof.checkIns.length, 9);
    assert.deepEqual(listed[0].typedProof.checkIns, one[0].typedProof.checkIns.slice(-7), 'the newest 7, oldest first');
    assert.deepEqual(listed[1].typedProof.checkIns.map(c => [c.kind, c.reason ?? null]), [['unread', 'the page did not load'], ['value', null]]);
    for (const [a, b] of one.map((l, i) => [l, listed[i]])) {
      const card = l => ({ state: l.typedProof.state, reason: l.typedProof.reason, lock: l.typedProof.lock, next: l.typedProof.next, nextCheck: l.nextCheck });
      assert.deepEqual(card(b), card(a), `line ${a.line}`);
      if (a.typedProof.checkIns.length <= 7) assert.deepEqual(b.typedProof.checkIns, a.typedProof.checkIns, `line ${a.line}'s check-ins`);
    }
    assert.equal(one[0].typedProof.state, 'met', 'a check-in of 50 met the hourly proof');
    for (const l of listed) assert.deepEqual(fits('ListLine', l), [], `line ${l.line} of the list fits ListLine in openapi.json`);
    for (const l of [...one, ...listed]) assert.deepEqual(fits('TypedProofView', l.typedProof), [], `line ${l.line}'s typed proof fits TypedProofView`);
    for (const l of [...one, ...listed].filter(x => x.typedProof.next)) assert.deepEqual(fits('NextCheck', l.typedProof.next), []);
  });
});

test('the store reads for the list do not grow with the number of proof lines', async () => {
  const reads = async n => {
    const clock = { now: T0 }, raw = open(':memory:', { now: () => clock.now });
    raw.upsertTicket({ id: 'G', source: 'local', title: 'goal', intent: 'open' });
    raw.readLines('G', Array.from({ length: n }, (_, i) => ({ text: `Line ${i + 1}`, key: `l${i + 1}` })));
    for (let i = 1; i <= n; i++) {
      raw.setTypedProof('G', i, [HOURLY, ON_MERGE, ON_RUN, ON_RELEASE][i % 4]);
      raw.addCheckIns('G', i, [{ value: 1, made: T0 + i }]);
      raw.kv(`proofwhy:open:G:l${i}`, 'F'); // the proof check's own fix, known by its filing record
    }
    // The same three build tickets for any count of lines (an original one and the proof's own fix under line 1, one under line 4):
    // the gate reads the filing records once for the board, never once for each line.
    raw.upsertTicket({ id: 'B', source: 'local', parent: 'G', job: 'build', intent: 'open', title: 'Build', line: 1 });
    raw.upsertTicket({ id: 'F', source: 'local', parent: 'G', job: 'build', intent: 'open', title: 'Fix', line: 1 });
    raw.upsertTicket({ id: 'B4', source: 'local', parent: 'G', job: 'build', intent: 'open', title: 'Build four', line: 4 });
    scheduleProofs(raw, T0);
    let count = 0, on = false;
    const db = new Proxy(raw, { get: (o, k) => (typeof o[k] === 'function' ? (...a) => { if (on) count++; return o[k](...a); } : o[k]) });
    return serve(db, async get => {
      on = true;
      const list = await get('/api/tickets');
      on = false;
      assert.equal(list.find(t => t.id === 'G').lines.filter(l => l.typedProof?.checkIns.length === 1).length, n, 'every line carries its check-in');
      return count;
    });
  };
  const few = await reads(4), many = await reads(16);
  assert.ok(few > 0);
  assert.equal(many, few, `${few} store reads for 4 proof lines, ${many} for 16`);
});

test('the list keeps a check-in\'s items only on the newest check-in that has them; the single read sends all, and both send what the proof waits on', async () => {
  const clock = { now: T0 };
  const db = board(clock);
  const items = n => [{ name: `page ${n}`, ok: false, url: 'https://example.com/a' }];
  db.addCheckIns('G', 1, [{ value: 10, made: T0, items: items(1) }, { value: 10, made: T0 + MIN, items: items(2), itemsCut: 3 }, { unread: true, reason: 'the page did not load', made: T0 + 2 * MIN }]);
  clock.now = T0 + 30 * MIN;
  await serve(db, async get => {
    const one = (await get('/api/tickets/G')).lines[0].typedProof, listed = (await get('/api/tickets')).find(t => t.id === 'G').lines[0].typedProof;
    assert.deepEqual(one.checkIns.map(c => c.items ?? null), [items(1), items(2), null]);
    assert.deepEqual(listed.checkIns.map(c => c.items ?? null), [null, items(2), null]);
    assert.deepEqual(listed.checkIns.map(c => c.itemsCut ?? null), [null, 3, null]);
    for (const view of [one, listed]) {
      assert.equal(view.waitsOn, 'target');
      assert.deepEqual(view.baseline, { value: 10, made: T0, beforeWork: true });
      assert.deepEqual([view.stalled, view.goalDate], [null, null]);
      assert.deepEqual(fits('TypedProofView', view), []);
    }
  });
});

test('a reading made after the first build ticket under the line was done is no baseline from before the work, and a date in the words is the goal date', async () => {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 'local', title: 'goal', intent: 'open' });
  db.readLines('G', [{ text: 'The site stays up by 2027-01-31', key: 'up' }, { text: 'The feed follows within 2 weeks', key: 'feed' }]);
  db.setTypedProof('G', 1, HOURLY);
  db.setTypedProof('G', 2, HOURLY);
  db.upsertTicket({ id: 'B', source: 'local', parent: 'G', job: 'build', intent: 'closed', title: 'Build', line: 1 });
  clock.now = db.ticket('B').updated + 60 * MIN;
  db.addCheckIns('G', 1, [{ value: 1, made: clock.now - MIN }, { value: 2, made: clock.now }]);
  await serve(db, async get => {
    for (const lines of [(await get('/api/tickets/G')).lines, (await get('/api/tickets')).find(t => t.id === 'G').lines]) {
      assert.equal(lines[0].typedProof.baseline.beforeWork, false);
      assert.deepEqual(lines.map(l => l.typedProof.goalDate), [Date.parse('2027-01-31T23:59:59.999Z'), T0 + 14 * 86_400_000]);
      assert.equal(lines[0].typedProof.state, 'waiting');
    }
  });
});

test('the value from before the work goes by when the ticket was done, and a date the owner moved is no longer the words\'', async () => {
  const DAY = 86_400_000, clock = { now: T0 }, db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 'local', title: 'goal', intent: 'open' });
  db.readLines('G', [{ text: 'Ten users within 3 days', key: 'users' }]);
  db.setTypedProof('G', 1, HOURLY);
  db.upsertTicket({ id: 'B', source: 'local', parent: 'G', job: 'build', intent: 'open', title: 'Build', line: 1 });
  clock.now = T0 + DAY;
  db.upsertTicket({ id: 'B', source: 'local', parent: 'G', job: 'build', intent: 'closed', title: 'Build', line: 1 });
  db.addCheckIns('G', 1, [{ value: 4, made: T0 + 2 * DAY }, { value: 5, made: T0 + 3 * DAY }]);
  clock.now = T0 + 5 * DAY;
  db.upsertTicket({ id: 'B', source: 'local', parent: 'G', job: 'build', intent: 'closed', title: 'Build, named again', line: 1 });
  await serve(db, async get => {
    const both = async () => [(await get('/api/tickets/G')).lines[0].typedProof, (await get('/api/tickets')).find(t => t.id === 'G').lines[0].typedProof];
    for (const p of await both()) assert.deepEqual([p.baseline.beforeWork, p.goalDate], [false, T0 + 3 * DAY], 'read after the ticket was done, whatever was written to it later');
    db.raw.exec(`UPDATE lines SET state='wait'`);
    db.watchLines('G', [1], { due: clock.now + 30 * DAY });
    db.addEntry({ ticket: 'G', kind: 'note', key: 'watched:G:1', body: { text: 'The owner answered Watch 30 more days for line 1.' } });
    for (const p of await both()) assert.equal(p.goalDate, null);
  });
});
