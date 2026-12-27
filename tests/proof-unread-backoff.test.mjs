// An unread proof backs off (src/proof-unread.mjs): each read waits twice the one before, up to a day; two reasons that differ only in a
// number are one cause; after the second time one fix ticket names the cause and the machine; a cleared cause makes the line due at once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { nextCheckOf, scheduleProofs } from '../src/proof-schedule.mjs';
import { unreadRun, backoffAt, ownReads, clearUnread, clearUnreadCommands, fileUnreadFix, causeOf } from '../src/proof-unread.mjs';

const MIN = 60_000, HOUR = 3_600_000, DAY = 24 * HOUR, T0 = Date.UTC(2026, 11, 23, 12);
const proof = { target: { comparison: '>=', number: 1, unit: 'count' }, window: null, trigger: { type: 'clock', every: 5, unit: 'minutes' },
  source: { type: 'command', command: 'echo 1', read: 'one number' }, readOn: 'engine Mac' };

function world() {
  const clock = { now: T0 }, db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'G', body: '## Done when\n- Cmd [cmd]' });
  db.setTypedProof('G', 1, proof);
  const l = () => db.lines('G')[0];
  const unread = (at, extra = {}) => db.addCheckIns('G', 1, [{ unread: true, reason: 'the checkout is behind', made: at, began: at, ...extra }]);
  return { db, clock, l, unread };
}

test('each next read of an unread proof waits twice as long, up to a day', () => {
  const { db, clock, l, unread } = world();
  let at = T0;
  const gaps = [];
  for (let i = 0; i < 12; i++) {
    unread(at, { code: 'checkout-behind' });
    clock.now = at;
    const next = nextCheckOf(db, 'G', l(), { locked: false, now: at }).at;
    gaps.push((next - at) / MIN);
    at = next;
  }
  assert.deepEqual(gaps.slice(0, 8), [10, 20, 40, 80, 160, 320, 640, 1280], 'a 5 minute clock doubles after each unread read');
  assert.ok(gaps.slice(8).every(g => g === 1440), 'and never waits past a day');
});

test('an edited proof is read on its own clock, not on the wait of the source it replaced', () => {
  const { db, clock, l, unread } = world();
  for (const m of [0, 10, 30, 70, 150]) unread(T0 + m * MIN, { code: 'checkout-behind' });
  clock.now = T0 + 150 * MIN;
  const next = () => (nextCheckOf(db, 'G', l(), { locked: false, now: clock.now }).at - clock.now) / MIN;
  assert.equal(next(), 160, 'five unread reads of one source wait 32 times the clock');
  db.setTypedProof('G', 1, { ...proof, source: { ...proof.source, command: 'echo 2' } });
  assert.ok(next() <= 5, 'the new source is read at its next clock time');
  clock.now += 5 * MIN;
  unread(clock.now, { code: 'checkout-behind' });
  assert.equal(next(), 10, 'its own first unread read waits twice the clock');
});

test('without the unread run the clock is the line\'s own', () => {
  const { db, l } = world();
  assert.equal(backoffAt(db.checkIns('G', 1), 5 * MIN), null);
  db.addCheckIns('G', 1, [{ value: 1, made: T0, began: T0 }]);
  assert.equal(backoffAt(db.checkIns('G', 1), 5 * MIN), null);
  assert.equal(l().line, 1);
});

test('two reasons that differ only in a number are one cause; a code is the cause, never the words', () => {
  const { db, unread } = world();
  unread(T0, { reason: 'the source could not be read: 3 of 85 commits behind' });
  unread(T0 + 10 * MIN, { reason: 'the source could not be read: 4 of 90 commits behind' });
  assert.equal(unreadRun(db.checkIns('G', 1)).n, 2);
  unread(T0 + 30 * MIN, { reason: 'words that differ', code: 'checkout-behind' });
  unread(T0 + 70 * MIN, { reason: 'other words', code: 'checkout-behind' });
  assert.equal(unreadRun(db.checkIns('G', 1)).n, 2, 'a coded cause differs from the uncoded one');
  assert.equal(causeOf({ reason: 'Run 12 failed' }), causeOf({ reason: 'Run 7 failed' }));
});

test('after the second unread read one fix ticket names the cause and the machine, also for a machine cause', async () => {
  const { db, clock, l, unread } = world();
  const filed = [], adapters = { tracker: { defaultJob: 'build' } };
  const seen = new Set();
  adapters.tracker.create = async t => { filed.push(t); return { id: `F-${filed.length}` }; };
  unread(T0, { code: 'script-missing' });
  clock.now = T0;
  assert.equal(await fileUnreadFix(db, adapters, 'G', l(), 'r1', 'engine Mac').catch(() => 'x'), null, 'one read files nothing');
  unread(T0 + 10 * MIN, { code: 'script-missing' });
  const id = await fileUnreadFix(db, adapters, 'G', l(), 'r2', 'engine Mac');
  assert.ok(id, 'the second read files a fix');
  const t = db.ticket(id);
  assert.match(`${t.title}\n${t.body ?? ''}`, /engine Mac/);
  assert.match(t.body ?? '', /script-missing/);
  assert.match(t.body ?? '', /machine/);
  unread(T0 + 30 * MIN, { code: 'script-missing' });
  assert.equal(await fileUnreadFix(db, adapters, 'G', l(), 'r3', 'engine Mac'), id, 'one open fix: the next read reuses it');
  assert.equal(db.children('G').filter(c => c.id !== 'G').length, 1);
  void seen;
});

test('when the cause clears the next read starts at once', () => {
  const { db, clock, l, unread } = world();
  for (const m of [0, 10, 30]) unread(T0 + m * MIN, { code: 'checkout-behind' });
  clock.now = T0 + 31 * MIN;
  const before = nextCheckOf(db, 'G', l(), { locked: false, now: clock.now });
  assert.equal(before.kind, 'clock', 'it waits while the cause stands');
  clearUnread(db, 'script-missing');
  assert.equal(nextCheckOf(db, 'G', l(), { locked: false, now: clock.now }).kind, 'clock', 'another cause clearing changes nothing');
  clearUnread(db, 'checkout-behind');
  assert.equal(nextCheckOf(db, 'G', l(), { locked: false, now: clock.now }).kind, 'due');
  assert.deepEqual(scheduleProofs(db, clock.now).map(d => d.lines), [[1]]);
});

test('clearUnread with no cause makes every unread line due at once, also one with an uncoded cause', () => {
  const { db, clock, l, unread } = world();
  for (const m of [0, 10, 30]) unread(T0 + m * MIN, { reason: 'the source could not be read: /bin/sh exited 1: IndentationError' });
  clock.now = T0 + 31 * MIN;
  assert.equal(nextCheckOf(db, 'G', l(), { locked: false, now: clock.now }).kind, 'clock', 'it waits while backing off');
  clearUnread(db);
  assert.equal(nextCheckOf(db, 'G', l(), { locked: false, now: clock.now }).kind, 'due');
});

test('a source that is pending files no fix ticket however often it is read, and still backs off', async () => {
  const { db, clock, l, unread } = world();
  const adapters = { tracker: { defaultJob: 'build', create: async () => { throw new Error('a pending source files nothing'); } } };
  for (const m of [0, 10, 30]) unread(T0 + m * MIN, { code: 'source-pending' });
  clock.now = T0 + 31 * MIN;
  assert.equal(await fileUnreadFix(db, adapters, 'G', l(), 'r3', 'engine Mac'), null);
  assert.equal(unreadRun(db.checkIns('G', 1)).n, 3);
});

test('a new engine copy reads again at once a command whose cause has no code, such as an indentation error', () => {
  const { db, clock, l, unread } = world();
  for (const m of [0, 10]) unread(T0 + m * MIN, { reason: 'the source could not be read: /bin/sh exited 1: IndentationError: expected an indented block after \'for\' statement on line 15' });
  clock.now = T0 + 11 * MIN;
  assert.equal(nextCheckOf(db, 'G', l(), { locked: false, now: clock.now }).kind, 'clock', 'it waits before the new copy');
  clearUnreadCommands(db);
  assert.equal(nextCheckOf(db, 'G', l(), { locked: false, now: clock.now }).kind, 'due');
});

test('an old unread read with no code and a pending reason is the cause source-pending and files no fix ticket', async () => {
  const { db, clock, l, unread } = world();
  const adapters = { tracker: { defaultJob: 'build', create: async () => { throw new Error('a pending source files nothing'); } } };
  for (const m of [0, 10]) unread(T0 + m * MIN, { reason: 'the source could not be read: /bin/sh exited 1: only 0 of 214 things left alone have a size yet' });
  clock.now = T0 + 11 * MIN;
  assert.equal(unreadRun(db.checkIns('G', 1)).cause, 'source-pending');
  assert.equal(await fileUnreadFix(db, adapters, 'G', l(), 'r3', 'engine Mac'), null);
});

test('a changed interval makes a backed-off check due at once and starts its wait again', () => {
  const { db, clock, l, unread } = world();
  for (const m of [0, 10, 30, 70, 150, 310, 630, 1270]) unread(T0 + m * MIN, { code: 'checkout-behind' });
  clock.now = T0 + 1270 * MIN + 1000;
  const next = () => nextCheckOf(db, 'G', l(), { locked: false, now: clock.now });
  assert.ok(next().at - clock.now > 12 * HOUR, 'the next read stands a day away');
  db.setTypedProof('G', 1, { ...proof, trigger: { type: 'clock', every: 1, unit: 'minutes' } });
  const n = next();
  assert.equal(n.kind, 'due', 'the new interval makes it due at once');
  clock.now += MIN;
  unread(clock.now, { code: 'checkout-behind' });
  assert.equal((backoffAt(ownReads(l(), db.checkIns('G', 1)), MIN) - clock.now) / MIN, 2, 'its wait starts again from the new interval');
});

test('the next check of a backed-off line says why it is later than its interval', () => {
  const { db, clock, l, unread } = world();
  clock.now = T0;
  assert.equal(nextCheckOf(db, 'G', l(), { locked: false, now: T0 }).backoff, undefined);
  unread(T0, { code: 'checkout-behind' });
  const n = nextCheckOf(db, 'G', l(), { locked: false, now: T0 });
  assert.match(n.backoff, /Backed off: unread 1 times in a row \(checkout-behind\).*twice as long/);
});

// A pending measurement ("only N of M yet") that rises keeps waiting; one that stops rising files the one fix.
test('a pending measurement whose share stops rising files one fix; one that rises files none', async () => {
  const pending = n => ({ reason: `the source could not be read: only ${n} of 90 things have a size yet` });
  const run = async counts => {
    const { db, clock, l, unread } = world();
    const filed = [], adapters = { tracker: { defaultJob: 'build', create: async t => { filed.push(t); return { id: `F-${filed.length}` }; } } };
    let id = null;
    counts.forEach((n, i) => unread(T0 + i * 10 * MIN, pending(n)));
    clock.now = T0 + counts.length * 10 * MIN;
    id = await fileUnreadFix(db, adapters, 'G', l(), 'r1', 'engine Mac');
    return { id, filed };
  };
  assert.equal((await run([10, 20, 30, 40, 50])).id, null, 'a share that rises each read files nothing');
  assert.equal((await run([10, 20, 30])).id, null, 'too few reads to call it stopped');
  const stalled = await run([10, 20, 20, 20, 20]);
  assert.ok(stalled.id, 'a share that did not rise over four reads in a row files a fix');
  assert.equal(stalled.filed.length, 1);
});
