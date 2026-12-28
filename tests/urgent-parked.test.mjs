// An Urgent mark counts only on a ticket that is not held in Backlog and whose work stream is on (src/router.mjs urgentCounts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.mjs';
import { plan, board, urgentCounts, inMode, startOrder } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';

const clock = (start = 1000) => { let t = start; return () => ++t; };
const ids = picks => picks.map(p => `${p.ticket.id}@${p.lane}`);
const goal = (db, id, o = {}) => db.upsertTicket({ id, source: 'test', job: 'review', intent: 'open', ...o });
const kid = (db, id, parent, o = {}) => db.upsertTicket({ id, source: 'test', job: 'build', parent, outcome: parent, ...o });
const lanes = mode => layoutOf([{ id: 'main', slots: 3, rank: 0 }, { id: 'side', slots: 3, rank: 0, ...(mode ? { mode } : {}) }], 3);
const world = () => {
  const db = open(':memory:', { now: clock() });
  goal(db, 'M-1', { labels: ['stream:main'] }); kid(db, 'M-2', 'M-1');
  goal(db, 'M-3', { labels: ['stream:main'] }); kid(db, 'M-4', 'M-3');
  goal(db, 'S-1', { labels: ['stream:side'] }); kid(db, 'S-2', 'S-1', { priority: 1 });
  return db;
};

test('an-urgent-ticket-in-a-stream-that-is-off-never-starts-with-every-slot-free', () => {
  assert.deepEqual(ids(plan(world(), inMode(lanes('off'), 'live'))).filter(x => x.endsWith('@side')), []);
  assert.ok(ids(plan(world(), inMode(lanes(), 'live'))).includes('S-2@side'), 'the same ticket starts when its stream is on');
});

test('an-urgent-ticket-held-in-backlog-never-starts', () => {
  const db = open(':memory:', { now: clock() });
  goal(db, 'H-1'); kid(db, 'H-2', 'H-1', { priority: 1, intent: 'held' });
  assert.deepEqual(ids(plan(db, layoutOf([{ id: 'all', catchAll: true, slots: 2 }], 0, []))), []);
});

test('the-blockers-of-an-urgent-ticket-in-a-stream-that-is-off-do-not-rank-urgent', () => {
  const build = mode => {
    const db = open(':memory:', { now: clock() });
    const L = layoutOf([{ id: 'main', slots: 1, rank: 0 }, { id: 'side', slots: 1, rank: 0, ...(mode ? { mode } : {}) }], 1);
    goal(db, 'A-1', { labels: ['stream:main'] }); kid(db, 'A-2', 'A-1');
    goal(db, 'B-1', { labels: ['stream:main'] }); kid(db, 'B-2', 'B-1', { rank: 0 });
    goal(db, 'S-1', { labels: ['stream:side'] }); kid(db, 'S-2', 'S-1', { priority: 1, blockers: ['B-2'] });
    return plan(db, inMode(L, 'live'));
  };
  assert.deepEqual(ids(build('off')), ['A-2@main'], 'the blocker keeps its place behind the first outcome');
  assert.deepEqual(ids(build()), ['B-2@main'], 'with the stream on the blocker goes first');
});

test('the-throughput-forecast-reads-the-same-rule', () => {
  const db = world(), L = lanes('off'), B = board(db, L, db.tickets());
  assert.equal(urgentCounts(B, L, db.ticket('S-2')), false);
  assert.equal(urgentCounts(B, L, db.ticket('S-2'), true), true, 'a run that goes on keeps its rank');
  assert.equal(urgentCounts(B, lanes(), db.ticket('S-2')), true);
  assert.equal(urgentCounts(B, L, db.ticket('M-2')), false, 'not Urgent at all');
  const src = readFileSync(new URL('../src/api.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /urgentCounts|const turn =/, 'the forecast builds no order of its own');
  assert.match(src, /startOrder\(db, L\)/);
});

test('the-forecast-order-equals-the-schedulers', () => {
  const db = world(), L = inMode(lanes(), 'live'), before = startOrder(db, L);
  const open = db.tickets().filter(t => t.job === 'build');
  const forecast = [...open].sort(before).map(t => t.id);
  assert.equal(forecast[0], 'S-2', 'the urgent ticket goes first');
  assert.deepEqual(forecast.slice(1), ['M-2', 'M-4'], 'then the outcomes in their turn');
  assert.equal(ids(plan(db, L))[0], `${forecast[0]}@side`, 'the start plan picks the same first ticket');
});

test('turning-the-stream-on-makes-the-mark-count-again', () => {
  const db = world();
  assert.deepEqual(ids(plan(db, inMode(lanes('off'), 'live'))).filter(x => x.endsWith('@side')), []);
  assert.equal(ids(plan(db, inMode(lanes(), 'live')))[0], 'S-2@side', 'it ranks first once the stream is on');
  const db2 = open(':memory:', { now: clock() });
  goal(db2, 'H-1'); kid(db2, 'H-2', 'H-1', { priority: 1, intent: 'held' });
  db2.upsertTicket({ id: 'H-2', source: 'test', intent: 'open' });
  assert.deepEqual(ids(plan(db2, layoutOf([{ id: 'all', catchAll: true, slots: 2 }], 0, []))), ['H-2@all']);
});
