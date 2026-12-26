import { test } from 'node:test';
import assert from 'node:assert/strict';
import { github, useKernel } from '../adapters/github.mjs';
import { createKernel } from '../src/github-kernel.mjs';
import { classify as errorKind } from '../src/error-kind.mjs';
import { kindOf } from '../src/runner.mjs';

const timedOut = () => Object.assign(new Error('gh timed out after 120000 ms'), { timedOut: true });
useKernel(createKernel);

const guard = { before: async () => {}, exhausted() {} };

test('a timed-out gh or git call is a transient fault, not a fatal stop', async () => {
  assert.equal(errorKind(timedOut()), 'transient');
  assert.equal(kindOf(timedOut()), 'transient');
  const gh = github({ repo: 'o/r', run: async () => { throw timedOut(); }, guard });
  await assert.rejects(gh.closePr(1, 'x'), e => e.kind === 'transient');
});

test('gh and git calls get a short default timeout, a push a longer one', async () => {
  const seen = [];
  const run = async (cmd, args, opts) => { seen.push([cmd, args[0], opts?.timeout]); return args[0] === 'rev-parse' || args[0] === 'rev-list' ? 'abc\n' : ''; };
  const gh = github({ repo: 'o/r', run, guard });
  await gh.push({ branch: 'b', cwd: '/x' });
  const t = Object.fromEntries(seen.map(([c, a, ms]) => [`${c} ${a}`, ms]));
  assert.equal(t['git rev-parse'], 120_000);
  assert.equal(t['git push'], 300_000);
});

test('a wait step that meets short faults in a row fails after limits.transientTries, not never', async () => {
  const { open } = await import('../src/db.mjs');
  const { runJob } = await import('../src/runner.mjs');
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-9', source: 'tracker', job: 'build', intent: 'open' });
  db.startRun({ id: 'r9', ticket: 'T-9', job: 'build' });
  const runbook = { id: 'build', steps: [{ id: 'merged', kind: 'wait', until: 'merged' }] };
  const waits = { merged: async () => { throw Object.assign(new Error('timed out'), { kind: 'transient' }); } };
  const go = () => runJob(db, { run: 'r9', runbook, ticket: db.ticket('T-9'), waits, policy: { transientTries: 3 } });
  assert.equal((await go()).state, 'waiting');
  assert.equal((await go()).state, 'waiting');
  const r = await go();
  assert.equal(r.state, 'failed');
  assert.equal(r.kind, 'transient');
});

test('a 30-minute DNS outage never fails a step: it waits with a capped back-off, charges no try, and goes on when the network is back', async () => {
  const { open } = await import('../src/db.mjs');
  const { runJob, backoff } = await import('../src/runner.mjs');
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'T-10', source: 'tracker', job: 'build', intent: 'open' });
  db.startRun({ id: 'r10', ticket: 'T-10', job: 'build' });
  const runbook = { id: 'build', steps: [{ id: 'push', kind: 'code', run: 'push' }, { id: 'merged', kind: 'wait', until: 'merged' }] };
  const down = () => Object.assign(new Error('getaddrinfo EAI_AGAIN github.com'), { code: 'EAI_AGAIN' });
  const start = t;
  const code = { push: () => { if (t - start < 30 * 60_000) throw down(); return 'pushed'; } };
  const waits = { merged: async () => { if (t - start < 30 * 60_000) throw down(); return false; } };
  const go = () => runJob(db, { run: 'r10', runbook, ticket: db.ticket('T-10'), code, waits, policy: { transientTries: 3 } });
  let res, holds = 0;
  do { res = await go(); if (res.state === 'waiting' && res.kind === 'transient') { holds++; t = res.retryAt; } } while (res.state === 'waiting' && res.kind === 'transient');
  assert.ok(holds > 3, 'more holds than transientTries');
  assert.ok(t - start >= 30 * 60_000, 'the outage lasted 30 minutes');
  assert.equal(db.step('r10', 'build/push').output, 'pushed', 'the step went on when the network returned');
  assert.equal(res.state, 'waiting');
  assert.equal(db.run('r10').state, 'running', 'the run did not fail, so no sweep closes its pull request');
  assert.ok(backoff(holds) <= 15 * 60_000, 'the back-off stays capped');
});

test('a short fault that is no outage still fails the step after transientTries', async () => {
  const { open } = await import('../src/db.mjs');
  const { runJob } = await import('../src/runner.mjs');
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-11', source: 'tracker', job: 'build', intent: 'open' });
  db.startRun({ id: 'r11', ticket: 'T-11', job: 'build' });
  const code = { push: () => { throw Object.assign(new Error('Another git process seems to be running'), { kind: 'transient' }); } };
  let r;
  for (let i = 0; i < 3; i++) r = await runJob(db, { run: 'r11', runbook: { id: 'build', steps: [{ id: 'push', kind: 'code', run: 'push' }] }, ticket: db.ticket('T-11'), code, policy: { transientTries: 3 } });
  assert.equal(r.state, 'failed');
});

test('a rate limit charges no try: a step waits for the reset however often it hits it', async () => {
  const { open } = await import('../src/db.mjs');
  const { runJob } = await import('../src/runner.mjs');
  const { spreadAt } = await import('../src/spread.mjs');
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'T-12', source: 'tracker', job: 'build', intent: 'open' });
  db.startRun({ id: 'r12', ticket: 'T-12', job: 'build' });
  const limited = () => Object.assign(new Error('GitHub rate limit low'), { rateLimited: true, retryAt: t + 60_000 });
  const runbook = { id: 'build', steps: [{ id: 'push', kind: 'code', run: 'push' }, { id: 'merged', kind: 'wait', until: 'merged' }] };
  const go = () => runJob(db, { run: 'r12', runbook, ticket: db.ticket('T-12'), code: { push: () => { throw limited(); } }, waits: { merged: async () => { throw limited(); } }, policy: { transientTries: 2 } });
  for (let i = 0; i < 5; i++) { const r = await go(); assert.equal(r.state, 'waiting'); assert.equal(r.retryAt, spreadAt(t + 60_000, 'r12:build/push')); t += 61_000; }
  db.setStep('r12', 'build/push', 'done', 'ok');
  for (let i = 0; i < 5; i++) { assert.equal((await go()).state, 'waiting'); t += 61_000; }
});

test('a rate limit gh reports as text is no count: the wait outlasts transientTries', async () => {
  const { open } = await import('../src/db.mjs');
  const { runJob } = await import('../src/runner.mjs');
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-8', source: 'tracker', job: 'build', intent: 'open' });
  db.startRun({ id: 'r8', ticket: 'T-8', job: 'build' });
  const runbook = { id: 'build', steps: [{ id: 'merged', kind: 'wait', until: 'merged' }] };
  const waits = { merged: async () => { throw new Error('gh exited 1: You have exceeded a secondary rate limit. Please wait a few minutes before you try again'); } };
  for (let i = 0; i < 6; i++) assert.equal((await runJob(db, { run: 'r8', runbook, ticket: db.ticket('T-8'), waits, policy: { transientTries: 3 } })).state, 'waiting', `try ${i + 1}`);
});
