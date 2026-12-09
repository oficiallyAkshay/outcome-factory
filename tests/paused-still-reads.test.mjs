// Paused means: start no new work, and the engine still reads the tracker and shows its truth. A paused loop turn pulls on the normal
// schedule and applies ticket data, but starts no run and pushes nothing back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { pullAndTick } from '../src/intake.mjs';

const runbooks = { build: { id: 'build', steps: [{ id: 's', kind: 'wait', until: 'never' }] } };
const lanes = [{ id: 'main', catchAll: true, slots: 2 }];
const up = (id, over = {}) => ({ key: `t:${id}:${JSON.stringify(over)}`, source: 'tracker', type: 'ticket.upsert', ticket: id, payload: { id, source: 'tracker', job: 'build', title: id, ...over } });

function board({ paused = true } = {}) {
  const db = open(':memory:');
  const cfg = { paused };
  const log = { pulls: 0, pushes: 0 };
  let queue = [];
  const tracker = { name: 'tracker', pull: async () => { log.pulls++; const out = queue; queue = []; return out; }, push: async () => { log.pushes++; } };
  const ctl = createController(db, { lanes, slots: 2, runbooks, waits: { never: () => false }, paused, adapters: { tracker } });
  const turn = async () => { await pullAndTick({ cfg, db, adapters: { tracker }, ctl }, { warn: m => { throw new Error(m); } }); await ctl.settle(); };
  return { db, cfg, ctl, log, turn, say: (...evs) => queue.push(...evs) };
}

test('a paused engine applies a parent and blocker change pulled from the tracker', async () => {
  const b = board();
  b.db.upsertTicket({ id: 'P-1', source: 'tracker', job: 'build' });
  b.db.upsertTicket({ id: 'C-1', source: 'tracker', job: 'build' });
  b.db.upsertTicket({ id: 'B-1', source: 'tracker', job: 'build' });
  b.say(up('C-1', { parent: 'P-1', blockers: ['B-1'], body: 'Done when: it works' }));
  await b.turn();
  assert.equal(b.log.pulls, 1);
  const t = b.db.ticket('C-1');
  assert.equal(t.parent, 'P-1');
  assert.deepEqual(t.blockers, ['B-1']);
  assert.match(t.body, /it works/);
  assert.equal(b.db.pendingEvents().length, 0);
});

test('a paused engine pulls a state change to Done: the intent updates and no run starts', async () => {
  const b = board();
  b.db.upsertTicket({ id: 'D-1', source: 'tracker', job: 'build' });
  b.say(up('D-1', { intent: 'closed' }));
  await b.turn();
  assert.equal(b.db.ticket('D-1').intent, 'closed');
  assert.equal(b.db.runsOf('D-1').length, 0);
});

test('a paused engine never starts a run, even when a pulled change makes a ticket ready, and sends no push', async () => {
  const b = board();
  b.say(up('N-1', { intent: 'open' }), up('N-2', { intent: 'open' }));
  for (let i = 0; i < 3; i++) await b.turn();
  assert.ok(b.db.ticket('N-1') && b.db.ticket('N-2'), 'new tickets are stored');
  assert.equal(b.db.runsOf('N-1').length + b.db.runsOf('N-2').length, 0);
  assert.equal(b.log.pushes, 0, 'a paused turn pushes nothing to the tracker');
});

test('a note, and an answer the tracker sent, are stored while paused and wait for the unpause', async () => {
  const b = board();
  b.db.upsertTicket({ id: 'Q-1', source: 'tracker', job: 'build' });
  b.say({ key: 'n1', source: 'tracker', type: 'note', ticket: 'Q-1', payload: { text: 'hi' } }, { key: 'a1', source: 'tracker', type: 'answer', ticket: 'Q-1', payload: { choice: 'x' } });
  await b.turn();
  assert.deepEqual(b.db.pendingEvents().map(e => e.key).sort(), ['a1', 'n1']);
  assert.equal(b.db.runsOf('Q-1').length, 0);
});

test('after the unpause the engine runs normally: the ticket it read while paused starts, and the push resumes', async () => {
  const b = board();
  b.say(up('U-1', { intent: 'open' }));
  await b.turn();
  assert.equal(b.db.runsOf('U-1').length, 0);
  b.cfg.paused = false; b.ctl.configure({ paused: false });
  await b.turn();
  assert.equal(b.db.runsOf('U-1').length, 1, 'the ticket starts once the pause lifts');
  assert.ok(b.log.pushes >= 1);
});
