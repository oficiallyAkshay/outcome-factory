// A ticket a person parked while it was in progress is not asked about for a day; then the question quotes the newest comment written
// since the move and suggests leaving it parked. A ticket the engine parked (filed in Backlog, never started) is asked about as before.
import test from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { unstick } from '../src/unstick.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { holdReason } from '../src/router.mjs';
import { createController } from '../src/controller.mjs';
import { markHandPark, handParked, HAND_QUIET_MS } from '../src/hand-park.mjs';

const L = layoutOf([{ id: 'oss', slots: 3, mode: 'live' }], 3, []);
const rules = { repos: ['web'] };
const clock = () => { let t = 1_000_000; const f = () => t; f.jump = ms => (t += ms); return f; };

// Outcome O with two build tickets: O-1 was started and is then parked, O-2 waits on it.
function board() {
  const now = clock(), db = open(':memory:', { now });
  const row = (id, parent, extra = {}) => db.upsertTicket({ id, parent, source: 'local', title: id, job: 'build', repo: 'web', blockers: [], labels: parent ? [] : ['stream:oss'], ...extra });
  row('O', null, { job: 'review' });
  row('O-1', 'O');
  row('O-2', 'O', { blockers: ['O-1'] });
  db.startRun({ id: 'r1', ticket: 'O-1', job: 'build' });
  db.moveRun('r1', ['running', 'claimed', 'queued', 'waiting'], 'cancelled', { reason: 'withdrawn' });
  return { db, now };
}
// A person's move in the tracker, as the controller applies it.
const park = db => { const before = db.ticket('O-1'); db.upsertTicket({ id: 'O-1', source: 'local', intent: 'held' }); markHandPark(db, 'O-1', before); };

test('a started ticket a person parks asks nothing for 24 hours', async () => {
  const { db, now } = board();
  park(db);
  assert.equal(handParked(db, db.ticket('O-1')), now());
  await unstick(db, L, {}, rules);
  assert.equal(db.openQuestion('O'), null, 'not asked right after the move');
  now.jump(HAND_QUIET_MS - 60_000);
  await unstick(db, L, {}, rules);
  assert.equal(db.openQuestion('O'), null, 'not asked within the day');
});

test('after the day, the question quotes the comment written since the move and suggests leaving it parked', async () => {
  const { db, now } = board();
  db.addEntry({ ticket: 'O-1', kind: 'note', key: 'n:O-1:old', body: { text: 'an older comment', read: null } });
  now.jump(1000);
  park(db);
  now.jump(1000);
  db.addEntry({ ticket: 'O-1', kind: 'note', key: 'n:O-1:new', body: { text: 'A session finishes this by hand.', read: null } });
  now.jump(HAND_QUIET_MS);
  await unstick(db, L, {}, rules);
  const q = db.openQuestion('O');
  assert.ok(q, 'asked once the day is over');
  assert.match(q.body.body, /O-1: O-1 \(parked by hand\)\n {2}Comment since: "A session finishes this by hand\."/);
  assert.doesNotMatch(q.body.body, /older comment/);
  assert.equal(q.body.suggestion, 'Leave them parked');
});

test('the newest comment comes from the tracker when it can read one', async () => {
  const { db, now } = board();
  db.raw.prepare("UPDATE tickets SET source='linear'").run();
  const at = now();
  const before = db.ticket('O-1'); db.upsertTicket({ id: 'O-1', source: 'linear', intent: 'held' }); markHandPark(db, 'O-1', before);
  now.jump(HAND_QUIET_MS);
  const asked = [];
  const tracker = { name: 'linear', lastComment: async (id, since) => { asked.push([id, since]); return { text: 'Kept for a hand session.', at: since + 1 }; } };
  await unstick(db, L, { tracker }, rules);
  assert.deepEqual(asked, [['O-1', at]]);
  assert.match(db.openQuestion('O').body.body, /Comment since: "Kept for a hand session\."/);
});

test('a ticket the engine parked (never started) is asked about at once with Do them now', async () => {
  const now = clock(), db = open(':memory:', { now });
  db.upsertTicket({ id: 'O', parent: null, source: 'local', title: 'O', job: 'review', repo: 'web', blockers: [], labels: ['stream:oss'] });
  db.upsertTicket({ id: 'O-1', parent: 'O', source: 'local', title: 'O-1', job: 'build', repo: 'web', blockers: [], intent: 'held' });
  markHandPark(db, 'O-1', undefined);
  assert.equal(handParked(db, db.ticket('O-1')), null);
  await unstick(db, L, {}, rules);
  const q = db.openQuestion('O');
  assert.ok(q);
  assert.equal(q.body.suggestion, 'Do them now');
  assert.doesNotMatch(q.body.body, /by hand/);
});

test('the outcome card says it waits for work held by hand; the mark goes when the ticket leaves the hold', () => {
  const { db } = board();
  park(db);
  assert.match(holdReason(db, db.ticket('O')).text, /waits for 2 open child tickets, 1 held by hand/);
  const before = db.ticket('O-1'); db.upsertTicket({ id: 'O-1', source: 'local', intent: 'open' }); markHandPark(db, 'O-1', before);
  assert.equal(db.kv('parked-by-hand:O-1'), null);
  assert.equal(holdReason(db, db.ticket('O')).text, 'waits for 2 open child tickets');
});

test('the controller marks a tracker move to Backlog of a started ticket', async () => {
  const { db } = board();
  const c = createController(db, { lanes: [{ id: 'oss', slots: 3, mode: 'live' }], slots: 3, runbooks: {} });
  db.addEvent({ key: 'park-1', source: 'local', type: 'ticket.upsert', ticket: 'O-1', payload: { id: 'O-1', intent: 'held' } });
  await c.tick(); await c.settle();
  assert.notEqual(handParked(db, db.ticket('O-1')), null);
  assert.equal(db.openQuestion('O'), null);
});

test('the Linear adapter gives the newest comment a person wrote since the move, never its own', async () => {
  const { linear, MARKER } = await import('../adapters/tracker/linear.mjs');
  const nodes = [{ body: 'before the move', createdAt: '2026-01-01T00:00:00Z' }, { body: 'first since', createdAt: '2026-01-02T00:00:00Z' },
    { body: 'newest since', createdAt: '2026-01-03T00:00:00Z' }, { body: `${MARKER} the engine's own`, createdAt: '2026-01-04T00:00:00Z' }];
  const fetchImpl = async () => new Response(JSON.stringify({ data: { issue: { comments: { nodes } } } }), { status: 200, headers: { 'x-ratelimit-requests-remaining': '1000' } });
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl });
  assert.deepEqual(await t.lastComment('T-1', Date.parse('2026-01-01T12:00:00Z')), { text: 'newest since', at: Date.parse('2026-01-03T00:00:00Z') });
  assert.equal(await t.lastComment('T-1', Date.parse('2026-01-05T00:00:00Z')), null);
});
