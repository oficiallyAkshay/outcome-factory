import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { landStale, readiness } from '../src/stale-prs.mjs';

const H = 3600_000, NOW = 100 * H;
const CLEAN = { state: 'open', head: 'aaa', checks: { failing: [], pending: [] } };
const RED = { state: 'open', head: 'bbb', checks: { failing: ['gate'], pending: [] } };
const DIRTY = { state: 'open', head: 'ccc', conflicting: true, checks: { failing: [], pending: [] } };
const hub = (prs, reads) => ({ merged: [], async openPrsAged() { return prs; }, async pr(n) { return reads[n]; }, async mergePr(n, head) { this.merged.push([n, head]); } });
const board = () => {
  const db = open(':memory:');
  for (const id of ['T-1', 'T-2', 'T-3', 'T-4']) db.upsertTicket({ id, source: 'tracker', job: 'build', intent: 'open' });
  return db;
};
const old = { created: NOW - 2 * H };
const branches = { 1: 'of/T-1', 2: 'of/T-2', 3: 'of/T-3', 4: 'of/T-4' };
const pr = (number, extra = old) => ({ number, head: branches[number], ...extra });
const pass = (db, g) => landStale(db, [g], { now: () => NOW });

test('a green and clean pull request open for an hour with no run on its ticket is merged at its head', async () => {
  const db = board(), g = hub([pr(1)], { 1: CLEAN });
  await pass(db, g);
  assert.deepEqual(g.merged, [[1, 'aaa']]);
  assert.match(db.entries('T-1', 'finding').at(-1).body.error, /merged pull request 1/);
  assert.deepEqual(db.pendingEvents(), []);
});

test('a red or conflicting pull request open for an hour with no run starts its ticket again, once an hour', async () => {
  const db = board(), g = hub([pr(2), pr(3)], { 2: RED, 3: DIRTY });
  await pass(db, g);
  await pass(db, g);
  assert.deepEqual(g.merged, []);
  assert.deepEqual(db.pendingEvents().map(e => [e.type, e.ticket]).sort(), [['restart', 'T-2'], ['restart', 'T-3']]);
});

test('a young pull request, one with a live run, one whose run ended lately and one still checking are left alone', async () => {
  const db = board();
  db.startRun({ id: 'r1', ticket: 'T-1', job: 'build' });
  db.startRun({ id: 'r2', ticket: 'T-2', job: 'build' }); db.moveRun('r2', ['running'], 'failed');
  const g = hub([pr(1), pr(2), pr(3, { created: NOW - 5 * 60_000 }), pr(4)], { 1: CLEAN, 2: CLEAN, 3: CLEAN, 4: { ...CLEAN, checks: { failing: [], pending: ['gate'] } } });
  await landStale(db, [g], { now: () => NOW });
  assert.deepEqual(g.merged, []);
  assert.deepEqual(db.pendingEvents(), []);
});

test('readiness: unsettled, pending and missing checks are no answer', () => {
  assert.equal(readiness({ state: 'open', unknown: true, checks: {} }), null);
  assert.equal(readiness({ state: 'open', checks: { pending: ['gate'] } }), null);
  assert.equal(readiness({ state: 'open', behind: true, checks: {} }), 'dirty');
  assert.equal(readiness({ state: 'merged' }), null);
});
