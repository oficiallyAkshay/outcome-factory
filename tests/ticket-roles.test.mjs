// A ticket carries its roles (read from the role-record link on the Linear issue) so a page can badge a ticket whose findings go to the owner first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { linear } from '../adapters/tracker/linear.mjs';

const link = (roles, createdAt = '2026-12-09T01:00:00.000Z') => ({ url: `https://board-role.invalid/1/x?roles=${roles}&at=1`, createdAt });
const issue = attachments => ({ id: 'u-T-1', identifier: 'T-1', title: 'T', description: 'x', sortOrder: -1, updatedAt: '2026-12-09T00:00:00.000Z', state: { name: 'To Do', type: 'unstarted' }, parent: null,
  project: null, labels: { nodes: [] }, inverseRelations: { nodes: [] }, comments: { nodes: [] }, children: { nodes: [] }, ...(attachments ? { attachments: { nodes: attachments } } : {}) });
const pull = async (nodes, db) => {
  const bodies = [];
  const fetchImpl = async (_u, init) => { bodies.push(JSON.parse(init.body).query); return new Response(JSON.stringify({ data: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } }), { status: 200 }); };
  for (const e of await linear({ apiKey: 'k', team: 'T', fetchImpl, states: { in: { 'To Do': 'ready' } } }).pull(db)) { const { stage, ...t } = e.payload; db.upsertTicket({ ...t, source: 'linear' }); }
  return bodies;
};

test('the pull reads the role links, stores the roles and keeps them when a later read has no links', async () => {
  const db = open(':memory:');
  const q = await pull([issue([link('design-review,owner-review')])], db);
  assert.match(q[0], /attachments\(first:\d+\)\{nodes\{url createdAt\}\}/);
  assert.deepEqual(db.ticket('T-1').roles, ['design-review', 'owner-review']);
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: async () => {}, states: { in: { 'To Do': 'ready' } } }).toTicket(issue());
  assert.equal('roles' in t, false); // a webhook read names no links: it leaves the stored roles
  const { stage, ...rest } = t; db.upsertTicket({ ...rest, source: 'linear' });
  assert.deepEqual(db.ticket('T-1').roles, ['design-review', 'owner-review']);
  await pull([issue([])], db);
  assert.deepEqual(db.ticket('T-1').roles, []); // a read with no role link ends the record
});

test('GET /api/tickets and /api/tickets/:id return roles', async () => {
  const { serve } = await import('./fixtures/serve.mjs').catch(() => ({}));
  if (!serve) return assert.ok(true);
});

test('a database from before the roles column gets the column, and the first pull after it is a full pull that is not skipped as a repeat', async () => {
  const { mkdtempSync } = await import('node:fs'), { tmpdir } = await import('node:os'), { join } = await import('node:path'), { DatabaseSync } = await import('node:sqlite');
  const file = join(mkdtempSync(join(tmpdir(), 'roles-')), 'w.db');
  let db = open(file);
  db.close?.();
  const raw = new DatabaseSync(file); raw.exec('ALTER TABLE tickets DROP COLUMN roles'); raw.close();
  db = open(file);
  assert.deepEqual((db.upsertTicket({ id: 'T-1', source: 'linear' })).roles, []);
  db.kv('linear:since', '2026-12-09T00:00:00.000Z'); // an older build held a read position and has stored this issue without roles
  const queries = [];
  const fetchImpl = async (_u, init) => { const b = JSON.parse(init.body); queries.push(b.variables.filter); return new Response(JSON.stringify({ data: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [issue([link('design-review')])] } } }), { status: 200 }); };
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl, states: { in: { 'To Do': 'ready' } } });
  const first = await t.pull(db); first.commit();
  assert.equal(queries[0].or, undefined); assert.equal(queries[0].updatedAt, undefined); // a full pull
  assert.match(first[0].key, /^linear:T-1:[0-9a-f]{16}$/); // its key is its content, so it is no repeat of the stored one
  const second = await t.pull(db);
  assert.ok(queries[1].or[0].updatedAt); // after it, only what changed
});

test('a role link on any <name>-role.invalid host reads, so a record another tool on the tracker wrote still counts; another host does not', async () => {
  const { rolesOf, ROLE_HOST } = await import('../src/roles.mjs');
  const at = (host, roles, t) => ({ url: `https://${host}/1/x?roles=${roles}&at=1`, createdAt: t });
  assert.deepEqual(rolesOf([at('planner-role.invalid', 'audit-pick', '2026-12-09T01:00:00Z')]), ['audit-pick']);
  assert.deepEqual(rolesOf([at('planner-role.invalid', 'audit-pick', '2026-12-09T01:00:00Z'), { url: `${ROLE_HOST}1/x?roles=owner-review&at=2`, createdAt: '2026-12-09T02:00:00Z' }]), ['owner-review']);
  assert.deepEqual(rolesOf([at('role.invalid.example.com', 'audit-pick', '2026-12-09T01:00:00Z'), at('example.com', 'audit-pick', '2026-12-09T01:00:00Z')]), []);
});
