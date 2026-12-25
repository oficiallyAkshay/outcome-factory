// OSS-4417: the merged wait asks the host whether the merge is still armed, and does not trust its own record.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { builtins } from '../src/steps.mjs';
import { MERGE_LATER } from '../adapters/github.mjs';
import { open } from '../src/db.mjs';
import { github as realGithub, useKernel } from '../adapters/github.mjs';
import { createKernel } from '../src/github-kernel.mjs';
import { viaPrView } from './fixtures/gh-rest.mjs';

useKernel(createKernel);
// The fakes here are written in the words of `gh pr view`: the adapter reads over REST.
const github = opts => realGithub({ ...opts, ...(opts.run && { run: viaPrView(opts.run) }) });

const setup = (view = {}, arm = async () => 'armed') => {
  const db = open(':memory:', { now: () => 1_000_000 });
  db.upsertTicket({ id: 'T', source: 's', title: 'T', intent: 'open' });
  db.startRun({ id: 'r', ticket: 'T', job: 'build' });
  db.setPr('r', 131);
  const calls = { closed: [], armed: 0, deleted: [] };
  const pr = { state: 'open', conflicting: false, behind: false, checks: { failing: [], pending: [], cancelled: [] }, branch: 'b', head: 'h', armed: false, changed: 6, ...view };
  const github = { pr: async () => pr, checks: async () => ({}), mergeIfReady: async () => 'the host says blocked',
    closePr: async (n, text) => calls.closed.push([n, text]), deleteBranch: async b => calls.deleted.push(b),
    armMerge: async (...a) => { calls.armed++; return arm(...a); } };
  const { waits } = builtins({ github });
  const look = async (arm0 = 'armed') => { const ctx = { db, run: 'r', ticket: db.ticket('T'), outputs: { arm: arm0 } }; const done = await waits['github.pr.merged'].check?.(ctx) ?? await waits['github.pr.merged'](ctx); return { done, ctx }; };
  return { db, look, calls };
};

test('armed in the record, turned off by the host, no changed file, green: the pull request is closed and the run goes on as merged', async () => {
  const s = setup({ changed: 0 });
  const { done } = await s.look();
  assert.equal(done, true);
  assert.equal(s.calls.closed.length, 1);
  assert.equal(s.calls.closed[0][0], 131);
  assert.match(s.calls.closed[0][1], /changes no file against main/);
  assert.deepEqual(s.calls.deleted, ['b']);
  assert.equal(s.calls.armed, 0);
});

test('turned off on a pull request with changes: armed again, at most 3 times, then the card gives the reason', async () => {
  const s = setup();
  for (let i = 1; i <= 3; i++) {
    const { done, ctx } = await s.look();
    assert.equal(done, false);
    assert.equal(s.calls.armed, i);
    assert.match(ctx.said.why, new RegExp(`armed again \\(${i} of 3\\)`));
  }
  const { done, ctx } = await s.look();
  assert.equal(done, false);
  assert.equal(s.calls.armed, 3, 'no fourth arm');
  assert.match(ctx.said.why, /turned the automatic merge of pull request 131 off, and it was armed again 3 times/);
  assert.match(s.db.alarms('T')[0].text, /pull request 131 has not merged: GitHub turned the automatic merge/);
  assert.equal(s.calls.closed.length, 0);
});

test('a pull request still armed on the host, or one whose host answer holds no armed field, is left alone', async () => {
  for (const view of [{ armed: true }, { armed: undefined }]) {
    const s = setup(view);
    const { done, ctx } = await s.look();
    assert.equal(done, false);
    assert.equal(s.calls.armed, 0);
    assert.equal(ctx.said.why, undefined);
  }
});

test('a merge held on purpose is not armed again by this check, and a pull request with no change is not closed for it', async () => {
  const held = setup({ changed: 0 });
  await held.look(MERGE_LATER);
  assert.equal(held.calls.closed.length, 0, 'a record of a held merge never closes');
  assert.equal(held.db.alarmed('rearm:r').count, 0);
  const red = setup({}, async () => MERGE_LATER);
  for (let i = 0; i < 5; i++) {
    const { ctx } = await red.look();
    assert.match(ctx.said.why, /cannot be armed yet/);
  }
  assert.equal(red.db.alarmed('rearm:r').count, 0, 'a hold that is not the host\'s doing spends no try');
  assert.equal(red.db.alarms('T').length, 0);
});

test('a branch GitHub cannot rebase goes back to its build with the refusal', async () => {
  const s = setup({}, async () => { throw Object.assign(new Error('cannot be rebased'), { noRebase: true }); });
  await assert.rejects(s.look(), /cannot be rebased/);
});

test('the adapter reads the host\'s armed merge and its changed file count from the pull request view', async () => {
  const view = extra => github({ repo: 'o/r', run: async (cmd, args) => (args.includes('rate_limit') ? '{}' : args[2] === 'repos/o/r/pulls/131' || args[1] === 'repos/o/r/pulls/131'
    ? JSON.stringify({ state: 'open', mergeable: true, mergeable_state: 'clean', head: { ref: 'b', sha: 'h' }, base: {}, ...extra }) : '{}') }).pr(131);
  const off = await view({ auto_merge: null, changed_files: 0 });
  assert.equal(off.armed, false);
  assert.equal(off.changed, 0);
  const on = await view({ auto_merge: { merge_method: 'squash' }, changed_files: 6 });
  assert.equal(on.armed, true);
  assert.equal(on.changed, 6);
  const none = await view({});
  assert.equal('armed' in none, false);
  assert.equal('changed' in none, false);
});

test('the card names why the run waits once the host turned the merge off for good', async () => {
  const { createController } = await import('../src/controller.mjs');
  const { explainer } = await import('../src/router.mjs');
  const { layoutOf } = await import('../src/lanes.mjs');
  let t = 1000;
  const db = open(':memory:', { now: () => ++t });
  const pr = { state: 'open', conflicting: false, behind: false, checks: { failing: [], pending: [], cancelled: [] }, branch: 'b', head: 'h', armed: false, changed: 2 };
  const { waits } = builtins({ github: { pr: async () => pr, checks: async () => ({}), armMerge: async () => 'armed', mergeIfReady: async () => 'the host says blocked' } });
  const code = { opened: ({ db, run }) => { db.setPr(run, 78); return true; }, armed: () => 'armed' };
  const runbooks = { ship: { id: 'ship', steps: [{ id: 'open', kind: 'code', run: 'opened' }, { id: 'arm', kind: 'code', run: 'armed' }, { id: 'merged', kind: 'wait', until: 'github.pr.merged' }] } };
  const lanes = [{ id: 'main', catchAll: true, slots: 1 }];
  const c = createController(db, { lanes, slots: 1, runbooks, code, waits });
  db.upsertTicket({ id: 'A-1', source: 'test', job: 'ship', outcome: 'A-1', intent: 'open' });
  await c.tick(); await c.settle();
  assert.match(explainer(db, layoutOf(lanes, 1, []))(db.ticket('A-1')), /waits for pull request 78 to merge: GitHub turned the automatic merge of pull request 78 off, so it was armed again \(1 of 3\)/);
});

test('arming a pull request the host refuses as empty (pr-empty) closes it and ends the step as no pull request, with no fault', async () => {
  const s = setup();
  const refuse = Object.assign(new Error('pull request 131 not merged: it changes no files'), { kind: 'refused', faultCause: 'pr-empty' });
  const { waits, code } = builtins({ github: { pr: async () => ({ branch: 'b' }), closePr: async (n, t) => s.calls.closed.push([n, t]), deleteBranch: async b => s.calls.deleted.push(b), armMerge: async () => { throw refuse; }, merge: async () => { throw refuse; } } });
  const ctx = { db: s.db, run: 'r', ticket: s.db.ticket('T'), outputs: {}, step: {} };
  for (const key of ['github.pr.arm', 'github.pr.merge']) {
    const out = await code[key](ctx).catch(e => e);
    assert.ok(!(out instanceof Error), `${key}: ${out?.message}`);
    assert.equal(await waits['github.pr.merged']({ ...ctx, outputs: { arm: out } }), true);
  }
  assert.equal(s.calls.closed.length, 2);
  assert.deepEqual(s.calls.deleted, ['b', 'b']);
});

test('a merge wait that arms again and meets pr-empty closes the pull request and ends as merged, with no fault', async () => {
  const refuse = Object.assign(new Error('pull request 131 not merged: it changes no files'), { kind: 'refused', faultCause: 'pr-empty' });
  const cases = {
    'armed off, changed files': [{ armed: false, changed: 6 }, 'armed', false],
    'later arm': [{ armed: true }, MERGE_LATER, false],
  };
  for (const [name, [view, out]] of Object.entries(cases)) {
    const s = setup(view, async () => { throw refuse; });
    if (name.startsWith('armed off')) s.db.meta('clash:r', '1');
    const r = await s.look(out).catch(e => e);
    assert.ok(!(r instanceof Error), `${name}: ${r?.message}`);
    assert.equal(r.done, true, name);
    assert.equal(s.calls.closed.length, 1, name);
    assert.deepEqual(s.calls.deleted, ['b'], name);
  }
});
