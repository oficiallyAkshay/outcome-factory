import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { deleteLeftovers } from '../src/leftover-branches.mjs';

// A fake GitHub adapter: each branch's tip and pull requests; it records the branches it deleted.
const facts = {
  'of/b-cd4a8a25abc2': { tip: 'a1', prs: [{ number: 1, state: 'MERGED', head: 'a1' }] },
  'of/b-4ed39c7bac26': { tip: 'b1', prs: [{ number: 2, state: 'OPEN', head: 'b1' }] },
  'of/b-ad567e4e8cd1': { tip: 'c1', prs: [{ number: 3, state: 'MERGED', head: 'c1' }] }, // a live run uses it
  'of/b-e51a27ff6c90': { tip: 'd2', prs: [{ number: 4, state: 'CLOSED', head: 'd1' }] }, // a commit the pull request lacks
  'of/b-96100a003ac1': { tip: 'e1', prs: [{ number: 5, state: 'CLOSED', head: 'e1' }] },
  'of/b-7d1326668317': { tip: 'f1', prs: [] },
  'main': { tip: 'm1', prs: [{ number: 9, state: 'MERGED', head: 'm1' }] },
  'feature/x': { tip: 'x1', prs: [{ number: 8, state: 'MERGED', head: 'x1' }] },
};
const hub = () => ({ gone: [], async branchFacts(b) { return facts[b] ?? { tip: null, prs: [] }; }, async deleteBranch(b) { this.gone.push(b); } });

test('a finished of/ branch is deleted; one with an open pull request, a live run, a newer commit or another name is kept with its reason', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-3', source: 'tracker', job: 'build', intent: 'open' });
  db.startRun({ id: 'r3', ticket: 'T-3', job: 'build' });
  const g = hub();
  const names = ['of/b-cd4a8a25abc2', 'of/b-4ed39c7bac26', 'of/b-ad567e4e8cd1', 'of/b-e51a27ff6c90', 'of/b-96100a003ac1', 'of/b-7d1326668317', 'of/b-3dd2fe2950b2', 'main', 'feature/x', 'of/../main'];
  const r = await deleteLeftovers(db, g, names);
  assert.deepEqual(g.gone, ['of/b-cd4a8a25abc2', 'of/b-96100a003ac1']);
  assert.deepEqual(r.deleted, ['of/b-cd4a8a25abc2', 'of/b-96100a003ac1']);
  const why = Object.fromEntries(r.kept.map(k => [k.branch, k.reason]));
  assert.match(why['of/b-4ed39c7bac26'], /open/);
  assert.match(why['of/b-ad567e4e8cd1'], /open run/);
  assert.match(why['of/b-e51a27ff6c90'], /last commit/);
  assert.match(why['of/b-7d1326668317'], /no pull request/);
  assert.match(why['of/b-3dd2fe2950b2'], /not on the remote/);
  assert.match(why.main, /does not start with of\//);
  assert.match(why['feature/x'], /does not start with of\//);
  assert.match(why['of/../main'], /not a branch name/);
});
