// Backlog means parked: a ticket nobody started. A config that maps the Backlog state to a stop must not turn
// a parked ticket into a cancelled one: a stop is a run that failed or an owner's cancel, and a stopped ticket
// can be refiled, so mapping Backlog to it would make every filed-in-Backlog ticket look stopped.
import test from 'node:test';
import assert from 'node:assert/strict';
import { linear } from '../adapters/tracker/linear.mjs';

const issue = (id, state) => ({ identifier: id, title: 'x', sortOrder: 1, state, project: null, parent: null, labels: { nodes: [] }, inverseRelations: { nodes: [] } });
const backlog = { name: 'Backlog', type: 'backlog' };

for (const stop of ['stopped', 'cancelled']) {
  test(`backlog is parked, never stopped, even when the config maps it to ${stop}`, () => {
    const t = linear({ apiKey: 'k', team: 'T', fetchImpl: async () => ({}), states: { in: { Backlog: stop } } });
    const tk = t.toTicket(issue('T-1', backlog));
    assert.equal(tk.intent, 'held', 'a parked ticket is held');
    assert.notEqual(tk.stage, 'stopped');
  });
}

test('backlog is held with no config, and Canceled still stops', () => {
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: async () => ({}) });
  assert.equal(t.toTicket(issue('T-1', backlog)).intent, 'held');
  assert.equal(t.toTicket(issue('T-2', { name: 'Canceled', type: 'canceled' })).intent, 'cancelled');
});

test('a config that maps Backlog to ready or open is kept', () => {
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: async () => ({}), states: { in: { Backlog: 'ready' } } });
  assert.equal(t.toTicket(issue('T-1', backlog)).intent, 'open');
});
