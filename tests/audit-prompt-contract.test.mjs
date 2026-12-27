// An audit's first prompt names the two fields its done result owes ("skill", "parts"), so the end check never has to send it back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { AUDIT_RESULT, auditFaults } from '../src/audit-shape.mjs';

const done = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'RESULT: {"status":"done","result":"ok"}', usage: {}, total_cost_usd: 0 });
async function promptFor(ticket, runbook) {
  let input;
  const run = async (cmd, args, opts) => { input = opts.input; return done; };
  const db = { tickets: () => [ticket], ticket: () => ticket };
  await cliAgent({ run }, { db }).run({ step: { id: 'make' }, ticket, outputs: {}, runbook });
  return input;
}

test('the prompt of an audit run names "skill" and "parts"; a build prompt does not', async () => {
  const audit = await promptFor({ id: 'T-1', title: 'Audit the lanes', body: 'y' }, { id: 'audit' });
  assert.ok(audit.includes(AUDIT_RESULT));
  assert.match(AUDIT_RESULT, /"skill"[\s\S]*"parts"/);
  const build = await promptFor({ id: 'T-2', title: 'Fix x', body: 'y' }, { id: 'build' });
  assert.ok(!build.includes(AUDIT_RESULT));
});

test('a result that follows the named shape has no audit fault', () => {
  assert.deepEqual(auditFaults({ skill: 'pins/abc', parts: [{ part: 'a', ran: 'read it' }] }), { faults: [], needs: [] });
});
