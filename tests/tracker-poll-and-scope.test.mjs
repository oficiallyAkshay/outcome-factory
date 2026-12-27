// The poll's read mark moves past every item read, kept or dropped, and a Linear webhook applies the outcomes scope the poll does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { linear } from '../adapters/tracker/linear.mjs';

const NOW = Date.parse('2026-12-07T12:00:00Z');
const page = nodes => ({ issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes }, attachments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } });
const issue = (id, over = {}) => ({ id: `uuid-${id}`, identifier: id, title: `Title ${id}`, sortOrder: -1, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
  state: { name: 'Todo', type: 'unstarted' }, parent: null, project: null, labels: { nodes: [] }, inverseRelations: { nodes: [] }, ...over });

function fake(listed) {
  const sinces = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body), q = body.query;
    let data = {};
    if (/issues\(/.test(q)) {
      const f = body.variables.filter?.or?.[0]?.updatedAt?.gte ?? null;
      sinces.push(f);
      data = { ...page(listed.filter(i => !f || i.updatedAt >= f)) };
    } else if (/attachments\(/.test(q)) data = { attachments: page([]).attachments };
    else if (/issue\(/.test(q)) data = { issue: { parent: null, createdAt: '2026-01-01T00:00:00.000Z' } };
    return new Response(JSON.stringify({ data }), { status: 200, headers: { 'x-ratelimit-requests-remaining': '1000' } });
  };
  return { fetchImpl, sinces };
}

test('100 dropped issues are read once: the second poll asks from past them', async () => {
  const dropped = Array.from({ length: 100 }, (_, n) => issue(`T-${n + 10}`, { updatedAt: `2026-12-01T00:${String(n % 60).padStart(2, '0')}:00.000Z` }));
  const kept = issue('T-1', { updatedAt: '2026-11-01T00:00:00.000Z' });
  const f = fake([kept, ...dropped]);
  const db = open(':memory:', { now: () => NOW });
  db.kv('linear:whole-at', String(NOW));
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl, outcomes: ['T-1'], now: () => NOW });
  const first = await t.pull(db); first.commit?.();
  assert.deepEqual(first.map(e => e.ticket), ['T-1'], 'every dropped issue is left out');
  assert.ok(db.kv('linear:since') > '2026-12-01T00:58:00.000Z', 'the mark moved past the dropped issues');
  const before = f.sinces.length;
  await t.pull(db);
  assert.ok(f.sinces.slice(before).every(s => s > '2026-12-01T00:58:00.000Z'), 'the second poll does not ask for them again');
});

test('a child of a newly listed outcome comes in on the next poll', async () => {
  const child = issue('T-20', { parent: { identifier: 'T-2' }, updatedAt: '2026-12-01T00:00:00.000Z' });
  const f = fake([issue('T-2', { updatedAt: '2026-12-02T00:00:00.000Z' }), child]);
  const db = open(':memory:', { now: () => NOW });
  db.kv('linear:since', '2026-12-03T00:00:00.000Z'); db.kv('linear:whole-at', String(NOW));
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl, outcomes: ['T-2'], now: () => NOW });
  const evs = await t.pull(db);
  assert.deepEqual(evs.map(e => e.ticket).sort(), ['T-2', 'T-20']);
});

test('a webhook for an issue outside the outcomes scope files nothing; one inside it does', async () => {
  const db = open(':memory:', { now: () => NOW });
  const f = fake([]);
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: f.fetchImpl, outcomes: ['T-1'], now: () => NOW });
  await t.pull(db);
  const hook = (id, parent) => ({ action: 'create', type: 'Issue', webhookTimestamp: NOW, data: { id: `uuid-${id}`, identifier: id, title: id, updatedAt: '2026-12-07T11:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z',
    state: { name: 'Todo', type: 'unstarted' }, ...(parent ? { parent: { identifier: parent } } : {}) } });
  assert.equal(await t.hook.event(hook('T-9'), { db, now: () => NOW }), null);
  const ev = await t.hook.event(hook('T-10', 'T-1'), { db, now: () => NOW });
  assert.equal(ev?.ticket, 'T-10');
});
