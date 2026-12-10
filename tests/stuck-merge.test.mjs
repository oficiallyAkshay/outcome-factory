import { test } from 'node:test';
import assert from 'node:assert/strict';
import { builtins } from '../src/steps.mjs';
import { open } from '../src/db.mjs';

const setup = (view, answer = 'merged') => {
  let t = 1_000_000, merged = 0;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'T', source: 's', title: 'T', intent: 'open' });
  db.startRun({ id: 'r', ticket: 'T', job: 'build' });
  db.setPr('r', 7);
  const pr = { state: 'open', conflicting: false, behind: false, checks: { failing: [], pending: [], cancelled: [] }, branch: 'b', head: 'h', ...view };
  const { waits } = builtins({ github: { pr: async () => pr, checks: async () => ({}), mergeIfReady: async () => { if (answer === 'merged') merged++; return answer; } } });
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
  const u = setup();
  await u.look(null);
  u.later(11);
  await u.look(null);
  assert.equal(u.merged(), 0);
});

test('the adapter merges only a pull request the host calls ready', async () => {
  const { github } = await import('../adapters/github.mjs');
  const calls = [];
  const g = github({ repo: 'o/r', run: async (cmd, args) => { calls.push(args.join(' ')); return args.includes('rate_limit') ? '{}' : JSON.stringify({ mergeStateStatus: 'BLOCKED' }); } });
  assert.equal(await g.mergeIfReady(7), 'the host says blocked');
  assert.equal(calls.filter(c => c.includes('pr merge')).length, 0);
});
