// A review whose filing fails, or goes stale, still ends with a ticket for every Done-when line it found not met.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';

const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: '/review.md' },
  { id: 'apply', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 1 }] };
const LANES = [{ id: 'l', catchAll: true, slots: 4 }];
const BODY = '## Done when\n- first\n- second\n- third';
const more = db => ({ status: 'done', result: 'three lines are missing', verdict: 'more',
  lines: [1, 2, 3].map(line => ({ line, result: 'not met', value: 'none', evidence: 'no merged work' })),
  tickets: [1, 2, 3].map(line => ({ title: `Make line ${line} true`, body: 'Done when\n- it holds', line })) });

function world(agent, tracker) {
  const db = open(':memory:');
  const adapters = { tracker: tracker?.(db) ?? local({ db }), agent: { run: a => agent(db, a) } };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: LANES, slots: 4, runbooks: { review: REVIEW, build: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/b.md' }] } }, code, waits, adapters });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', body: BODY });
  // Fully filed: a finished session ticket serves each line, so this is the review after the build (the engine writes no first tickets).
  for (const line of [1, 2, 3]) db.upsertTicket({ id: `S${line}`, source: 's', parent: 'G', job: 'build', intent: 'closed', repo: 'r', line, title: `Build line ${line}` });
  return { db, c };
}
const served = db => db.children('G').filter(k => /^Make line/.test(k.title ?? '')).map(k => k.line).sort();

test('a tracker that reads a new ticket back with its stage still files a ticket for every line', async () => {
  // Like Linear: create stores nothing itself and reads a ticket filed in To Do back as stage ready, a field the engine derives.
  let k = 0;
  const { db, c } = world(more, db => ({ ...local({ db }), name: 'remote',
    create: async x => ({ id: `R-${++k}`, source: 'remote', title: x.title, parent: x.parent, job: x.job, intent: 'open', stage: 'ready' }) }));
  await c.tick(); await c.settle();
  assert.deepEqual(served(db), [1, 2, 3]);
  assert.equal(db.entries('G', 'instruction').length, 0, 'the plan was not sent back');
});

test('a review sent back is told to send a corrected plan, never to commit or file tickets', async () => {
  // Its Done-when lines carry proofs, so a met over open lines is a wait, never a refusal: the fault here is the tracker refusing the
  // first ticket of the plan, a fault that carries no words of its own for the review.
  let made = 0;
  const { db, c } = world(more, db => {
    const t = local({ db });
    return { ...t, create: async x => { if (++made === 1) throw new Error('the tracker is down'); return t.create(x); } };
  });
  await c.tick(); await c.settle();
  await c.tick(); await c.settle(); // the redo goes on
  const said = db.entries('G', 'instruction').map(e => e.body.text).join('\n');
  assert.match(said, /Send the whole RESULT line again/);
  assert.match(said, /do not change files, commit or file tickets yourself/);
  assert.doesNotMatch(said, /Fix the cause in this branch/);
  assert.match(said, /title, body, line, blockedBy, job, kind, repo, roles/, 'the fields a ticket may carry');
  assert.deepEqual(served(db), [1, 2, 3]);
});

test('a review that goes stale runs again at once and files the lines that have no ticket', async () => {
  let n = 0;
  const { db, c } = world((db, { ticket }) => {
    if (ticket.id !== 'G') return { status: 'blocked', result: 'Which way?', choices: [{ label: 'A', description: 'a' }], suggestion: 'A', evidence: 'e' }; // the filed work stays open
    // The first run: a ticket appears under the outcome while it runs, outside its plan, and stays open.
    if (++n === 1) { db.upsertTicket({ id: 'B', source: 's', intent: 'open' }); /* B never runs */ db.upsertTicket({ id: 'X', source: 's', parent: 'G', job: 'build', intent: 'open', repo: 'r', blockers: ['B'] }); }
    return more(db);
  });
  await c.tick(); await c.settle();
  assert.ok(db.entries('G', 'note').some(e => e.key.startsWith('stale:')), 'the first review went stale');
  assert.deepEqual(served(db), [], 'it filed nothing');
  await c.tick(); await c.settle();
  assert.equal(n, 2, 'the review ran again with the child still open');
  assert.deepEqual(served(db), [1, 2, 3]);
  await c.tick(); await c.settle();
  assert.equal(n, 2, 'with every line served it waits for its children again');
});
