import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { landStale, readiness } from '../src/stale-prs.mjs';
import { storedPullCounts } from '../src/pull-counts.mjs';

const H = 3600_000, NOW = 100 * H;
const CLEAN = { state: 'open', head: 'aaa', checks: { failing: [], pending: [] } };
const RED = { state: 'open', head: 'bbb', checks: { failing: ['gate'], pending: [] } };
const DIRTY = { state: 'open', head: 'ccc', conflicting: true, checks: { failing: [], pending: [] } };
const hub = (prs, reads) => ({ merged: [], reran: [], closed: [], async closePr(n, c) { this.closed.push([n, c]); }, async rerunFailed(n) { this.reran.push(n); }, async openPrsAged() { return prs; }, async pr(n) { return reads[n]; }, async mergePr(n, head) { this.merged.push([n, head]); } });
const board = options => {
  const db = open(':memory:', options);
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

test('a pull request with only cancelled checks, open over 30 minutes with no run, gets its checks run again and no agent', async () => {
  const db = board(), CUT = { state: 'open', head: 'ddd', checks: { failing: ['scope', 'gate'], pending: [], cancelledAt: 1 } };
  const g = hub([pr(2, { created: NOW - 31 * 60_000 })], { 2: CUT });
  await pass(db, g);
  await pass(db, g);
  assert.deepEqual(g.reran, [2]);
  assert.deepEqual(db.pendingEvents(), []);
});

test('a cancelled pull request that also conflicts goes back to an agent', async () => {
  const db = board(), g = hub([pr(3)], { 3: { ...DIRTY, checks: { failing: ['gate'], pending: [], cancelledAt: 1 } } });
  await pass(db, g);
  assert.deepEqual(g.reran, []);
  assert.deepEqual(db.pendingEvents().map(e => e.ticket), ['T-3']);
});

test('a failed pull request is answered after 30 minutes, not an hour', async () => {
  const db = board(), g = hub([pr(2, { created: NOW - 35 * 60_000 })], { 2: RED });
  await pass(db, g);
  assert.deepEqual(db.pendingEvents().map(e => e.ticket), ['T-2']);
});

const orphan = (number, extra = old) => ({ number, head: `of/none-${number}`, ...extra });
const CUT = { state: 'open', head: 'ddd', checks: { failing: ['gate'], pending: [], cancelledAt: 1 } };

test('a stalled pull request with no ticket: cancelled checks run again once a window, failed or conflicting is closed with a reason', async () => {
  const db = board(), g = hub([orphan(7), orphan(8), orphan(9)], { 7: CUT, 8: RED, 9: DIRTY });
  await pass(db, g);
  await pass(db, g);
  assert.deepEqual(g.reran, [7]);
  assert.deepEqual(g.closed.map(c => c[0]), [8, 9]);
  assert.match(g.closed[0][1], /no ticket/);
  assert.match(g.closed[0][1], /failed checks/);
  assert.match(g.closed[1][1], /conflict/);
  assert.deepEqual(db.pendingEvents(), []);
  assert.ok(db.alarms().some(a => /pull request 8/.test(a.text ?? '')));
});

test('a stalled draft or rule-blocked pull request is closed with a reason and its ticket starts again for a new pull request', async () => {
  const db = board(), g = hub([pr(1), pr(2), pr(3)], { 1: { ...CLEAN, refused: true }, 2: { ...CLEAN, unknown: true }, 3: CLEAN });
  await pass(db, g);
  await pass(db, g);
  assert.deepEqual(g.closed.map(c => c[0]), [1, 2]);
  assert.match(g.closed[0][1], /draft or blocked by a rule/);
  const ev = db.pendingEvents().filter(e => e.type === 'restart');
  assert.deepEqual(ev.map(e => e.ticket).sort(), ['T-1', 'T-2']);
  assert.match(ev[0].payload.note, /new pull request for the same branch/);
});

test('a ticket restarted twice on the same head and still not ready has its pull request closed and its ticket started again', async () => {
  const db = board(), g = hub([pr(2)], { 2: RED });
  let t = NOW;
  for (let i = 0; i < 3; i++) { await landStale(db, [g], { now: () => t }); t += 31 * 60_000; }
  assert.equal(g.closed.length, 1);
  assert.match(g.closed[0][1], /twice/);
  assert.equal(db.entries('T-2', 'finding').filter(e => e.key.startsWith('stale:restart:2:bbb:')).length, 2);
  assert.match(db.entries('T-2', 'finding').at(-1).body.error, /is closed/);
  assert.ok(db.pendingEvents().length >= 1);
});

test('a pull request that waits for the owner look is left alone when unsaveable, restarted twice or in conflict', async () => {
  const db = board();
  for (const id of ['T-5', 'T-6']) db.upsertTicket({ id, source: 'tracker', job: 'build', intent: 'open', roles: ['owner-review'] });
  const g = hub([{ number: 5, head: 'of/T-5', ...old }, { number: 6, head: 'of/T-6', ...old }], { 5: { ...CLEAN, refused: true }, 6: DIRTY });
  let t = NOW;
  for (let i = 0; i < 4; i++) { await landStale(db, [g], { now: () => t }); t += 31 * 60_000; }
  assert.deepEqual(g.closed, []);
  assert.deepEqual(db.pendingEvents().filter(e => e.ticket === 'T-5'), []);
});

test('checks cancelled again after two reruns on the same head (an abandoned Mac job) put the agent back on the pull request and say why', async () => {
  const db = board(), CUT = { state: 'open', head: 'eee', checks: { failing: ['ci'], pending: [], cancelledAt: 1 } };
  const g = hub([pr(2, { created: NOW - 31 * 60_000 })], { 2: CUT });
  let t = NOW;
  for (let i = 0; i < 3; i++) { await landStale(db, [g], { now: () => t }); t += 31 * 60_000; }
  assert.deepEqual(g.reran, [2, 2]);
  const events = db.pendingEvents();
  assert.deepEqual(events.map(e => [e.type, e.ticket]), [['restart', 'T-2']]);
  assert.match(events[0].payload.note, /cancelled again after 2 reruns/);
  assert.match(db.entries('T-2', 'finding').at(-1).body.error, /after 2 reruns on this head: the ticket starts again/);
});

test('a run that waited over 30 minutes for checks that GitHub shows ended is woken once per head and window; still-running checks wake nothing', async () => {
  const db = board(), g = hub([pr(1), pr(2), pr(3)], { 1: RED, 2: { ...CLEAN, checks: { failing: [], pending: ['gate'] } }, 3: CLEAN });
  for (const [id, r] of [['T-1', 'w1'], ['T-2', 'w2'], ['T-3', 'w3']]) { db.startRun({ id: r, ticket: id, job: 'build' }); db.meta(`landwait:${r}`, JSON.stringify({ began: NOW - 2 * H, since: NOW - 2 * H, next: null })); }
  db.meta('landwait:w3', JSON.stringify({ began: NOW - 5 * 60_000, since: NOW, next: null }));
  await pass(db, g);
  await pass(db, g);
  const ev = db.pendingEvents().filter(e => e.type === 'check.finished');
  assert.deepEqual(ev.map(e => [e.ticket, e.payload.sha, e.payload.conclusion]), [['T-1', 'bbb', 'failure']]);
  assert.deepEqual(g.merged, []);
});

const MISSING = { state: 'open', head: 'eee', checks: { failing: [], pending: [], missing: ['ci'] } };

test('readiness: a required check still missing after the wait reads dirty, unless a check still runs', () => {
  assert.equal(readiness({ state: 'open', checks: { missing: ['ci'] } }), null);
  assert.equal(readiness({ state: 'open', checks: { missing: ['ci'] } }, { aged: true }), 'dirty');
  assert.equal(readiness({ state: 'open', checks: { missing: ['ci'], pending: ['gate'] } }, { aged: true }), null);
});

test('a pull request whose required check never reports starts its ticket again, then is closed after two restarts on the same head', async () => {
  const db = board(), g = hub([pr(2)], { 2: MISSING });
  await pass(db, g);
  assert.deepEqual(db.pendingEvents().map(e => [e.type, e.ticket]), [['restart', 'T-2']]);
  const k = n => db.addEntry({ ticket: 'T-2', kind: 'finding', body: { error: 'x' }, key: `stale:restart:2:eee:${n}` });
  k(1); k(2);
  await pass(db, g);
  assert.equal(g.closed.length, 1);
  assert.match(g.closed[0][1], /restarted twice/);
});

test('the pull request of a stopped ticket is closed with the reason and no restart is stored', async () => {
  const db = board(), g = hub([pr(2)], { 2: MISSING });
  db.upsertTicket({ id: 'T-2', source: 'tracker', job: 'build', intent: 'cancelled' });
  db.refreshStage('T-2');
  assert.equal(db.ticket('T-2').stage, 'stopped');
  await pass(db, g);
  assert.equal(g.closed.length, 1);
  assert.match(g.closed[0][1], /stopped/);
  assert.deepEqual(db.pendingEvents(), []);
  assert.match(db.entries('T-2', 'finding').at(-1).body.error, /pull request 2 is closed/);
});

test('a red pull request of a done ticket is closed and no restart is sent', async () => {
  const db = board(), g = hub([pr(2)], { 2: RED });
  db.setIntent('T-2', 'closed');
  await pass(db, g);
  await pass(db, g);
  assert.deepEqual(db.pendingEvents(), []);
  assert.equal(g.closed[0]?.[0], 2);
});

test('after a pass the pull requests opened, merged and open are stored, each once', async () => {
  const db = board();
  db.startRun({ id: 'r1', ticket: 'T-1', job: 'build' });
  db.setPr('r1', 1);
  db.kv('pull:o/a#1', JSON.stringify({ ticket: 'T-1', repo: 'o/a', branch: 'of/T-1', number: 1 }));
  db.kv('pull:o/a#2', JSON.stringify({ ticket: 'T-2', repo: 'o/a', branch: 'of/T-2', number: 2 }));
  // GitHub's event and the engine's own tell of one merge; a person's pull request is not the engine's.
  db.addEvent({ key: 'g1', source: 'github', type: 'pr.merged', ticket: 'T-1', payload: { repo: 'o/a', number: 1, branch: 'of/T-1' } });
  db.addEvent({ key: 'e1', source: 'engine', type: 'pr.merged', ticket: 'T-1', payload: { number: 1 } });
  db.addEvent({ key: 'g9', source: 'github', type: 'pr.merged', ticket: 'T-3', payload: { repo: 'o/a', number: 9, branch: 'fix' } });
  const a = { ...hub([{ number: 2, head: 'of/T-2', created: NOW }], {}), slug: 'o/a' };
  const b = { ...hub([], {}), slug: 'o/b' };
  assert.equal(storedPullCounts(db), null, 'no pass yet: unknown');
  await landStale(db, [a, b], { now: () => NOW });
  assert.deepEqual(storedPullCounts(db), { opened: 2, merged: 1, open: 1 });
  const unread = { slug: 'o/c' };
  unread.openPrsAged = async () => { throw Object.assign(new Error('Resource not accessible'), { status: 403 }); };
  await landStale(db, [a, unread], { now: () => NOW });
  assert.deepEqual(storedPullCounts(db), { opened: 2, merged: 1 }, 'a repository never read leaves open unknown');
  const lost = { slug: 'o/b', openPrsAged: unread.openPrsAged };
  await landStale(db, [a, lost], { now: () => NOW });
  assert.deepEqual(storedPullCounts(db), { opened: 2, merged: 1 }, 'a repository read before and refused now leaves open unknown');
});

test('a done run counts as merged only from before the first merge the engine recorded, and no count goes down', async () => {
  let at = 10 * H;
  const db = board({ now: () => at });
  const ran = (id, number) => { db.startRun({ id, ticket: id, job: 'build' }); db.setPr(id, number); db.moveRun(id, ['running'], 'done'); };
  ran('T-1', 1);
  at = 20 * H;
  db.addEvent({ key: 'e2', source: 'engine', type: 'pr.merged', ticket: 'T-2', payload: { number: 2 } });
  at = 30 * H;
  ran('T-3', 3); // its pull request was closed unmerged: the run is done and no merge was recorded
  const a = { ...hub([], {}), slug: 'o/a' };
  await landStale(db, [a], { now: () => NOW });
  assert.deepEqual(storedPullCounts(db), { opened: 3, merged: 2, open: 0 });
  db.setPr('T-3', null); // the run forgets its number (src/pr-home.mjs)
  await landStale(db, [a], { now: () => NOW + 2 * H });
  assert.deepEqual(storedPullCounts(db), { opened: 3, merged: 2, open: 0 });
});
