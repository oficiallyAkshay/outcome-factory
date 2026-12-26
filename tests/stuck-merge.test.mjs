import { test } from 'node:test';
import assert from 'node:assert/strict';
import { builtins } from '../src/steps.mjs';
import { runJob } from '../src/runner.mjs';
import { open } from '../src/db.mjs';
import { github as realGithub, useKernel } from '../adapters/github.mjs';
import { createKernel } from '../src/github-kernel.mjs';
import { viaPrView } from './fixtures/gh-rest.mjs';

useKernel(createKernel);
// The fakes here are written in the words of `gh pr view`: the adapter reads over REST.
const github = opts => realGithub({ ...opts, ...(opts.run && { run: viaPrView(opts.run) }) });

const setup = (view, answer = 'merged', extra = {}) => {
  let t = 1_000_000, merged = 0;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'T', source: 's', title: 'T', intent: 'open' });
  db.startRun({ id: 'r', ticket: 'T', job: 'build' });
  db.setPr('r', 7);
  const pr = { state: 'open', conflicting: false, behind: false, checks: { failing: [], pending: [], cancelled: [] }, branch: 'b', head: 'h', ...view };
  const { waits } = builtins({ github: { slug: 'o/r', armMerge: async () => {}, pr: async () => pr, checks: async () => ({}), ...extra, mergeIfReady: async () => { if (answer === 'merged') merged++; return answer; } } });
  const look = arm => waits['github.pr.merged'].check ? waits['github.pr.merged'].check({ db, run: 'r', ticket: db.ticket('T'), outputs: { arm } }) : waits['github.pr.merged']({ db, run: 'r', ticket: db.ticket('T'), outputs: { arm } });
  return { db, look, later: m => { t += m * 60000; }, merged: () => merged };
};

test('a green armed pull request the host leaves open is merged by the engine after the grace', async () => {
  const s = setup();
  await s.look('armed');
  assert.equal(s.merged(), 0);
  s.later(11);
  await s.look('armed');
  assert.equal(s.merged(), 1);
});

test('one the run never armed is not merged, and a merge held for an hour raises an alarm', async () => {
  const s = setup({}, 'the host says blocked');
  await s.look('armed');
  s.later(61);
  await s.look('armed');
  assert.equal(s.merged(), 0);
  assert.match(s.db.alarms('T')[0].text, /pull request 7 has not merged in 60 minutes: the host says blocked/);
  assert.match(s.db.alarms('T')[0].text, /\(in [\w.-]+\/[\w.-]+\)$/, 'the alarm names the repository, so a check can find the pull request');
  const u = setup();
  await u.look(null);
  u.later(11);
  await u.look(null);
  assert.equal(u.merged(), 0);
});

test('the adapter merges only a pull request the host calls ready', async () => {
  const calls = [];
  const g = github({ repo: 'o/r', run: async (cmd, args) => { calls.push(args.join(' ')); return args.includes('rate_limit') ? '{}' : JSON.stringify({ mergeable_state: 'blocked' }); } });
  assert.equal(await g.mergeIfReady(7), 'the host says blocked');
  assert.equal(calls.filter(c => c.includes('pr merge')).length, 0);
});

test('a merge held by a red main with an open repair ticket raises no alarm; without one it does', async () => {
  const run = async repair => {
    const s = setup({}, 'the host says blocked');
    if (repair) s.db.upsertTicket({ id: 'R', source: 's', title: 'R', intent: 'open' });
    s.db.kv('mainred:', JSON.stringify({ red: true, ticket: repair ? 'R' : null, since: 1_000_000 }));
    return s;
  };
  for (const [repair, alarms] of [[true, 0], [false, 1]]) {
    const s = await run(repair);
    // slug of the stub hub is undefined, so the record key is the one redWhy reads
    s.db.kv(`mainred:${String(undefined)}`, s.db.kv('mainred:'));
    await s.look('merge-when-green');
    s.later(61);
    await s.look('merge-when-green');
    assert.equal(s.db.alarms('T').length, alarms);
  }
});

test('an alarm raised before the repair ticket was filed clears once it is open', async () => {
  const s = setup({}, 'the host says blocked');
  s.db.kv('mainred:undefined', JSON.stringify({ red: true, ticket: null, since: 1_000_000 }));
  await s.look('merge-when-green');
  s.later(61);
  await s.look('merge-when-green');
  assert.equal(s.db.alarms('T').length, 1);
  s.db.upsertTicket({ id: 'R', source: 's', title: 'R', intent: 'open' });
  s.db.kv('mainred:undefined', JSON.stringify({ red: true, ticket: 'R', since: 1_000_000 }));
  await s.look('merge-when-green');
  assert.equal(s.db.alarms('T').length, 0);
});

test('a merge held for an hour by a required check that never started names that check in the alarm', async () => {
  const s = setup({ checks: { failing: [], pending: [], missing: ['gate'], cancelled: [] } }, 'the host says blocked');
  await s.look('armed');
  s.later(61);
  await s.look('armed');
  assert.match(s.db.alarms('T')[0].text, /required check never started on the head: gate/);
});

test('a held alarm clears when the pull request is behind a red main with an open repair ticket', async () => {
  const s = setup({}, 'the host says blocked');
  s.db.kv('mainred:undefined', JSON.stringify({ red: true, ticket: null, since: 1_000_000 }));
  await s.look('merge-when-green');
  s.later(61);
  await s.look('merge-when-green');
  assert.equal(s.db.alarms('T').length, 1);
  const b = setup({ behind: true }, 'the host says blocked');
  b.db.upsertTicket({ id: 'R', source: 's', title: 'R', intent: 'open' });
  b.db.alarm({ key: 'merge-stuck:T', ticket: 'T', text: 'pull request 7 has not merged in 60 minutes: main is red', cause: 'held' });
  b.db.kv('mainred:undefined', JSON.stringify({ red: true, ticket: 'R', since: 1_000_000 }));
  await b.look('merge-when-green');
  assert.equal(b.db.alarms('T').length, 0, 'the wait is on the card, so the alarm goes');
});

test('a failing check the host does not require sends the run to a fix round, not to an hour of held alarm (OSS-5099)', async () => {
  const s = setup({}, 'unused');
  const fail = Object.assign(new Error('checks failed on pull request 7: lint'), { checksFailed: true, kind: 'checks-failed', failing: ['lint'] });
  const { waits } = builtins({ github: { armMerge: async () => {}, pr: async () => ({ state: 'open', conflicting: false, behind: false, checks: { failing: [], pending: [], cancelled: [] }, branch: 'b', head: 'h' }), checks: async () => ({}), mergeIfReady: async () => { throw fail; } } });
  const w = waits['github.pr.merged'];
  const ctx = { db: s.db, run: 'r', ticket: s.db.ticket('T'), outputs: { arm: 'armed' } };
  await (w.check ?? w)(ctx);
  s.later(11);
  await assert.rejects((w.check ?? w)(ctx), e => e.checksFailed && e.kind === 'checks-failed');
});

test('a held alarm goes when the pull request now conflicts or fails its checks, since it goes back to its build', async () => {
  for (const view of [{ conflicting: true }, { checks: { failing: ['gate'], pending: [], cancelled: [] } }]) {
    const s = setup(view, 'unused');
    s.db.alarm({ key: 'merge-stuck:T', ticket: 'T', text: 'pull request 7 has not merged in 60 minutes: the checks are fail', cause: 'held' });
    assert.equal(s.db.alarms('T').length, 1);
    await assert.rejects(s.look('armed'));
    assert.equal(s.db.alarms('T').length, 0, JSON.stringify(view));
  }
});

test('a required check with no run for the head is started again once after 5 minutes, and a restart is not repeated', async () => {
  let starts = 0;
  const s = setup({ checks: { failing: [], pending: [], missing: ['gate'], cancelled: [] } }, 'the host says blocked', { startChecks: async () => { starts++; return true; } });
  await s.look('armed');
  assert.equal(starts, 0);
  s.later(6);
  await s.look('armed');
  assert.equal(starts, 1);
  s.later(6);
  await s.look('armed');
  assert.equal(starts, 1);
});

// A wait step on its own, with what it said and when it asks to be read again.
const step = (view, hub = {}, outputs = { arm: 'merge-when-green' }) => {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'T', source: 's', title: 'T', intent: 'open' });
  db.startRun({ id: 'r', ticket: 'T', job: 'build' });
  db.setPr('r', 7);
  const pr = { state: 'open', conflicting: false, behind: false, checks: { failing: [], pending: [], cancelled: [] }, branch: 'b', head: 'h', ...view };
  const { waits } = builtins({ github: { slug: 'o/r', pr: async () => pr, checks: async () => ({}), armMerge: async () => 'merge-when-green', ...hub } });
  const w = waits['github.pr.merged'];
  const look = async () => { const ctx = { db, run: 'r', ticket: db.ticket('T'), outputs }; assert.equal(await (w.check ?? w)(ctx), false); return ctx; };
  // The delays it asks for, each look made when the one before it said.
  const delays = async count => { const out = []; for (let i = 0; i < count; i++) { const { soon } = await look(); if (soon === undefined) break; out.push(soon / 60000); t += soon; } return out; };
  return { db, pr, look, delays, later: m => { t += m * 60000; } };
};

test('a green pull request refused for something that passes is tried again, later each time, and the tries end', async () => {
  const s = step({});
  const delays = await s.delays(30);
  assert.deepEqual(delays.slice(0, 4), [0.5, 1, 2, 4]);
  assert.ok(delays.every(d => d <= 10) && delays.length < 16, String(delays));
  assert.match(s.db.alarms('T')[0].text, /has not merged in 60 minutes/);
  const u = step({}, { mergeIfReady: async () => 'the host says unknown' }, { arm: 'armed' });
  await u.look();
  u.later(10);
  assert.equal((await u.look()).soon, 30_000);
});

test('an unknown mergeable state changes nothing and is read again shortly', async () => {
  const s = step({ unknown: true }, { updateBranch: async () => assert.fail('updated on a guess'), armMerge: async () => assert.fail('armed on a guess') });
  const ctx = await s.look();
  assert.equal(ctx.soon, 30_000);
  assert.match(ctx.said.why, /not worked out yet/);
});

test('files that cannot be read wait for a spent limit, with the merge off, and else are tried again later each time', async () => {
  const off = [];
  const spent = Object.assign(new Error('rate limit'), { rateLimited: true, retryAt: 9_000_000 });
  const s = step({ armed: true }, { mainClash: async () => { throw spent; }, disarmMerge: async n => { off.push(n); } });
  await assert.rejects(s.look(), e => e === spent);
  assert.deepEqual(off, [7]);
  const u = step({ armed: true }, { mainClash: async () => { throw new Error('boom'); }, disarmMerge: async () => {} });
  assert.deepEqual((await u.delays(3)), [0.5, 1, 2]);
});

test('an armed merge the host turned off while main is red waits for the end of the red main', async () => {
  const s = step({ armed: false }, {}, { arm: 'armed' });
  s.db.kv('mainred:o/r', JSON.stringify({ red: true, since: 1 }));
  assert.equal((await s.look()).said.red, true);
});

test('a merge refused for its own checks is tried again shortly, later each time, and then ends', async () => {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'T', source: 's', title: 'T', intent: 'open', job: 'ship' });
  db.startRun({ id: 'r', ticket: 'T', job: 'ship' });
  db.setPr('r', 7);
  const runbook = { id: 'ship', steps: [{ id: 'merge', kind: 'code', run: 'merge' }] };
  const code = { merge: () => { throw Object.assign(new Error('the gate has not passed'), { notGreen: true, kind: 'transient' }); } };
  const delays = [];
  for (let i = 0; i < 12; i++) {
    await runJob(db, { run: 'r', runbook, ticket: db.ticket('T'), code, adapters: { github: { slug: 'o/r' } } });
    const at = db.waitingStep('r').output.until.at;
    if (!at) break;
    delays.push((at - t) / 60000);
    t = at;
  }
  assert.deepEqual(delays, [0.5, 1, 2, 4, 8, 10, 10, 10, 10]);
});

test('a check that still runs after the hour is cancelled and started again, once for each head', async () => {
  const restarts = [];
  const s = setup({ checks: { failing: [], pending: ['gate'], running: ['test (1/5)'], cancelled: [] } }, 'the host says blocked', { restartStuck: async n => { restarts.push(n); } });
  await s.look('armed');
  assert.deepEqual(restarts, []);
  s.later(61);
  await s.look('armed');
  s.later(5);
  await s.look('armed');
  assert.deepEqual(restarts, [7]);
  assert.match(s.db.alarms('T')[0].text, /checks still pending: gate/);
});

test('a check that is pending itself, with no running list, is also cancelled and started again after the hour', async () => {
  const restarts = [];
  const s = setup({ checks: { failing: [], pending: ['gate'], cancelled: [] } }, 'the host says blocked', { restartStuck: async n => { restarts.push(n); } });
  await s.look('armed');
  assert.deepEqual(restarts, []);
  s.later(61);
  await s.look('armed');
  s.later(5);
  await s.look('armed');
  assert.deepEqual(restarts, [7]);
});

test('looks at a pull request that stays behind on one head do not count as falling behind again and again', async () => {
  let head = 'h0', n = 0;
  const s = setup({ behind: true }, 'unused', { updateBranch: async () => { n++; } });
  const pr = { state: 'open', conflicting: false, behind: true, checks: { failing: [], pending: [], cancelled: [] }, branch: 'b' };
  const s2 = setup({}, 'unused', { pr: async () => ({ ...pr, head }), updateBranch: async () => { n++; } });
  for (let i = 0; i < 10; i++) { await s.look('armed'); s.later(1); }
  assert.equal(s.db.alarms('T').filter(a => a.cause === 'merge-stuck:behind-base').length, 0, 'one head read ten times is one fall');
  for (let i = 0; i < 10; i++) { head = `h${i}`; await s2.look('armed'); s2.later(1); }
  assert.equal(s2.db.alarms('T').filter(a => a.cause === 'merge-stuck:behind-base').length, 1, 'ten new heads are ten falls');
});
