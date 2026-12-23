import test from 'node:test';
import assert from 'node:assert/strict';
import { canaryRepo } from '../src/proof-canary.mjs';

const stub = (failures, code = 405) => {
  const calls = [];
  let left = failures;
  const run = async (cmd, args) => {
    calls.push(args.join(' '));
    if (args.includes('PUT') && args.some(a => a.endsWith('/merge')) && left-- > 0) throw new Error(`gh: Base branch was modified. Review and try the merge again. (HTTP ${code})`);
    if (args.some(a => a.includes('git/ref/heads'))) return JSON.stringify({ object: { sha: 'abc' } });
    if (args.some(a => a.endsWith('/pulls'))) return JSON.stringify({ number: 7 });
    return 'null';
  };
  return { run, merges: () => calls.filter(c => c.endsWith('/merge')).length };
};
const sleeps = [];
const sleep = async ms => { sleeps.push(ms); };

test('the canary merge tries again after a 405 answer', async () => {
  const s = stub(1);
  const repo = canaryRepo('o/r', { run: s.run, sleep });
  assert.equal(await repo.merge('T-1', 'main'), 7);
  assert.equal(s.merges(), 2);
});

test('the canary merge tries again after a 409 answer, and gives up after 5 tries', async () => {
  const s = stub(9, 409);
  const repo = canaryRepo('o/r', { run: s.run, sleep });
  await assert.rejects(repo.merge('T-1', 'main'), /409/);
  assert.equal(s.merges(), 5);
});

test('another error is not tried again', async () => {
  const s = stub(9, 422);
  const repo = canaryRepo('o/r', { run: s.run, sleep });
  await assert.rejects(repo.merge('T-1', 'main'), /422/);
  assert.equal(s.merges(), 1);
});
