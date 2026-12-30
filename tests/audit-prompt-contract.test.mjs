// An audit's first prompt names the two fields its done result owes ("skill", "parts"), so the end check never has to send it back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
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

test('the prompt of an audit run again names the open fix outcomes of its round and their lines with no ticket', async () => {
  const round = { id: 'R-1', title: 'Round', job: 'review', intent: 'open' };
  const fix = { id: 'F-1', title: 'Fixes of the audit', job: 'review', parent: 'R-1', intent: 'open' };
  const audit = { id: 'A-1', title: 'Audit the lanes', body: 'y', parent: 'R-1', job: 'audit' };
  const real = open();
  for (const t of [round, fix, audit, { id: 'T-9', title: 'Serve line one', parent: 'F-1', line: 1, job: 'build', intent: 'open' }]) real.upsertTicket({ source: 't', body: 'x', ...t });
  const db = Object.create(real, { lines: { value: id => (id === 'F-1' ? [{ line: 1, text: 'The core names no adapter', state: 'open' }, { line: 2, text: 'Footer text meets contrast', state: 'open' }, { line: 3, text: 'Done one', state: 'met' }] : []) } });
  let input;
  const run = async (cmd, args, opts) => { input = opts.input; return done; };
  await cliAgent({ run }).run({ step: { id: 'make' }, ticket: audit, outputs: {}, runbook: { id: 'audit' }, db });
  assert.match(input, /already holds fix outcomes from earlier runs/);
  assert.match(input, /F-1 "Fixes of the audit": line 1 \(The core names no adapter\); line 2 \(Footer text meets contrast\) has no ticket/);
  assert.doesNotMatch(input, /Done one/);
});
