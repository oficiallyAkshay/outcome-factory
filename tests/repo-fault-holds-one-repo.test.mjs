// A git fault in one repository's clone holds new starts in that repository only; a machine-wide fault holds every start.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { explainer } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';

async function held(error) {
  let t = 1_000_000_000_000;
  const db = open(':memory:', { now: () => t });
  const seen = [];
  const agent = { name: 'x', finish: async () => {}, async run(ctx) {
    seen.push(ctx.ticket.id);
    if (ctx.ticket.id === 'A-1') throw Object.assign(new Error(error.message), error.code ? { code: error.code } : {});
    await new Promise(() => {}); // the other runs keep working
  } };
  const runbooks = { build: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] } };
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 4 }], slots: 4, runbooks, adapters: { agent }, code: {}, waits: {}, rules: {}, minFreeGb: 0, disk: () => 1e12, log: () => {} });
  db.upsertTicket({ id: 'A-1', source: 'tracker', title: 'a1', job: 'build', intent: 'open', repo: 'alpha' });
  for (let i = 0; i < 3 && !db.runsIn('waiting').length; i++) { await ctl.tick(); await new Promise(r => setTimeout(r, 20)); t += 1000; }
  assert.equal(db.runsIn('waiting').length, 1, 'the first run is held on its fault');
  db.upsertTicket({ id: 'A-2', source: 'tracker', title: 'a2', job: 'build', intent: 'open', repo: 'alpha' });
  db.upsertTicket({ id: 'B-1', source: 'tracker', title: 'b1', job: 'build', intent: 'open', repo: 'beta' });
  await ctl.tick(); await new Promise(r => setTimeout(r, 20));
  const why = explainer(db, layoutOf([{ id: 'm', catchAll: true, slots: 4 }], 4, []));
  return { seen: new Set(seen), why: id => why(db.ticket(id)) };
}

test('a git lock fault in one clone holds only its repository', async () => {
  const { seen, why } = await held({ message: "git fetch failed: error: cannot lock ref 'refs/remotes/origin/main': is at 1a2b but expected 3c4d" });
  assert.ok(seen.has('B-1'), 'a ticket of another repository starts');
  assert.ok(!seen.has('A-2'), 'a ticket of the faulted repository waits');
  assert.match(why('A-2'), /A-1 met a git fault in the alpha clone/, 'its card names what holds it');
});

test('a machine-wide fault still holds every repository', async () => {
  const { seen, why } = await held({ message: 'fetch failed: getaddrinfo ENOTFOUND api.example.com', code: 'ENOTFOUND' });
  assert.ok(!seen.has('B-1'), 'no ticket of another repository starts');
  assert.ok(!seen.has('A-2'), 'no ticket of the faulted repository starts');
});

test('a merge GitHub refuses for one pull request holds no other ticket', async () => {
  for (const message of ["gh exited 1: GraphQL: This branch can't be rebased (mergePullRequest)", 'gh exited 1: GraphQL: Pull request is in draft state (mergePullRequest)']) {
    const { seen } = await held({ message });
    assert.ok(seen.has('B-1'), `a ticket of another repository starts: ${message}`);
    assert.ok(seen.has('A-2'), `a ticket of the same repository starts: ${message}`);
  }
});
