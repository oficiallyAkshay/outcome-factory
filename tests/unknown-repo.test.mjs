// A ticket filed for a repository name the engine does not know never stayed without a job unseen again (a proof check filed a ticket
// with repo outcome-factory, the engine's key is outcome-factory-engine: no job, no stream, 18 hours with only "no job is set").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { fileChild, repoKeyOf } from '../src/child.mjs';
import { unstick } from '../src/unstick.mjs';
import { explainer } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { ticketParts } from '../adapters/tracker/core.mjs';

const INFO = { 'outcome-factory-engine': { github: 'acme/outcome-factory' }, web: { github: 'acme/web' }, 'web-copy': { github: 'acme/web' } };
const KEYS = Object.keys(INFO);
const world = () => {
  const db = open(':memory:'), base = local({ db }), seen = [];
  const tracker = { ...base, create: t => { seen.push(t); return base.create(t); } };
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open' });
  return { db, seen, adapters: { tracker, repos: KEYS, repoInfo: INFO } };
};
const rules = { skipped: () => false, jobOf: () => 'build' };

test('a ticket filed with repo outcome-factory gets the label repo:outcome-factory-engine and starts', async () => {
  for (const name of ['outcome-factory', 'acme/outcome-factory', 'Outcome-Factory']) {
    const { db, seen, adapters } = world();
    const id = await fileChild(db, adapters, 'G', { key: 'a', title: 'Fix it', body: 'x', repo: name });
    assert.equal(seen[0].repo, 'outcome-factory-engine', name);
    assert.equal(db.ticket(id).repo, 'outcome-factory-engine', name);
    // The tracker reads the label back as a known repository, so the ticket has a job.
    const read = ticketParts({ title: 'Fix it', body: 'x', labels: ['repo:outcome-factory-engine'], kids: 0, parent: null, state: {}, rules: { ...rules, isGate: () => false }, map: { stageOf: () => 'ready', intentOf: () => 'open', unmapped: () => false }, repos: KEYS, parentJob: 'review' });
    assert.equal(read.job, 'build');
  }
});

test('a ticket filed with an unknown repository is refused with the known names', async () => {
  const { db, seen, adapters } = world();
  await assert.rejects(fileChild(db, adapters, 'G', { key: 'a', title: 'Fix it', body: 'x', repo: 'ghost' }), e => e.kind === 'refused' && /repository ghost has no key/.test(e.message) && e.message.includes('known repositories: outcome-factory-engine, web, web-copy'));
  assert.equal(seen.length, 0, 'nothing is filed');
  // A GitHub name shared by two keys is never guessed.
  assert.equal(repoKeyOf('web', INFO), 'web');
  assert.equal(repoKeyOf('acme/web', INFO), null);
  await assert.rejects(fileChild(db, adapters, 'G', { key: 'b', title: 'Fix two', body: 'x', repo: 'acme/web' }), e => e.kind === 'refused');
});

test('an open ticket with an unknown repository label says so on its card and raises one alarm', async () => {
  const db = open(':memory:');
  const L = layoutOf([{ id: 'oss', slots: 3, mode: 'live' }], 3, []);
  db.upsertTicket({ id: 'O', source: 'local', title: 'O', job: 'review', labels: ['stream:oss'], blockers: [] });
  db.upsertTicket({ id: 'T-1', source: 'local', title: 'T-1', parent: 'O', repo: 'outcome-factory', labels: ['repo:outcome-factory'], blockers: [] }); // the tracker read gives it no job
  await unstick(db, L, {}, { repos: KEYS });
  await unstick(db, L, {}, { repos: KEYS });
  const why = explainer(db, L)(db.ticket('T-1'));
  assert.match(why, /repo:outcome-factory is no repository/);
  assert.ok(why.includes('Known: outcome-factory-engine, web, web-copy'));
  assert.equal(db.alarms('T-1').length, 1);
  assert.equal(db.alarms('T-1')[0].count, 1, 'a second pass raises nothing');
  // The label changed to a known name: the alarm clears.
  db.upsertTicket({ id: 'T-1', source: 'local', repo: 'web', labels: ['repo:web'], job: 'build' });
  await unstick(db, L, {}, { repos: KEYS });
  assert.equal(db.alarms('T-1').length, 0);
});

test('a repo label the ticket schema cannot hold is refused, so the ticket still upserts', () => {
  const parts = labels => ticketParts({ title: 'Fix it', body: 'x', labels, kids: 0, parent: null, state: {}, rules: { ...rules, isGate: () => false }, map: { stageOf: () => 'ready', intentOf: () => 'open', unmapped: () => false }, repos: KEYS, parentJob: 'review' });
  for (const bad of ['acme/web', 'my repo', '']) {
    const read = parts([`repo:${bad}`]);
    assert.equal(read.repo, undefined, bad);
    assert.equal(read.job, null, bad);
    assert.match(read.tail.refused, /is no repository name/, bad);
  }
  assert.equal(parts(['repo:web']).repo, 'web');
});

test('a stored event whose repo the schema cannot hold still upserts, with the reason as a finding', async () => {
  const { createController } = await import('../src/controller.mjs');
  const db = open(':memory:');
  const c = createController(db, { lanes: [{ id: 'main', catchAll: true, slots: 2 }], slots: 2, runbooks: {} });
  db.addEvent({ key: 'e1', source: 'linear', type: 'ticket.upsert', ticket: 'T-9', payload: { id: 'T-9', source: 'linear', title: 'x', repo: 'acme/web', job: 'build' } });
  await c.tick(); await c.settle();
  assert.ok(db.ticket('T-9'), 'the ticket is stored');
  assert.equal(db.ticket('T-9').repo ?? null, null);
  assert.equal(db.alarms().filter(a => a.key.startsWith('event:')).length, 0);
});

test('a label that is the GitHub name of a known repository reads as that repository with its job, on every read', () => {
  const read = labels => ticketParts({ title: 'Fix it', body: 'x', labels, kids: 0, parent: null, state: {}, rules: { ...rules, isGate: () => false }, map: { stageOf: () => 'ready', intentOf: () => 'open', unmapped: () => false }, repos: KEYS, repoInfo: INFO, parentJob: 'review' });
  for (let i = 0; i < 2; i++) for (const name of ['outcome-factory', 'acme/outcome-factory']) {
    const r = read([`repo:${name}`]);
    assert.equal(r.repo, 'outcome-factory-engine', name);
    assert.equal(r.job, 'build', name);
    assert.equal(r.tail.refused, undefined, name);
  }
  // No known repository matches (or two do): the ticket stays held with its reason.
  assert.equal(read(['repo:acme/ghost']).job, null);
  assert.match(read(['repo:acme/ghost']).tail.refused, /no repository name/);
  assert.equal(read(['repo:ghost']).job, null);
  assert.equal(read(['repo:acme/web']).job, null);
});
