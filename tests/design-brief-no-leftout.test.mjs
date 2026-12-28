// A step of the design runbook before its build step writes a brief, a drawing, a review or a question, never code. Its done result
// needs no `leftOut` list: only the build step and the steps after it give one. A brief that ended done without the list was sent back
// again and again and then failed with the code result-field.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cliAgent } from '../adapters/agent/cli.mjs';

const said = result => `${JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' })}\n${JSON.stringify({ type: 'result', subtype: 'success', result, session_id: 's1', total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 } })}\n`;
const DESIGN = { id: 'design', steps: [
  { id: 'brief', kind: 'agent' }, { id: 'draw', kind: 'agent' }, { id: 'build', kind: 'agent' },
  { id: 'land', kind: 'agent', when: 'github.unlanded', session: 'build' }, { id: 'landed', kind: 'wait', until: 'github.pr.merged' },
] };
const NO_LIST = `RESULT: ${JSON.stringify({ status: 'done', result: 'brief written' })}`;
const run = (step, replies = [NO_LIST]) => {
  const calls = [];
  const a = cliAgent({ run: async (cmd, args, opts) => { calls.push(opts.input); return said(replies[Math.min(calls.length - 1, replies.length - 1)]); } });
  return { calls, go: () => a.run({ step, runbook: DESIGN, ticket: { id: 'T-1', title: 't' }, outputs: {} }) };
};

for (const id of ['brief', 'draw']) {
  test(`the ${id} step of the design runbook ends done with no leftOut list and is not sent back`, async () => {
    const { calls, go } = run({ id });
    const r = await go();
    assert.equal(r.status, 'done');
    assert.equal(calls.length, 1);
  });
}

test('the build step of the design runbook still needs its leftOut list', async () => {
  const { calls, go } = run({ id: 'build' }, [NO_LIST, `RESULT: ${JSON.stringify({ status: 'done', result: 'ok', leftOut: [] })}`]);
  const r = await go();
  assert.deepEqual(r.leftOut, []);
  assert.equal(calls.length, 2);
  assert.match(calls[1], /\$\.leftOut: required/);
});
