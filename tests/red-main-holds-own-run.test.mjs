// A merge that waits for the checks of its own pull request holds its own run and no other.
// A real fault of the machine still holds every new start.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';

async function held(extra, message) {
  let t = 1_000_000_000_000;
  const db = open(':memory:', { now: () => t });
  const seen = [];
  const agent = { name: 'x', finish: async () => {}, async run(ctx) {
    seen.push(ctx.ticket.id);
    if (ctx.ticket.id === 'A-1') throw Object.assign(new Error(message), extra);
    await new Promise(() => {});
  } };
  const runbooks = { build: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] } };
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 4 }], slots: 4, runbooks, adapters: { agent }, code: {}, waits: {}, rules: {}, minFreeGb: 0, disk: () => 1e12, log: () => {} });
  db.upsertTicket({ id: 'A-1', source: 'tracker', title: 'a1', job: 'build', intent: 'open', repo: 'alpha' });
  for (let i = 0; i < 3 && !db.runsIn('waiting').length; i++) { await ctl.tick(); await new Promise(r => setTimeout(r, 20)); t += 1000; }
  assert.equal(db.runsIn('waiting').length, 1, 'the first run is held on its fault');
  db.upsertTicket({ id: 'B-1', source: 'tracker', title: 'b1', job: 'build', intent: 'open', repo: 'beta' });
  await ctl.tick(); await new Promise(r => setTimeout(r, 20));
  return { seen: new Set(seen), reason: db.guardReason() ?? '' };
}

test('a run that waits for the checks of its own pull request lets a new run start', async () => {
  const { seen } = await held({ kind: 'transient', notGreen: true }, 'pull request 5 not merged: the checks of abc still run');
  assert.ok(seen.has('B-1'));
});

test('an agent that worked past its step time holds its own run only', async () => {
  const { seen, reason } = await held({ kind: 'transient', timedOut: true }, 'claude timed out after 3600000 ms');
  assert.ok(seen.has('B-1'));
  assert.doesNotMatch(reason, /so no new run starts/);
});

test('an agent past the runner limit waits to try again and a new ticket starts in the same pass', async () => {
  const { seen, reason } = await held({ kind: 'transient', agentTimeout: true }, 'agent step make did not finish within 3610 s');
  assert.ok(seen.has('B-1'));
  assert.doesNotMatch(reason, /so no new run starts/);
});

test('a git command that timed out still holds new starts', async () => {
  const { seen } = await held({ kind: 'transient', timedOut: true }, 'git timed out after 60000 ms');
  assert.ok(!seen.has('B-1'));
});

test('a real fault of the machine still holds new starts', async () => {
  const { seen, reason } = await held({ kind: 'transient', code: 'ENOTFOUND' }, 'fetch failed: getaddrinfo ENOTFOUND api.example.com');
  assert.ok(!seen.has('B-1'));
  assert.match(reason, /so no new run starts/);
});
