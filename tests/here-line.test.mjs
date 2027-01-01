// A waiting proof check or review gets its place in line: `hereLine` on the ticket row (src/here-wait.mjs, src/api.mjs).
import { typedProof } from './fixtures/proof.mjs';
import { GAP_WAIT } from '../src/gap-lines.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createController } from '../src/controller.mjs';
import { startOrder, saveHereQueue, hereLines, HERE_WAIT_MS } from '../src/here-wait.mjs';

const L = { lanes: [{ id: 'main', catchAll: true, slots: 2 }], pools: [], slots: 2 };
const put = (db, id, o = {}) => db.upsertTicket({ id, source: 'local', title: id, job: 'build', intent: 'open', blockers: [], ...o });
const serve = async (db, t) => {
  const srv = createApi(db, L).listen(0, '127.0.0.1');
  t.after(() => srv.close());
  await new Promise(r => srv.once('listening', r));
  return async p => (await fetch(`http://127.0.0.1:${srv.address().port}${p}`)).json();
};

test('the order is runs that go on, then reviews, then checks; a place counts one work stream; a review beats a check', () => {
  const list = startOrder({
    goOn: [{ id: 'G1', job: 'review', lane: 'a' }],
    checks: [{ id: 'C1', job: 'proof-check', lane: 'a' }, { id: 'C2', job: 'proof-check', lane: 'b' }, { id: 'G1', job: 'proof-check', lane: 'a' }],
    reviews: [{ id: 'R1', job: 'review', lane: 'a' }, { id: 'C2', job: 'review', lane: 'b' }],
  });
  assert.deepEqual(list.map(e => `${e.job}:${e.id}`), ['review:G1', 'review:R1', 'review:C2', 'proof-check:C1', 'proof-check:C2', 'proof-check:G1']);
  const db = open(':memory:', { now: () => 5000 });
  saveHereQueue(db, list);
  const lines = hereLines(db);
  assert.deepEqual(lines.get('G1'), { job: 'review', place: 1 });
  assert.deepEqual(lines.get('R1'), { job: 'review', place: 2 }, 'stream a: G1, then R1, before any check');
  assert.deepEqual(lines.get('C1'), { job: 'proof-check', place: 3 }, 'stream a: its check goes behind both reviews');
  assert.deepEqual(lines.get('C2'), { job: 'review', place: 1 }, 'stream b: its review first; the review is the one it shows');
  assert.equal(lines.get('nobody'), undefined);
});

test('a line older than two waits is gone', () => {
  let now = 5000;
  const db = open(':memory:', { now: () => now });
  saveHereQueue(db, [{ id: 'C1', job: 'proof-check', lane: 'a' }]);
  assert.ok(hereLines(db).has('C1'));
  now += 2 * HERE_WAIT_MS + 1;
  assert.equal(hereLines(db).size, 0);
});

test('the list and the ticket read carry hereLine only while something of the ticket waits, and follow the line at once', async t => {
  const db = open(':memory:');
  put(db, 'T-1'); put(db, 'T-2');
  const get = await serve(db, t);
  assert.ok(!('hereLine' in (await get('/api/tickets')).find(r => r.id === 'T-1')));
  saveHereQueue(db, [{ id: 'T-1', job: 'proof-check', lane: 'main' }, { id: 'T-2', job: 'review', lane: 'main' }]);
  const list = new Map((await get('/api/tickets')).map(r => [r.id, r]));
  assert.deepEqual(list.get('T-1').hereLine, { job: 'proof-check', place: 1 });
  assert.deepEqual(list.get('T-2').hereLine, { job: 'review', place: 2 });
  assert.deepEqual((await get('/api/tickets/T-2')).hereLine, { job: 'review', place: 2 });
  saveHereQueue(db, [{ id: 'T-2', job: 'review', lane: 'main' }]); // the check started
  const next = new Map((await get('/api/tickets')).map(r => [r.id, r]));
  assert.ok(!('hereLine' in next.get('T-1')));
  assert.deepEqual(next.get('T-2').hereLine, { job: 'review', place: 1 });
});

test('an open outcome carries nextReview in the list and its own read, and none while a stop sign holds it', async t => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O-1', source: 's', job: 'review', intent: 'open', repo: 'app', body: '## Done when\n- The jobs run' });
  db.upsertTicket({ id: 'O-2', source: 's', parent: 'O-1', job: 'build', intent: 'closed', line: 1, repo: 'app', title: 'Build it' });
  // The new line has its own proof (src/line-proof.mjs) and its one ticket is done: the review looks at the finished line next.
  const get = await serve(db, t), row = async () => (await get('/api/tickets')).find(r => r.id === 'O-1');
  assert.equal((await row()).nextReview?.why, 'finished');
  assert.deepEqual((await get('/api/tickets/O-1')).nextReview, (await row()).nextReview);
  assert.ok(!('nextReview' in (await get('/api/tickets')).find(r => r.id === 'O-2')), 'only an outcome has one');
  db.upsertTicket({ id: 'O-1', source: 's', signed: true });
  assert.equal((await row()).nextReview, null);
});

test('an old outcome held for a line with no proof has no nextReview, also with a line at wait', async t => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O-1', source: 's', job: 'review', intent: 'open', repo: 'app', created: 0, body: '## Done when\n- The jobs run' });
  db.upsertTicket({ id: 'O-2', source: 's', parent: 'O-1', job: 'build', intent: 'closed', line: 1, repo: 'app', title: 'Build it' });
  db.judgeLines('O-1', 'r', [{ line: 1, state: 'wait', value: '1', method: 'm', next: db.now() + 36e5, due: db.now() + 864e6 }]);
  const get = await serve(db, t), row = (await get('/api/tickets')).find(r => r.id === 'O-1');
  assert.match(row.explain, /needs refiling: line 1 has no proof/);
  assert.equal(row.nextReview, null, 'nothing runs for a held line, so no review time shows');
});

test('each line of an open outcome carries nextLook: its own look time, or null', async t => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O-1', source: 's', job: 'review', intent: 'open', repo: 'app', body: '## Done when\n- The jobs run [jobs-run]\n- The list loads [list-loads]' });
  db.setTypedProof('O-1', 1, typedProof());
  db.upsertTicket({ id: 'O-2', source: 's', parent: 'O-1', job: 'build', intent: 'open', line: 1, repo: 'app', title: 'Build it' });
  db.upsertTicket({ id: 'O-2', source: 's', intent: 'closed' });
  db.upsertTicket({ id: 'O-3', source: 's', parent: 'O-1', job: 'build', intent: 'open', line: 2, repo: 'app', title: 'Build more' });
  const get = await serve(db, t), at = async () => Object.fromEntries((await get('/api/tickets/O-1')).lines.map(l => [l.line, l.nextLook]));
  const first = (await at())[1];
  assert.ok(first >= db.now() - 5000 + GAP_WAIT - 60_000 && Number.isFinite(first), 'line 1: ten minutes after its own close');
  assert.equal((await at())[2], null, 'line 2 has an open ticket');
  assert.deepEqual((await get('/api/tickets')).find(r => r.id === 'O-1').lines.map(l => l.nextLook === null), [false, true]);
  assert.equal((await get('/api/tickets/O-1')).lines[0].nextLookWhy, null, 'a first look has no reason');
  db.upsertTicket({ id: 'O-1', source: 's', signed: true });
  assert.equal((await at())[1], null, 'none while the outcome is held');
  assert.equal((await get('/api/tickets/O-1')).lines[0].nextLookWhy, null, 'and no reason');
});

test('a tick writes the line: a review that waits for the one local slot, behind a build, shows its place', async t => {
  const db = open(':memory:');
  const REVIEW = { id: 'review', steps: [{ id: 'wait', kind: 'wait', until: 'never' }] }, BUILD = { id: 'build', steps: [{ id: 's', kind: 'code', run: 'hold' }] };
  put(db, 'B-1', { repo: 'x' }); put(db, 'O-1', { job: 'review', title: 'Outcome' });
  assert.ok(db.startRun({ id: 'B-1#1', ticket: 'B-1', job: 'build', lane: 'main', ttl: 60_000, runbook: BUILD }));
  const hold = new Promise(() => {});
  const ctl = createController(db, { lanes: [{ id: 'main', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: BUILD, review: REVIEW }, code: { hold: () => hold }, waits: { never: async () => false }, adapters: {} });
  await ctl.tick();
  const get = await serve(db, t);
  const row = (await get('/api/tickets')).find(r => r.id === 'O-1');
  assert.deepEqual(row.hereLine, { job: 'review', place: 1 });
  await ctl.shutdown({ grace: 0 });
});
