// A ticket filed for work a build left undone waits for that build's ticket (src/build-findings.mjs fileUndone), a chain's third
// leftover is folded into the newest open one, and the update links the leftovers already on the board (src/undone-blockers.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { fileUndone } from '../src/build-findings.mjs';
import { blockUnbuiltLeftovers } from '../src/undone-blockers.mjs';

function setup() {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O-1', source: 'test', title: 'Outcome', body: 'Goal\n\n## Done when\n- It works', job: 'review', intent: 'open' });
  const add = (id, title, extra = {}) => db.upsertTicket({ id, source: 'test', title, parent: 'O-1', job: 'build', intent: 'open', repo: 'desk', line: 1, ...extra });
  return { db, add, adapters: { tracker: local({ db }) } };
}
const part = p => [{ part: p, repo: 'desk' }];

test('a leftover has its source as blocker, so it starts only after the source is done', async () => {
  const { db, add, adapters } = setup();
  add('B-1', 'Build the desk');
  const [f] = await fileUndone(db, adapters, db.ticket('B-1'), part('the exporter progress'));
  const kid = db.ticket(f.id);
  assert.deepEqual(kid.blockers, ['B-1']);
  assert.match(kid.body, /Waits for B-1/);
  assert.notEqual(db.ticket('B-1').stage, 'done');
  assert.ok(['new', 'waiting', 'ready'].includes(kid.stage));
  db.upsertTicket({ id: 'B-1', source: 'test', intent: 'closed' });
  assert.equal(db.ticket('B-1').stage, 'done');
});

test('a chain of three files no fourth ticket: the part is a Done when line of the newest open one', async () => {
  const { db, add, adapters } = setup();
  add('B-1', 'Build the desk', { intent: 'closed' });
  const [a] = await fileUndone(db, adapters, db.ticket('B-1'), part('part one'));
  const [b] = await fileUndone(db, adapters, db.ticket(a.id), part('part two'));
  const before = db.tickets().length;
  const [c] = await fileUndone(db, adapters, db.ticket(b.id), part('part three'));
  assert.equal(db.tickets().length, before, 'no fourth ticket exists');
  assert.notEqual(c.id, b.id);
  assert.match(db.ticket(c.id).body, /## Done when[^]*- part three/);
});

test('a leftover whose build began takes no part of a later one: the part is filed as its own ticket', async () => {
  const { db, add, adapters } = setup();
  add('B-1', 'Build the desk', { intent: 'closed' });
  const [a] = await fileUndone(db, adapters, db.ticket('B-1'), part('part one'));
  db.startRun({ id: `${a.id}#1`, ticket: a.id, job: 'build' });
  const [b] = await fileUndone(db, adapters, db.ticket(a.id), part('part two'));
  const body = db.ticket(a.id).body, [c] = await fileUndone(db, adapters, db.ticket(b.id), part('part three'));
  assert.ok(![a.id, b.id].includes(c.id));
  assert.equal(db.ticket(a.id).body, body);
  assert.deepEqual(db.ticket(c.id).blockers, [b.id]);
});

test('the update links an unbuilt leftover with an open source, once, and leaves a built one alone', async () => {
  const { db, add, adapters } = setup();
  add('B-1', 'Build the desk');
  add('B-2', 'Build what B-1 left undone: x');
  add('B-3', 'Build the rest');
  add('B-4', 'Build what B-3 left undone: y');
  db.startRun({ id: 'B-4#1', ticket: 'B-4', job: 'build' });
  assert.deepEqual(await blockUnbuiltLeftovers(db, adapters), ['B-2']);
  assert.deepEqual(db.ticket('B-2').blockers, ['B-1']);
  assert.deepEqual(db.ticket('B-4').blockers ?? [], []);
  assert.deepEqual(await blockUnbuiltLeftovers(db, adapters), [], 'once');
});

test('the card of a leftover says so when its source stops without being done', async () => {
  const { explainer } = await import('../src/router.mjs'), { layoutOf } = await import('../src/lanes.mjs');
  const { db, add, adapters } = setup();
  add('B-1', 'Build the desk');
  const [f] = await fileUndone(db, adapters, db.ticket('B-1'), part('the exporter progress'));
  db.startRun({ id: 'B-1#1', ticket: 'B-1', job: 'build' }); db.moveRun('B-1#1', ['running'], 'failed'); db.refreshStage('B-1');
  assert.equal(db.ticket('B-1').stage, 'stopped');
  const card = explainer(db, layoutOf([{ id: 'all', catchAll: true, slots: 1 }]))(db.ticket(f.id));
  assert.match(card, /B-1 \(stopped\): B-1 stopped without being done, so this ticket does not start by itself/);
});
