// The Linear adapter keeps its calls to the least that holds the same function: one request a pull, a thin whole read, no read after a write.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { linear } from '../adapters/tracker/linear.mjs';

const STATES = [{ id: 's-todo', name: 'Todo', type: 'unstarted' }, { id: 's-prog', name: 'In Progress', type: 'started' }];
const node = (id, over = {}) => ({ id: `u-${id}`, identifier: id, title: id, sortOrder: -1, priority: 0, updatedAt: '2026-12-01T00:00:00.000Z', state: { name: 'Todo', type: 'unstarted' },
  parent: null, project: null, labels: { nodes: [] }, inverseRelations: { nodes: [] }, attachments: { nodes: [] }, ...over });
const store = (db, evs) => db.tx(() => { for (const ev of evs) db.addEvent(ev); evs.commit(); });

// A fake that answers the combined pull (issues and `links` in one request), counts requests and keeps each query.
function fake(issues, { links = [] } = {}) {
  const calls = [];
  const fetchImpl = async (_u, init) => {
    const b = JSON.parse(init.body); calls.push(b);
    let data = {};
    if (/workflowStates/.test(b.query)) data = { workflowStates: { nodes: STATES } };
    else if (/issueUpdate/.test(b.query)) data = { issueUpdate: { success: true, issue: node(b.variables.i, { state: STATES.find(s => s.id === b.variables.s) }) } };
    else if (/issue\(id/.test(b.query)) data = { issue: node(b.variables.id) };
    else if (/issues\(/.test(b.query)) {
      data = { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: issues } };
      if (/links:attachments/.test(b.query)) data.links = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: links };
    }
    return new Response(JSON.stringify({ data }), { status: 200, headers: { 'x-ratelimit-requests-remaining': '1000' } });
  };
  return { fetchImpl, calls };
}

test('a poll after the first is one request: the issues and the changed links together', async () => {
  const f = fake([node('T-1')]), db = open(), t = linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl });
  store(db, await t.pull(db));
  const before = f.calls.length;
  store(db, await t.pull(db));
  assert.equal(f.calls.length - before, 1, 'one request');
  assert.match(f.calls.at(-1).query, /links:attachments/);
});

test('a link that changed comes with the first page and its issue is read again by id', async () => {
  const f = fake([node('T-1')], { links: [{ updatedAt: '2026-12-02T00:00:00.000Z', issue: { id: 'u-T-2' } }] }), db = open();
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl });
  store(db, await t.pull(db));
  const before = f.calls.length;
  await t.pull(db);
  assert.equal(f.calls.length - before, 2, 'the pull and the one read by id');
  assert.deepEqual(f.calls.at(-1).variables.filter.id, { in: ['u-T-2'] });
});

test('a whole read after the first covers open tickets only, in big pages, and a restart soon after does not repeat it', async () => {
  let clock = 0;
  const f = fake([node('T-1')]), db = open(), mk = () => linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl, now: () => clock });
  store(db, await mk().pull(db)); // the first read: no position yet, so every state
  assert.equal(f.calls.at(-1).variables.filter.state, undefined);
  clock += 15 * 60_000;
  store(db, await mk().pull(db));
  assert.deepEqual(f.calls.at(-1).variables.filter.state, { type: { nin: ['completed', 'canceled'] } });
  assert.match(f.calls.at(-1).query, /first:250/);
  const n = f.calls.length;
  store(db, await mk().pull(db)); // a restart a moment later
  assert.equal(f.calls.length - n, 1);
  assert.equal(f.calls.at(-1).variables.filter.state, undefined, 'not a whole read');
});

// Live, 2026-12-27: 16 tickets cancelled at once stayed open on the board. The next read was a whole one: it left the closed tickets out and moved the
// read position to an open ticket changed after them, so no later pull asked for them.
test('a ticket closed just before a whole read of the open tickets closes on the board at the next pull', async () => {
  let clock = 0;
  const issues = [node('T-1'), node('T-2')], db = open();
  const fetchImpl = async (_u, init) => {
    const b = JSON.parse(init.body), { state, or } = b.variables.filter ?? {}, from = or?.[0].updatedAt.gte;
    const nodes = issues.filter(i => (!state || !state.type.nin.includes(i.state.type)) && (!from || i.updatedAt >= from));
    return new Response(JSON.stringify({ data: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes }, links: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } }), { status: 200 });
  };
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl, now: () => clock });
  const pull = async () => { const evs = await t.pull(db); store(db, evs); return evs; };
  await pull();
  issues[0] = node('T-1', { updatedAt: '2026-12-01T00:10:00.000Z', state: { name: 'Canceled', type: 'canceled' } });
  issues[1] = node('T-2', { updatedAt: '2026-12-01T00:10:05.000Z', title: 'changed after the close' });
  clock += 15 * 60_000;
  const whole = await pull();
  assert.deepEqual(whole.map(e => e.ticket), ['T-2'], 'the whole read leaves the closed ticket out');
  const next = await pull();
  assert.deepEqual(next.map(e => [e.ticket, e.payload.intent]), [['T-1', 'cancelled']]);
  assert.equal(db.kv('linear:since'), '2026-12-01T00:10:05.000Z', 'the pull that asks for every state moves the position');
  assert.deepEqual((await pull()).map(e => e.ticket), []);
});

test('a status write answers with the issue, so the push makes no read after it; a ticket already there is not written', async () => {
  let clock = 0;
  const f = fake([]), t = linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl, now: () => clock });
  await t.read('T-1'); // Todo
  const n = f.calls.length;
  assert.equal(await t.moveTo('T-1', 'In Progress'), true);
  const after = await t.read('T-1');
  assert.equal(after.intent, 'open');
  assert.equal(f.calls.slice(n).filter(c => /issue\(id/.test(c.query)).length, 0, 'no read after the write');
  assert.equal(f.calls.slice(n).filter(c => /issueUpdate/.test(c.query)).length, 1);
  await t.read('T-1'); // read again: In Progress is what a read sees only if the fake says so; here the cached answer was used up, so it reads Todo
  clock += 10;
  const m = f.calls.length;
  assert.equal(await t.moveTo('T-1', 'Todo'), true); // the read just seen is Todo: nothing is written
  assert.equal(f.calls.slice(m).filter(c => /issueUpdate/.test(c.query)).length, 0);
});

test('a ticket owed a write behind a stop sign costs no request on the pushes that follow', async () => {
  const f = fake([]), db = open();
  db.upsertTicket({ id: 'T-1', source: 'linear', job: 'review', intent: 'held', signed: true });
  db.upsertTicket({ id: 'T-2', source: 'linear', job: 'build', parent: 'T-1' });
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl, pushFrom: 'start' });
  db.startRun({ id: 'T-2#1', ticket: 'T-2', job: 'build' }); db.refreshStage('T-2');
  await t.push(db);
  assert.ok(db.kv('linear:owed:T-2') !== null, 'the write is owed');
  const n = f.calls.length;
  await t.push(db); await t.push(db); await t.push(db);
  assert.equal(f.calls.length, n, 'no request while the sign is on');
  db.upsertTicket({ id: 'T-1', source: 'linear', intent: 'open', signed: false });
  await t.push(db);
  assert.ok(f.calls.slice(n).some(c => /issueUpdate/.test(c.query)), 'written at once when the sign is off');
});
