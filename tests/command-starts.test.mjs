// The `gh` commands started a minute are counted by the part that asks, not by the plumbing every command passes through.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callerIn, noteStart, startsByCaller, resetStarts, startsLine } from '../src/command-starts.mjs';

const stack = [
  'Error',
  '    at noteStart (file:///x/src/command-starts.mjs:30:5)',
  '    at runTree (file:///x/adapters/exec.mjs:39:5)',
  '    at kernelGh (file:///x/src/github-kernel.mjs:205:30)',
  '    at async pollPulls (file:///x/src/stale-prs.mjs:44:12)',
  '    at async tick (file:///x/bin/of.mjs:700:3)',
].join('\n');

test('the caller is the first frame outside the plumbing', () => {
  assert.equal(callerIn(stack), 'stale-prs.mjs:pollPulls');
  assert.equal(callerIn('Error\n    at runTree (file:///x/adapters/exec.mjs:39:5)'), 'unknown');
});

test('starts are counted by caller for whole minutes, gh only', () => {
  resetStarts();
  const t = Date.UTC(2026, 11, 30, 12, 0, 10);
  for (let i = 0; i < 6; i++) noteStart('gh', t + i * 1000, stack);
  noteStart('gh', t + 61_000, stack.replace('stale-prs', 'words'));
  noteStart('git', t, stack);
  const s = startsByCaller(2, t + 2 * 60_000);
  assert.equal(s.total, 7);
  assert.deepEqual(s.callers, [{ caller: 'stale-prs.mjs:pollPulls', n: 6 }, { caller: 'words.mjs:pollPulls', n: 1 }]);
  assert.equal(s.perMinute, 3.5);
  assert.match(startsLine(s), /stale-prs.mjs:pollPulls 6/);
});
