// A run that continues an open pull request updates it, takes no turn in the queue and opens no second one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { NO_CHANGE } from '../adapters/github.mjs';

const BRANCH = 'of/b-fake';
function setup({ body = '', pulls = {}, changed = true, queueFull = true } = {}) {
  const db = open(':memory:');
  const calls = { open: 0 };
  const github = {
    slug: 'o/r',
    findPr: async b => (pulls[b] ? { number: pulls[b].number, url: `https://github.com/o/r/pull/${pulls[b].number}`, body: '' } : null),
    pullHead: async n => Object.values(pulls).find(p => p.number === n) ?? null,
    changed: async () => changed,
    openPr: async ({ branch }) => { calls.open++; const p = pulls[branch]; return `https://github.com/o/r/pull/${p ? p.number : 99}`; },
  };
  const step = builtins({ github }, {}).code['github.pr.open'];
  db.upsertTicket({ id: 'A-1', source: 'local', job: 'build', title: 'a', body });
  db.startRun({ id: 'r1', ticket: 'A-1', job: 'build' });
  // The shared wait is held by another run's refusal: a run that takes a turn is held.
  if (queueFull) db.startRun({ id: 'r0', ticket: 'A-1', job: 'build' });
  const ask = () => step({ db, run: 'r1', key: 'r1:open', ticket: db.ticket('A-1'), outputs: { branch: BRANCH, make: { status: 'done', result: 'r' } }, step: {} });
  return { db, calls, ask };
}

test('a run on the branch of an open pull request updates it with no turn', async () => {
  const f = setup({ pulls: { [BRANCH]: { number: 7, state: 'open', branch: BRANCH } } });
  const { prLimitSettle } = await import('../src/pr-limit.mjs');
  prLimitSettle(f.db, 'r0', new Error('GraphQL: was submitted too quickly (createPullRequest)'));
  const url = await f.ask();
  assert.match(url, /pull\/7$/);
  assert.equal(f.db.pr('r1'), 7, 'the run holds the open pull request');
  assert.equal(f.calls.open, 1);
});

test('a ticket that says to continue an open pull request takes it, on the same branch', async () => {
  const f = setup({ body: 'Continue pull request 12 and finish it.', pulls: { [BRANCH]: { number: 12, state: 'open', branch: BRANCH } } });
  const { prLimitSettle } = await import('../src/pr-limit.mjs');
  prLimitSettle(f.db, 'r0', new Error('GraphQL: was submitted too quickly (createPullRequest)'));
  await f.ask();
  assert.equal(f.db.pr('r1'), 12);
});

test('a pull request that is only mentioned is not taken over', async () => {
  const f = setup({ body: 'This follows pull request 12, which a person wrote.', pulls: { other: { number: 12, state: 'open', branch: 'other' } } });
  const { prLimitSettle } = await import('../src/pr-limit.mjs');
  prLimitSettle(f.db, 'r0', new Error('GraphQL: was submitted too quickly (createPullRequest)'));
  await assert.rejects(f.ask(), /no new pull requests|next try/);
  assert.equal(f.db.pr('r1'), null);
  assert.equal(f.calls.open, 0);
});

test('two candidates keep the new-pull-request path and say why', async () => {
  const f = setup({ body: 'Continue pull request 12.', pulls: { [BRANCH]: { number: 7, state: 'open', branch: BRANCH }, other: { number: 12, state: 'open', branch: 'other' } } });
  const { prLimitSettle } = await import('../src/pr-limit.mjs');
  prLimitSettle(f.db, 'r0', new Error('GraphQL: was submitted too quickly (createPullRequest)'));
  await assert.rejects(f.ask(), /next try/);
  assert.equal(f.db.pr('r1'), null);
  assert.ok(f.db.entries('A-1', 'note').some(e => /7 and 12/.test(e.body.text)));
});

test('a merged pull request with no new commits ends with no new pull request', async () => {
  const f = setup({ body: 'Continue pull request 12.', changed: false, pulls: { other: { number: 12, state: 'merged', branch: 'other' } } });
  assert.equal(await f.ask(), NO_CHANGE);
  assert.equal(f.calls.open, 0);
});

test('new commits on the branch of the open pull request update that one', async () => {
  const f = setup({ pulls: { [BRANCH]: { number: 7, state: 'open', branch: BRANCH } }, changed: true, queueFull: false });
  await f.ask();
  assert.equal(f.db.pr('r1'), 7);
  assert.equal(f.calls.open, 1);
});
