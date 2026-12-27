// The Linear pull reads link changes every poll and every ticket on a whole read, and judges a change by content.
// Linear does not move an issue's updatedAt for a link, a label rename, drag order or a removed link (measured on test tickets).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { ROLE_HOST } from '../src/roles.mjs';

// A fake Linear whose issues keep their updatedAt when a link or a label name changes, as the real one does.
function fakeLinear(issues) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const { query, variables: v } = JSON.parse(init.body);
    calls.push({ query, variables: v });
    let data;
    if (/AttachmentFilter/.test(query)) {
      const since = v.filter.updatedAt.gte;
      const nodes = issues.flatMap(i => i.attachments.nodes.filter(a => a.updatedAt >= since).map(a => ({ updatedAt: a.updatedAt, issue: { id: i.id } })));
      data = { attachments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } };
    } else if (/issues\(/.test(query)) {
      const since = (v.filter.or?.[0] ?? v.filter).updatedAt?.gte, ids = v.filter.id?.in;
      const nodes = issues.filter(i => (ids ? ids.includes(i.id) : !since || i.updatedAt >= since));
      data = { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: structuredClone(nodes) } };
    }
    return new Response(JSON.stringify({ data }), { status: 200, headers: { 'x-ratelimit-requests-remaining': '1000' } });
  };
  return { fetchImpl, calls };
}

const issue = (id, over = {}) => ({ id: `uuid-${id}`, identifier: id, title: `Title ${id}`, sortOrder: -1, priority: 0, updatedAt: '2026-12-01T00:00:00.000Z',
  state: { name: 'Todo', type: 'unstarted' }, parent: null, project: null, labels: { nodes: [] }, inverseRelations: { nodes: [] }, comments: { nodes: [] },
  attachments: { nodes: [] }, ...over });
const roleLink = (role, at) => ({ url: `${ROLE_HOST}1/k?roles=${role}`, createdAt: at, updatedAt: at });
const store = (db, evs) => db.tx(() => { for (const ev of evs) db.addEvent(ev); evs.commit(); });
const upserts = evs => evs.filter(e => e.type === 'ticket.upsert');

test('a link added with no other change reaches the engine on the next poll', async () => {
  const t1 = issue('T-1'), t2 = issue('T-2', { updatedAt: '2026-11-20T00:00:00.000Z' }); // T-1 is newest: the read position
  const f = fakeLinear([t1, t2]);
  const db = open(), t = linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl });
  store(db, await t.pull(db)); // the start read
  t2.attachments.nodes.push(roleLink('owner-review', '2026-12-02T00:00:00.000Z')); // updatedAt does not move
  const evs = await t.pull(db);
  assert.deepEqual(upserts(evs).map(e => [e.ticket, e.payload.roles]), [['T-2', ['owner-review']]]);
  assert.deepEqual(f.calls.at(-1).variables.filter.id, { in: ['uuid-T-2'] }, 'only the linked issue is read again');
  store(db, evs);
  assert.equal(db.kv('linear:links-since'), '2026-12-02T00:00:00.000Z', 'links are asked for from their own position');
  // An edited link (its updatedAt moves) is taken the same way.
  t2.attachments.nodes[0] = roleLink('audit-pick', '2026-12-03T00:00:00.000Z');
  assert.deepEqual(upserts(await t.pull(db)).map(e => e.payload.roles), [['audit-pick']]);
});

test('a change that does not move updatedAt is applied at start and on the whole read every 15 minutes', async () => {
  let clock = 0;
  const t1 = issue('T-1', { updatedAt: '2026-11-20T00:00:00.000Z', labels: { nodes: [{ name: 'bug' }] }, attachments: { nodes: [roleLink('owner-review', '2026-11-01T00:00:00.000Z')] } });
  const f = fakeLinear([t1, issue('T-0')]); // T-0 is newest: the read position
  const db = open();
  const make = () => linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl, now: () => clock });
  let t = make();
  store(db, await t.pull(db));
  // A label rename, a drag and a removed link: Linear keeps updatedAt, and a removed link is not in the link list.
  t1.labels.nodes = [{ name: 'defect' }]; t1.sortOrder = -5; t1.attachments.nodes = [];
  assert.equal(upserts(await t.pull(db)).length, 0, 'the 10-second poll cannot see it');
  clock += 15 * 60_000;
  const whole = await t.pull(db);
  assert.equal(f.calls.at(-1).variables.filter.updatedAt, undefined, 'the read every 15 minutes is whole');
  assert.deepEqual(upserts(whole).map(e => [e.payload.labels, e.payload.rank, e.payload.roles]), [[['defect'], 5, []]]);
  store(db, whole);
  // A restart inside 15 minutes of the last whole read does not read everything again: the time of that read is kept in the database.
  t1.labels.nodes = [{ name: 'regression' }];
  t = make();
  assert.equal(upserts(await t.pull(db)).length, 0);
  assert.notEqual(f.calls.at(-1).variables.filter.updatedAt, undefined, 'a restart soon after a whole read is not whole');
  // A restart 15 minutes after it reads everything, so the limit of 15 minutes holds across restarts.
  clock += 15 * 60_000;
  t = make();
  const start = await t.pull(db);
  assert.equal(f.calls.at(-1).variables.filter.updatedAt, undefined, 'the first pull of a process 15 minutes on is whole');
  assert.deepEqual(upserts(start).map(e => e.payload.labels), [['regression']]);
});

test('an unchanged ticket on a whole read writes nothing', async () => {
  const f = fakeLinear([issue('T-1'), issue('T-2', { updatedAt: '2026-12-05T00:00:00.000Z' })]);
  const db = open();
  store(db, await linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl }).pull(db));
  const before = db.pendingEvents().length;
  const again = await linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl }).pull(db); // a restart: a whole read
  assert.equal(again.length, 0);
  store(db, again);
  assert.equal(db.pendingEvents().length, before);
});

test('content that comes back to an earlier state is a change again', async () => {
  let clock = 0;
  const t1 = issue('T-1');
  const f = fakeLinear([t1]);
  const db = open(), t = linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl, now: () => clock });
  store(db, await t.pull(db));
  t1.attachments.nodes = [roleLink('owner-review', '2026-12-02T00:00:00.000Z')];
  store(db, await t.pull(db));
  t1.attachments.nodes = []; // removed: back to the first content, with the same updatedAt
  clock += 15 * 60_000; // a whole read is due again
  const evs = await linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl, now: () => clock }).pull(db);
  assert.deepEqual(upserts(evs).map(e => e.payload.roles), [[]]);
  const keys = new Set(db.pendingEvents().map(e => e.key));
  assert.ok(!keys.has(evs[0].key), 'its key is new, so the store keeps it');
});
