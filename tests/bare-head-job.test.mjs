// A "Parent: ..." outcome head with Done-when lines gets the review job (owner, 2026-12-09: "why doesn't OSS 1824 have its tickets
// yet"): the title pattern that skips old conductors left it with no job, and nothing ever ran. With no child yet it is not fully filed:
// it starts nothing and the engine writes no first tickets (the session that shapes it files them). A closing gate reads as a gate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { explain } from './fixtures/router-view.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { UNFILED_KEY } from '../src/unstick.mjs';

const issue = (id, title, description, over = {}) => ({ id: `u-${id}`, identifier: id, title, description, sortOrder: -1, updatedAt: '2026-12-09T00:00:00.000Z',
  state: { name: 'To Do', type: 'unstarted' }, parent: null, project: null, labels: { nodes: [] }, inverseRelations: { nodes: [] }, comments: { nodes: [] }, children: { nodes: [] }, ...over });
const tk = issues => linear({ apiKey: 'k', team: 'OSS', skipTitles: ['^Close:', '^Parent:'], gateTitles: ['^Close: '], fetchImpl: async () => new Response(JSON.stringify({ data: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: issues } } }), { status: 200 }) });

test('a Parent: head with Done-when lines and no child gets the review job; one with no Done-when lines, and a closing gate, do not', async () => {
  const events = await tk([
    issue('OSS-1', 'Parent: audit the CI of every repository', 'Goal.\n\n## Done when\n- every repository is audited'),
    issue('OSS-2', 'Parent: a note', 'Only a note.'),
    issue('OSS-3', 'Close: Virama conductor review', '## Done when\n- closed', { parent: { identifier: 'OSS-9' } }),
  ]).pull(open(':memory:'));
  const by = Object.fromEntries(events.map(e => [e.ticket, e.payload]));
  assert.equal(by['OSS-1'].job, 'review');
  assert.equal(by['OSS-2'].job, null);
  assert.equal(by['OSS-3'].job ?? null, null);
});

test('a head with Done-when lines and no child starts no run, files no ticket, and reads Not fully filed', async () => {
  const db = open(':memory:');
  const adapters = { tracker: local({ db }), agent: { run: async () => ({ status: 'done', result: 'x', verdict: 'more', tickets: [{ title: 'Audit the slowest CI step of Ensemble', body: 'Find it.', line: 1 }] }) } };
  const { code, waits } = builtins(adapters);
  code.report = () => 'ok';
  const lanes = [{ id: 'l', catchAll: true, slots: 2 }];
  const c = createController(db, { lanes, slots: 2, runbooks: { review: { id: 'review', steps: [
    { id: 'children', kind: 'code', run: 'outcome.children' }, { id: 'filing', kind: 'code', run: 'outcome.filing' }, { id: 'review', kind: 'agent', index: '/r.md' }, { id: 'apply', kind: 'code', run: 'outcome.apply' }] },
    build: { id: 'build', steps: [{ id: 'report', kind: 'code', run: 'report' }] } }, code, waits, adapters });
  db.kv(UNFILED_KEY, '[]'); // filed after the one question that named the open outcomes with an empty line
  db.upsertTicket({ id: 'H-1', source: 'test', title: 'Parent: audit the CI', job: 'review', intent: 'open', body: 'Goal.\n\n## Done when\n- every repository is audited' });
  await c.tick(); await c.settle();
  assert.equal(db.runsOf('H-1').length, 0, 'no review run');
  assert.deepEqual(db.children('H-1'), [], 'no ticket filed');
  assert.match(explain(db, 'H-1', layoutOf(lanes, 2, [])) ?? '', /Not fully filed: line 1/);
});

test('a gate ticket reads as a gate, not as "no job is set"', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'P', source: 't', job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'G-1', source: 't', kind: 'gate', parent: 'P', job: null, intent: 'open' });
  assert.match(explain(db, 'G-1', layoutOf([{ id: 'l', catchAll: true, slots: 1 }], 0, [])) ?? '', /gate/);
});
