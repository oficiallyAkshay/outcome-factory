// GET /api/tickets gives each proof line what its card draws (state, reason, lock, newest check-ins, next check), the same as
// GET /api/tickets/:id, and both take the next check from the proof scheduler's own rule (src/proof-schedule.mjs nextCheckOf).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { scheduleProofs, checkEnded } from '../src/proof-schedule.mjs';
import { typedProof } from './fixtures/proof.mjs';

const MIN = 60_000, T0 = Date.UTC(2026, 11, 21, 8, 0);
const HOURLY = typedProof({ trigger: { type: 'clock', every: 60, unit: 'minutes' }, target: { comparison: '>=', number: 50, unit: 'count' } });
const AFTER_UP = typedProof({ trigger: { type: 'event', event: 'proof-met', line: 'up' } });
const ON_MERGE = typedProof({ trigger: { type: 'event', event: 'pr-merged' } });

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
  assert.deepEqual(scheduleProofs(db, clock.now).map(x => x.lines), [[1]], 'due on the hour');
  await serve(db, async get => {
    assert.deepEqual((await get('/api/tickets/G')).lines[0].typedProof.next, { kind: 'running', at: T0 + 60 * MIN }, 'a check that runs now says so');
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
  });
});

test('the store reads for the list do not grow with the number of proof lines', async () => {
  const reads = async n => {
    const clock = { now: T0 }, raw = open(':memory:', { now: () => clock.now });
    raw.upsertTicket({ id: 'G', source: 'local', title: 'goal', intent: 'open' });
    raw.readLines('G', Array.from({ length: n }, (_, i) => ({ text: `Line ${i + 1}`, key: `l${i + 1}` })));
    for (let i = 1; i <= n; i++) {
      raw.setTypedProof('G', i, i % 2 ? HOURLY : ON_MERGE);
      raw.addCheckIns('G', i, [{ value: 1, made: T0 + i }]);
    }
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
  const few = await reads(2), many = await reads(12);
  assert.ok(few > 0);
  assert.equal(many, few, `${few} store reads for 2 proof lines, ${many} for 12`);
});
