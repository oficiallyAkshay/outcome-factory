// New outcomes are read on their own and placed in a lane by their own repository: a listed outcome keeps its lane, else the
// outcome's own repo: label picks the lane, else the catch-all lane. An outcome never takes a repository from a team default or a guess.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { board } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { unstick } from '../src/unstick.mjs';
import { fileChild } from '../src/child.mjs';

const START = '2026-12-10T00:00:00.000Z', NEW = '2026-12-10T05:00:00.000Z', OLD = '2026-12-01T05:00:00.000Z';
const issue = (id, over = {}) => ({ id: `uuid-${id}`, identifier: id, title: `T ${id}`, sortOrder: -1, updatedAt: '2026-12-10T06:00:00.000Z', createdAt: NEW,
  state: { name: 'Todo', type: 'unstarted' }, parent: null, project: null, labels: { nodes: [] }, children: { nodes: [] }, inverseRelations: { nodes: [] }, ...over });
const kid = { nodes: [{ id: 'k' }] };

// A fake Linear: `pages` are the issue lists of each pull in turn; a single-issue lookup answers from every issue seen.
function fake(pages) {
  const all = new Map(pages.flat().map(i => [i.identifier, i])), filters = [];
  let n = 0;
  const fetchImpl = async (url, init) => {
    const b = JSON.parse(init.body);
    const json = data => new Response(JSON.stringify({ data }), { status: 200 });
    if (b.query.includes('attachments(first:100,after')) return json({ attachments: { pageInfo: { hasNextPage: false }, nodes: [] } });
    if (b.query.includes('issue(id:')) { const i = all.get(b.variables.id); return json({ issue: i ? { createdAt: i.createdAt, parent: i.parent } : null }); }
    filters.push(b.variables.filter);
    return json({ issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: pages[Math.min(n++, pages.length - 1)] } });
  };
  return { fetchImpl, filters };
}
const ids = evs => evs.map(e => e.ticket).sort();

test('a new top-level outcome and its tickets are read with no listing; one made before the start is not', async () => {
  const db = open(':memory:');
  db.kv('linear:outcomes-from', START);
  const { fetchImpl } = fake([[issue('T-2', { parent: { identifier: 'T-1' } }), issue('T-1', { children: kid }),
    issue('T-4', { parent: { identifier: 'T-3' } }), issue('T-3', { createdAt: OLD, children: kid })]]);
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl, outcomes: ['T-9'] });
  assert.deepEqual(ids(await t.pull(db)), ['T-1', 'T-2']);
});

test('a new outcome comes in on the next 10-second pull, not only on a whole read', async () => {
  const db = open(':memory:');
  db.kv('linear:since', START);
  let at = Date.parse(START);
  const { fetchImpl, filters } = fake([[issue('T-3', { createdAt: OLD })], [issue('T-5', { createdAt: '2026-12-10T00:00:05.000Z' })]]);
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl, outcomes: ['T-9'], now: () => at });
  const first = await t.pull(db);
  assert.equal(first.length, 0, 'an outcome made before the start, not listed, stays out');
  first.commit();
  assert.equal(db.kv('linear:outcomes-from'), START, 'the start is set at the first pull');
  at += 10_000;
  const next = await t.pull(db);
  assert.ok(filters.at(-1).or?.[0]?.updatedAt, 'an incremental read');
  assert.deepEqual(ids(next), ['T-5']);
});

test('an outcome takes no repository from the team default; a build ticket still does', () => {
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: async () => { throw new Error('no call'); }, teamRepos: { T: 'app' } });
  assert.equal(t.toTicket(issue('T-1', { children: kid })).repo, undefined);
  assert.equal(t.toTicket(issue('T-6', { title: 'Parent: a goal', description: 'Done when\n- it works' })).repo, undefined);
  assert.equal(t.toTicket(issue('T-1', { children: kid, labels: { nodes: [{ name: 'repo:web' }] } })).repo, 'web');
  assert.equal(t.toTicket(issue('T-2', { parent: { identifier: 'T-1' } })).repo, 'app');
});

const L = () => layoutOf([{ id: 'listed', slots: 1 }, { id: 'app', key: 'repo', values: ['app'], slots: 1 },
  { id: 'web', key: 'repo', values: ['web'], slots: 1 }, { id: 'all', catchAll: true, slots: 1 }], 0, []);
const head = (db, id, o = {}) => db.upsertTicket({ id, source: 't', title: id, job: 'review', intent: 'open', ...o });
const leaf = (db, id, parent, o = {}) => db.upsertTicket({ id, source: 't', title: id, job: 'build', intent: 'open', parent, outcome: parent, ...o });

test('a labelled outcome keeps its lane; else its own repo label picks the lane; with none it goes to the catch-all', () => {
  const db = open(':memory:');
  head(db, 'O-L', { repo: 'web', labels: ['stream:listed'] }); leaf(db, 'O-L-1', 'O-L', { repo: 'web' });
  head(db, 'O-A', { repo: 'app' }); leaf(db, 'O-A-1', 'O-A', { repo: 'web' });
  head(db, 'O-N'); leaf(db, 'O-N-1', 'O-N', { repo: 'app' }); leaf(db, 'O-N-2', 'O-N', { repo: 'app' });
  const B = board(db, L());
  assert.equal(B.place.get('O-L').lane, 'listed');
  assert.equal(B.place.get('O-A').lane, 'app');
  assert.equal(B.place.get('O-N').lane, 'all', 'its tickets\' repositories do not place it');
  assert.equal(B.unplaced(db.ticket('O-N-1')), true);
});

test('an outcome filed from the owner\'s picks is placed by its own repo label, not the lane of its source', () => {
  const db = open(':memory:');
  head(db, 'SRC', { labels: ['stream:listed'] }); leaf(db, 'AUD', 'SRC', { repo: 'app' });
  head(db, 'FIX', { repo: 'web' }); leaf(db, 'W-1', 'FIX', { repo: 'web' });
  head(db, 'FIX2'); leaf(db, 'W-2', 'FIX2', { repo: 'app' });
  for (const o of ['FIX', 'FIX2']) db.addEntry({ ticket: 'AUD', kind: 'need', key: `need:pick:AUD:${o}`, body: { kind: 'new-outcome', title: o, source: 'AUD', outcome: o } });
  const B = board(db, L());
  assert.equal(B.place.get('SRC').lane, 'listed');
  assert.equal(B.place.get('FIX').lane, 'web');
  assert.equal(B.place.get('FIX2').lane, 'all');
});

test('an outcome keeps its lane when its tickets change', () => {
  const db = open(':memory:');
  head(db, 'O-A', { repo: 'app' }); leaf(db, 'O-A-1', 'O-A', { repo: 'app' });
  assert.equal(board(db, L()).place.get('O-A').lane, 'app');
  for (const id of ['O-A-2', 'O-A-3', 'O-A-4']) leaf(db, id, 'O-A', { repo: 'web' });
  db.upsertTicket({ id: 'O-A-1', source: 't', repo: 'web' });
  assert.equal(board(db, L()).place.get('O-A').lane, 'app');
  head(db, 'O-N'); leaf(db, 'O-N-1', 'O-N', { repo: 'app' });
  assert.equal(board(db, L()).place.get('O-N').lane, 'all');
  for (const id of ['O-N-2', 'O-N-3']) leaf(db, id, 'O-N', { repo: 'web' });
  assert.equal(board(db, L()).place.get('O-N').lane, 'all', 'no lane follows the tickets\' repositories');
});

test('no guessed repository is written on an outcome; a build ticket still gets one', async () => {
  const db = open(':memory:');
  head(db, 'B', { source: 'local', body: 'Repository: web\n\nDone when\n- it works' });
  head(db, 'P', { source: 'local', repo: 'web' }); leaf(db, 'P-1', 'P', { source: 'local' });
  await unstick(db, L(), {}, { repos: ['web', 'app'] });
  assert.equal(db.ticket('B').repo ?? null, null);
  assert.equal(db.ticket('P-1').repo, 'web');
  const made = [];
  const tracker = { parentJob: 'review', async create(x) { made.push(x); return { id: `P-${made.length + 1}`, source: 'local', title: x.title, parent: x.parent, repo: x.repo ?? undefined }; } };
  await fileChild(db, { tracker }, 'P', { key: 'h', title: 'Child outcome', job: 'review' });
  await fileChild(db, { tracker }, 'P', { key: 'b', title: 'Child build', job: 'build' });
  assert.equal(made[0].repo, undefined, 'an outcome filed under a parent does not take its repository');
  assert.equal(made[1].repo, 'web');
});

// An outcome that spans repositories carries one repo: label for each. The lane whose values hold them all runs it, with no
// listing by hand; labels that span lanes leave it in the catch-all.
test('an outcome labelled with several repositories of one lane is placed in that lane', () => {
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: async () => { throw new Error('no call'); }, teamRepos: { T: 'app' } });
  const two = { nodes: [{ name: 'repo:eng' }, { name: 'repo:ui' }] };
  const h = t.toTicket(issue('T-1', { title: 'Parent: a goal', description: 'Done when\n- it works', labels: two }));
  assert.equal(h.refused, undefined, 'an outcome may name several repositories');
  assert.equal(h.repo, undefined);
  assert.equal(t.toTicket(issue('T-2', { parent: { identifier: 'T-1' }, labels: two })).refused, 'two repo labels: eng, ui', 'a build ticket still has one');
  const db = open(':memory:');
  const lanes = layoutOf([{ id: 'factory', key: 'repo', values: ['eng', 'ui'], slots: 1 }, { id: 'app', key: 'repo', values: ['app'], slots: 1 },
    { id: 'all', catchAll: true, slots: 1 }], 0, []);
  head(db, 'O-S', { labels: ['repo:eng', 'repo:ui'] });
  head(db, 'O-X', { labels: ['repo:eng', 'repo:app'] });
  head(db, 'O-U', { labels: ['repo:eng', 'repo:nowhere'] });
  const B = board(db, lanes);
  assert.equal(B.place.get('O-S').lane, 'factory');
  assert.equal(B.unplaced(db.ticket('O-S')), false);
  assert.equal(B.place.get('O-X').lane, 'all', 'labels in two lanes: no lane is guessed');
  assert.equal(B.place.get('O-U').lane, 'all');
});
