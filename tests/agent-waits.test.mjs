// An agent run that must wait for other tickets ends with status waiting: they become its blockers and the run is withdrawn.
// Nothing is asked, so a status is never shown to the owner as a question, and a real question is untouched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob, executeRun } from '../src/runner.mjs';
import { holdReason } from '../src/router.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { parseResult } from '../adapters/agent/result.mjs';

const MAKE = { id: 'make', kind: 'agent', index: '/b.md' };
const waits = (on, reason = 'the owner said to wait behind them') => { throw Object.assign(new Error('agent waiting'), { kind: 'fatal', waiting: { on, reason } }); };
function world(act) {
  const db = open(':memory:');
  for (const id of ['T-2', 'T-3']) db.upsertTicket({ id, source: 'local', title: id, job: 'build', intent: 'open' });
  db.upsertTicket({ id: 'T-1', source: 'local', title: 'Pick the suggestions', job: 'build', intent: 'open' });
  const told = [];
  const adapters = { tracker: local({ db }), agent: { run: async ({ instructions }) => { told.push(instructions.join('\n')); return act(told.length); } } };
  db.startRun({ id: 'r', ticket: 'T-1', job: 'build' });
  const go = () => runJob(db, { run: 'r', runbook: { id: 'build', steps: [MAKE] }, ticket: db.ticket('T-1'), code: {}, waits: {}, adapters });
  return { db, go, told };
}

test('the RESULT line takes status waiting with the tickets it waits for', () => {
  assert.deepEqual(parseResult('RESULT: {"status":"waiting","result":"waits for the reviews","waitsOn":["T-2"]}').waitsOn, ['T-2']);
});

test('a run that waits links its blockers, asks nothing, and leaves the ticket ready behind them', async () => {
  const { db, go } = world(() => waits(['T-2', 'T-3', 'T-1']));
  const res = await go();
  assert.equal(res.state, 'withdrawn');
  assert.deepEqual(res.on, ['T-2', 'T-3'], 'the ticket never waits on itself');
  assert.equal(db.openQuestion('T-1'), null, 'no question for the owner');
  assert.deepEqual(db.ticket('T-1').blockers, ['T-2', 'T-3']);
});

test('the whole run ends withdrawn, and the ticket is ready, held by its new blockers', async () => {
  const { db } = world(() => waits(['T-2']));
  const engine = { adapters: { tracker: local({ db }), agent: { run: async () => waits(['T-2']) } }, runbooks: { build: { id: 'build', steps: [MAKE] } }, code: {}, waits: {}, rules: {}, policy: {} };
  const res = await executeRun(db, 'r', engine);
  assert.equal(res.state, 'cancelled');
  assert.equal(db.run('r').end_reason, 'withdrawn');
  assert.equal(db.ticket('T-1').stage, 'ready', 'a withdrawal is no stop');
  assert.equal(holdReason(db, db.ticket('T-1'))?.code, 'blocked');
  assert.equal(db.openQuestion('T-1'), null);
});

test('a wait that names no ticket goes back once, then fails the step', async () => {
  const { db, go, told } = world(n => (n === 1 ? waits([]) : waits([' '])));
  const res = await go();
  assert.equal(res.state, 'failed');
  assert.match(told[1], /named no ticket to wait for/);
  assert.equal(db.openQuestion('T-1'), null);
});

test('a real question with no choices is still asked', async () => {
  const { db, go } = world(() => { throw Object.assign(new Error('agent blocked'), { kind: 'fatal', blocked: true, question: { text: 'Which domain should the site use?', choices: [], suggestion: 'The one you own now', evidence: ['two are registered'], files: [], lost: [] } }); });
  const res = await go();
  assert.equal(res.state, 'waiting');
  assert.match(db.openQuestion('T-1').body.text, /Which domain/);
});

test('a wait on a ticket in no work stream is refused, and taken once the ticket has a parent', async () => {
  const lanes = [{ id: 'code', key: 'repo', values: ['app'], slots: 1, mode: 'live' }, { id: 'rest', catchAll: true, slots: 1, mode: 'live' }];
  const { db, told } = world(() => waits(['T-9']));
  db.upsertTicket({ id: 'P', source: 'local', title: 'Outcome', job: 'review', intent: 'open', repo: 'app' });
  db.upsertTicket({ id: 'T-9', source: 'local', title: 'Prerequisite', job: 'build', intent: 'open', repo: 'app' });
  let calls = 0;
  const agent = { run: async ({ instructions }) => {
    told.push(instructions.join('\n'));
    if (++calls === 2) db.upsertTicket({ id: 'T-9', source: 'local', parent: 'P' });
    return waits(['T-9']);
  } };
  const res = await runJob(db, { run: 'r', runbook: { id: 'build', steps: [MAKE] }, ticket: db.ticket('T-1'), code: {}, waits: {}, adapters: { tracker: local({ db }), agent }, rules: { lanes } });
  assert.match(told.at(-1), /T-9 is in no work stream/);
  assert.equal(res.state, 'withdrawn');
  assert.deepEqual(db.ticket('T-1').blockers, ['T-9']);
});

test('a wait that would make two outcomes wait on each other is refused, and no link is written', async () => {
  const { db, told } = world(() => waits(['B-1']));
  for (const [id, parent, blockers] of [['A', null, []], ['B', null, ['A']], ['B-1', 'B', []]]) db.upsertTicket({ id, parent, blockers, source: 'local', title: id, job: parent ? 'build' : 'review', intent: 'open' });
  db.upsertTicket({ id: 'T-1', source: 'local', parent: 'A' });
  let calls = 0;
  const agent = { run: async ({ instructions }) => { told.push(instructions.join('\n')); if (++calls > 1) return { status: 'done', result: 'left to the later outcome' }; return waits(['B-1']); } };
  await runJob(db, { run: 'r', runbook: { id: 'build', steps: [MAKE] }, ticket: db.ticket('T-1'), code: {}, waits: {}, adapters: { tracker: local({ db }), agent } });
  assert.match(told.at(-1), /would wait on each other/);
  assert.deepEqual(db.ticket('T-1').blockers ?? [], []);
});
