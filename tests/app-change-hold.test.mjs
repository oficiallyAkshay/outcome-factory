// One ticket at a time may hold changes for an app: a ticket whose browser block names changes for an app waits while another open
// run holds changes for the same app, and its card names that ticket. A ticket that only reads never waits for this.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { plan, holdReason } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { explain } from './fixtures/router-view.mjs';

const clock = (start = 1000) => { let t = start; return () => ++t; };
const ALL = layoutOf([{ id: 'all', catchAll: true, slots: 5 }], 5, []);
const block = value => `Goal.\n\n\`\`\`browser\n${JSON.stringify(value)}\n\`\`\`\n`;
const change = app => ({ apps: [app], changes: [{ app, method: 'POST', path: '/api/x', times: 1 }] });
const reads = app => ({ apps: [app] });

function board(bodies) {
  const db = open(':memory:', { now: clock() });
  db.upsertTicket({ id: 'O-1', source: 'test', job: 'review', intent: 'open' });
  for (const [id, body] of Object.entries(bodies)) db.upsertTicket({ id, source: 'test', job: 'build', parent: 'O-1', outcome: 'O-1', body });
  return db;
}

test('a ticket with changes for an app waits while another open run holds changes for it, and says which ticket', () => {
  const db = board({ 'T-1': block(change('shop')), 'T-2': block(change('shop')) });
  db.startRun({ id: 'r1', ticket: 'T-1', job: 'build' });
  const hold = holdReason(db, db.ticket('T-2'));
  assert.equal(hold?.code, 'appchange');
  assert.match(hold.text, /T-1 holds changes for shop; one ticket at a time/);
  assert.match(explain(db, 'T-2', ALL), /T-1 holds changes for shop/);
  assert.equal(holdReason(db, { ...db.ticket('T-1'), stage: 'ready' }), null, 'the ticket that holds the app is never held by its own run');
  assert.ok(!plan(db, ALL).some(p => p.ticket.id === 'T-2'), 'T-2 does not start');
});

test('the second ticket starts once the first run has ended', () => {
  const db = board({ 'T-1': block(change('shop')), 'T-2': block(change('shop')) });
  db.startRun({ id: 'r1', ticket: 'T-1', job: 'build' });
  assert.equal(holdReason(db, db.ticket('T-2'))?.code, 'appchange');
  db.moveRun('r1', ['running', 'waiting'], 'done'); db.refreshStage('T-1');
  assert.equal(holdReason(db, db.ticket('T-2')), null);
});

test('a ticket that only reads the app, or changes another app, does not wait', () => {
  const db = board({ 'T-1': block(change('shop')), 'T-2': block(reads('shop')), 'T-3': block(change('chat')), 'T-4': 'no block' });
  db.startRun({ id: 'r1', ticket: 'T-1', job: 'build' });
  for (const id of ['T-2', 'T-3', 'T-4']) assert.equal(holdReason(db, db.ticket(id)), null, id);
  const ids = plan(db, ALL).map(p => p.ticket.id);
  assert.ok(ids.includes('T-2') && ids.includes('T-3'));
});

test('a run that only reads holds nothing for others', () => {
  const db = board({ 'T-1': block(reads('shop')), 'T-2': block(change('shop')) });
  db.startRun({ id: 'r1', ticket: 'T-1', job: 'build' });
  assert.equal(holdReason(db, db.ticket('T-2')), null);
});

test('two tickets with changes for one app are not both picked in the same plan', () => {
  const db = board({ 'T-1': block(change('shop')), 'T-2': block(change('shop')), 'T-3': block(reads('shop')) });
  const ids = plan(db, ALL).map(p => p.ticket.id);
  assert.equal(ids.filter(id => id === 'T-1' || id === 'T-2').length, 1, 'one of the two starts');
  assert.ok(ids.includes('T-3'), 'the ticket that only reads still starts');
});
