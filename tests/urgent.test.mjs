import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { plan, ideal } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { createController } from '../src/controller.mjs';
import { createApi } from '../src/api.mjs';
import { readFileSync } from 'node:fs';
const asTicket = ({ stage, ...t }) => ({ ...t, source: 'linear' }); // the tracker's stage hint is the controller's, not a ticket field

const issue = (id, over = {}) => ({ id: `uuid-${id}`, identifier: id, title: `Title ${id}`, sortOrder: -1, updatedAt: '2026-12-01T00:00:00.000Z',
  state: { name: 'Todo', type: 'unstarted' }, parent: null, project: null, labels: { nodes: [] },
  inverseRelations: { nodes: [] }, comments: { nodes: [] }, ...over });

// A fake Linear that answers an issues query with the given issues.
const fakeLinear = issues => {
  const queries = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    queries.push(body.query);
    const data = /issues\(/.test(body.query) ? { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: issues } }
      : { issue: issues.find(i => i.identifier === body.variables.id) ?? null };
    return new Response(JSON.stringify({ data }), { status: 200 });
  };
  return { fetchImpl, queries };
};

test('the-priority-comes-from-the-tracker-and-is-stored-on-the-ticket', async () => {
  const f = fakeLinear([issue('T-1', { priority: 1 }), issue('T-2', { priority: 3 }), issue('T-3')]);
  const evs = await linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl }).pull();
  assert.match(f.queries[0], /\bpriority\b/, 'the pull asks the tracker for the priority');
  const db = open();
  for (const e of evs) db.upsertTicket(asTicket(e.payload));
  assert.equal(db.ticket('T-1').priority, 1, 'Linear priority 1 is Urgent');
  assert.equal(db.ticket('T-2').priority, 3);
  assert.equal(db.ticket('T-3').priority, 0, 'no priority is 0');
  // A later update that does not say the priority keeps the stored one.
  db.upsertTicket({ id: 'T-1', source: 'linear', title: 'renamed' });
  assert.equal(db.ticket('T-1').priority, 1);
});

const clock = (start = 1000) => { let t = start; return () => ++t; };
const ids = picks => picks.map(p => `${p.ticket.id}@${p.lane}`);
const goal = (db, id, o = {}) => db.upsertTicket({ id, source: 'test', job: 'review', intent: 'open', ...o });
const kid = (db, id, parent, o = {}) => db.upsertTicket({ id, source: 'test', job: 'build', parent, outcome: parent, ...o });

test('an-urgent-ticket-is-picked-before-every-other-ready-ticket', () => {
  const db = open(':memory:', { now: clock() });
  const lane = layoutOf([{ id: 'web', key: 'repo', values: ['web-app'], slots: 1 }], 0, []);
  goal(db, 'A-1', { repo: 'web-app' }); kid(db, 'A-2', 'A-1', { rank: 9 });
  goal(db, 'B-1', { repo: 'web-app' }); kid(db, 'B-2', 'B-1', { rank: 0, priority: 1 });
  // B-1 is the later outcome and B-2 the lower rank: by the one order A-2 goes first, but B-2 is Urgent.
  assert.deepEqual(ids(plan(db, lane)), ['B-2@web']);
  // A build of A-2 that already runs gives its slot up to the Urgent ticket.
  db.startRun({ id: 'A-2#1', ticket: 'A-2', job: 'build', lane: 'web' }); db.refreshStage('A-2');
  assert.deepEqual(ids(ideal(db, lane)), ['B-2@web']);
});

test('an-urgent-ticket-goes-ahead-of-every-lane-order', () => {
  const db = open(':memory:', { now: clock() });
  // Lanes by label share one machine slot; lane main ranks higher and keeps a minimum of one.
  const lanes = layoutOf([{ id: 'main', slots: 1, min: 1, rank: 10 }, { id: 'side', slots: 1, rank: 0 }], 1);
  goal(db, 'A-1', { labels: ['stream:main'] }); kid(db, 'A-2', 'A-1');
  goal(db, 'B-1', { labels: ['stream:side'] }); kid(db, 'B-2', 'B-1', { priority: 1 });
  assert.deepEqual(ids(plan(db, lanes)), ['B-2@side']);
});

test('an-urgent-ticket-lifts-the-hold-of-its-blockers', () => {
  const db = open(':memory:', { now: clock() });
  const lane = layoutOf([{ id: 'all', catchAll: true, slots: 1 }], 0, []);
  goal(db, 'C-1'); kid(db, 'C-2', 'C-1', { rank: 9 });
  goal(db, 'A-1'); kid(db, 'A-2', 'A-1'); kid(db, 'A-3', 'A-1', { blockers: ['A-4'] }); kid(db, 'A-4', 'A-1', { blockers: ['A-5'] });
  goal(db, 'B-1'); kid(db, 'B-2', 'B-1', { priority: 1, blockers: ['A-3'] });
  // B-2 waits on A-3, which waits on A-4, which waits on A-5 (unknown here): nothing of that chain is ready yet.
  assert.deepEqual(ids(plan(db, lane)), ['C-2@all']);
  kid(db, 'A-5', 'A-1', { intent: 'closed' });
  // A-4 holds the Urgent ticket, so it goes before C-2 (the first outcome) and A-2 (its own outcome's first ticket).
  assert.deepEqual(ids(plan(db, lane)), ['A-4@all']);
});

test('an-urgent-ticket-lifts-the-hold-of-its-blocked-outcome', () => {
  const db = open(':memory:', { now: clock() });
  const lane = layoutOf([{ id: 'all', catchAll: true, slots: 1 }], 0, []);
  goal(db, 'Q-1'); kid(db, 'Q-2', 'Q-1', { rank: 9 });
  goal(db, 'P-1'); kid(db, 'P-2', 'P-1');
  goal(db, 'O-1', { blockers: ['P-2'] }); kid(db, 'O-2', 'O-1', { priority: 1 });
  // O-2 is Urgent and waits because its outcome waits on P-2: P-2 goes before Q-2, the first outcome's ticket.
  assert.deepEqual(ids(plan(db, lane)), ['P-2@all']);
});

test('pause-still-stops-an-urgent-ticket', async () => {
  let t = 1000; const now = () => t;
  const db = open(':memory:', { now });
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], runbooks: { build: { id: 'build', steps: [{ id: 's', kind: 'code', run: 'noop' }] } }, code: { noop: () => 1 } });
  db.setCapacityUntil(now() + 60_000);
  db.addEvent({ key: 't1', source: 't', type: 'ticket.upsert', payload: { id: 'U-1', job: 'build', priority: 1 } });
  assert.equal(await ctl.tick(), 0, 'a capacity pause starts no job, an Urgent one included');
  t += 61_000;
  assert.equal(await ctl.tick(), 1);
  await ctl.settle();
});

test('an-urgent-ticket-needs-no-outcome-to-be-picked', async () => {
  // A scoped install reads only its outcomes and their tickets, but an Urgent issue comes in under no outcome.
  const f = fakeLinear([issue('T-1'), issue('T-2', { parent: { identifier: 'T-1' } }), issue('T-8', { priority: 2 }), issue('T-9', { priority: 1 })]);
  const evs = await linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl, outcomes: ['T-1'] }).pull();
  assert.deepEqual(evs.map(e => e.ticket), ['T-1', 'T-2', 'T-9']);
  const db = open(':memory:', { now: clock() });
  for (const e of evs) db.upsertTicket(asTicket(e.payload));
  assert.deepEqual(ids(plan(db, layoutOf([{ id: 'all', catchAll: true, slots: 1 }], 0, []))), ['T-9@all']);
});

test('the-app-sees-an-urgent-ticket', async () => {
  const db = open();
  db.upsertTicket({ id: 'U-1', source: 'linear', job: 'build', priority: 1 });
  const srv = createApi(db).listen(0);
  await new Promise(r => srv.once('listening', r));
  try {
    const base = `http://127.0.0.1:${srv.address().port}`;
    assert.equal((await (await fetch(`${base}/api/tickets/U-1`)).json()).priority, 1);
    assert.equal((await (await fetch(`${base}/api/tickets`)).json())[0].priority, 1);
  } finally { srv.close(); }
  const spec = JSON.parse(readFileSync(new URL('../docs/openapi.json', import.meta.url), 'utf8'));
  assert.equal(spec.components.schemas.Ticket.properties.priority?.type, 'integer', 'the API contract names the field');
});

test('a-build-inside-an-urgent-outcome-is-picked-before-a-higher-ranked-build', () => {
  const db = open(':memory:', { now: clock() });
  const lane = layoutOf([{ id: 'all', catchAll: true, slots: 1 }], 0, []);
  goal(db, 'U-1'); kid(db, 'U-2', 'U-1', { rank: 9 });
  goal(db, 'V-1', { priority: 1 }); kid(db, 'V-2', 'V-1', { rank: 0 });
  assert.deepEqual(ids(plan(db, lane)), ['V-2@all']);
});

test('a-build-inside-an-outcome-that-blocks-an-urgent-ticket-is-picked-first', () => {
  const db = open(':memory:', { now: clock() });
  const lane = layoutOf([{ id: 'all', catchAll: true, slots: 1 }], 0, []);
  goal(db, 'U-1'); kid(db, 'U-2', 'U-1', { rank: 9 });
  goal(db, 'W-1'); kid(db, 'W-2', 'W-1', { rank: 0 });
  goal(db, 'X-1'); kid(db, 'X-2', 'X-1', { priority: 1, blockers: ['W-1'] });
  assert.deepEqual(ids(plan(db, lane)), ['W-2@all']);
});

test('one-urgent-child-does-not-make-its-sibling-tickets-urgent', () => {
  const db = open(':memory:', { now: clock() });
  const lane = layoutOf([{ id: 'all', catchAll: true, slots: 2 }], 0, []);
  goal(db, 'U-1'); kid(db, 'U-2', 'U-1', { rank: 9 });
  goal(db, 'Y-1'); kid(db, 'Y-2', 'Y-1', { rank: 0 }); kid(db, 'Y-3', 'Y-1', { priority: 1, blockers: ['Y-4'] }); kid(db, 'Y-4', 'Y-1');
  // Y-4 holds the Urgent Y-3 and goes first; Y-2 is only a sibling, so U-2 (the usual order) takes the second slot.
  assert.deepEqual(ids(plan(db, lane)), ['Y-4@all', 'U-2@all']);
});
