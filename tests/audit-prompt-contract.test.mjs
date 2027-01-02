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

const FILE_FIRST = 'Before you file, read the open tickets of this repository and those finished since this audit started. Read the substance of each ticket, not only its title. Do not file a finding that a ticket already covers: name that ticket in your result. Group what is left by root cause: one ticket for each root cause, and one ticket for the small leftovers. File once, at the end, into the open fix outcome of this audit when it has one.';

test('the prompt of an audit and of a design audit hold the filing instruction once, word for word', async () => {
  const { AUDIT_SHAPE } = await import('../src/audit-shape.mjs');
  assert.ok(AUDIT_SHAPE.endsWith(FILE_FIRST));
  for (const [file, title] of [['template/index/audit.md', 'Audit the lanes'], ['template/index/design-audit.md', 'Design audit of the shop']]) {
    let input;
    const run = async (cmd, args, opts) => { input = opts.input; return done; };
    const ticket = { id: 'A-1', title, body: 'y', repo: 'shop' };
    await cliAgent({ run, home: process.cwd() }).run({ step: { id: 'make' }, ticket, outputs: {}, runbook: { id: 'audit' }, index: file });
    assert.equal(input.split(FILE_FIRST).length - 1, 1, file);
  }
});

test('the prompt of an audit holds the open and just-finished tickets of its repository with their bodies, and no other', async () => {
  const audit = { id: 'A-1', title: 'Audit the shop', body: 'y', repo: 'shop', created: 1000, job: 'audit' };
  const rows = [audit,
    { id: 'T-1', title: 'Reject buttons sit at different heights', body: 'The cause is a fixed margin in the card.', repo: 'shop', job: 'build', intent: 'open', stage: 'ready' },
    { id: 'T-2', title: 'Rate limit wait', body: 'The wait ends too early.', repo: 'shop', job: 'build', intent: 'open', stage: 'done', updated: 2000 },
    { id: 'T-3', title: 'Old finished work', body: 'Before the audit.', repo: 'shop', job: 'build', intent: 'open', stage: 'done', updated: 10 },
    { id: 'T-4', title: 'Another repository', body: 'Other work.', repo: 'blog', job: 'build', intent: 'open', stage: 'ready' }];
  const real = Object.create(open(), { tickets: { value: () => rows }, ticket: { value: id => rows.find(t => t.id === id) } });
  let input;
  const run = async (cmd, args, opts) => { input = opts.input; return done; };
  await cliAgent({ run }).run({ step: { id: 'make' }, ticket: audit, outputs: {}, runbook: { id: 'audit' }, db: real });
  assert.match(input, /T-1 \(open\) "Reject buttons sit at different heights"\n  The cause is a fixed margin/);
  assert.match(input, /T-2 \(done\) "Rate limit wait"\n  The wait ends too early/);
  assert.doesNotMatch(input, /Old finished work|Another repository/);
});
