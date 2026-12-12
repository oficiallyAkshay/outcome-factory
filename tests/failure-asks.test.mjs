// A failed run asks "Try again" or "Drop it" and never cancels its ticket by itself (owner, 2026-12-10).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { executeRun, bundleOf } from '../src/runner.mjs';
import { answer } from '../src/questions.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';

const T = (id, job) => ({ id, source: 'test', job, outcome: 'a' });
const build = { id: 'build', steps: [{ id: 'work', kind: 'agent', index: 'build.md' }] };
const crash = { id: 'crash', steps: [{ id: 'push', kind: 'code', run: 'push' }] };

function start(db, id, runbook) {
  db.upsertTicket(T(id, runbook.id));
  assert.ok(db.startRun({ id: `r-${id}`, ticket: id, job: runbook.id, runbook: bundleOf({ [runbook.id]: runbook }, runbook.id) }));
  return `r-${id}`;
}
const again = (db, run) => assert.ok(db.moveRun(run, ['waiting'], 'running', { claimUntil: db.now() + 60_000 }));
const failedWith = (fields = {}) => Object.assign(new Error('agent failed: the API has no such endpoint'), { kind: 'fatal', failed: { reason: 'the API has no such endpoint', tried: 'the v1 and v2 routes', suggestion: 'use the export file', ...fields } });

test('an agent that could not finish asks Try again or Drop it, with its reason, what it tried and what it recommends', async () => {
  const db = open(':memory:');
  const run = start(db, 'A-1', build);
  const res = await executeRun(db, run, { runbooks: { build }, adapters: { agent: { run: async () => { throw failedWith(); } } } });
  assert.equal(res.state, 'waiting', JSON.stringify(res));
  assert.equal(db.run(run).state, 'waiting');
  assert.notEqual(db.ticket('A-1').stage, 'stopped', 'no Canceled before he answers');
  assert.equal(db.ticket('A-1').stage, 'waiting');
  const q = db.openQuestion('A-1').body;
  assert.match(q.text, /could not finish this: the API has no such endpoint/);
  assert.deepEqual(q.choices.map(c => c.label), ['Try again', 'Drop it']);
  assert.equal(q.suggestion, 'use the export file');
  assert.ok(q.evidence.some(e => /Tried: the v1 and v2 routes/.test(e)));
});

test('Try again reruns the step with the owner note; Drop it stops the ticket', async () => {
  const db = open(':memory:');
  const run = start(db, 'A-2', build);
  const told = [];
  let fail = true;
  const agent = { run: async ({ instructions }) => { told.push(instructions); if (fail) throw failedWith(); return { status: 'done', result: 'ok' }; } };
  await executeRun(db, run, { runbooks: { build }, adapters: { agent } });
  const round = db.openQuestion('A-2').round;
  assert.ok(answer(db, 'A-2', { round, choice: 'Try again', text: 'read the export file instead' }));
  fail = false;
  again(db, run);
  const res = await executeRun(db, run, { runbooks: { build }, adapters: { agent } });
  assert.equal(res.state, 'done', JSON.stringify(res));
  assert.ok(told.at(-1).some(i => /read the export file instead/.test(i)), 'the agent gets his note');

  const run2 = start(db, 'A-3', build);
  fail = true;
  await executeRun(db, run2, { runbooks: { build }, adapters: { agent } });
  assert.ok(answer(db, 'A-3', { round: db.openQuestion('A-3').round, choice: 'Drop it' }));
  again(db, run2);
  const calls = told.length;
  const dropped = await executeRun(db, run2, { runbooks: { build }, adapters: { agent } });
  assert.equal(dropped.state, 'failed');
  assert.equal(told.length, calls, 'Drop it runs nothing');
  assert.equal(db.ticket('A-3').stage, 'stopped', 'stopped is what the tracker writes as Canceled');
  assert.equal(db.openQuestion('A-3'), null, 'no second question');
});

test('typed words drop the work only when they are the whole Drop it label; other words are a try that keeps them', async () => {
  const db = open(':memory:');
  const told = [];
  const agent = { run: async ({ instructions }) => { told.push(instructions); throw failedWith(); } };
  const said = async (id, text) => {
    const run = start(db, id, build);
    await executeRun(db, run, { runbooks: { build }, adapters: { agent } });
    assert.ok(answer(db, id, { round: db.openQuestion(id).round, text }));
    again(db, run);
    const calls = told.length;
    const res = await executeRun(db, run, { runbooks: { build }, adapters: { agent } });
    return { ...res, ran: told.length - calls };
  };
  const words = 'Please do not drop it, try the other branch';
  const tried = await said('T-1', words);
  assert.notEqual(db.ticket('T-1').stage, 'stopped', 'his words are not Drop it');
  assert.ok(tried.ran > 0, 'the step runs again');
  assert.ok(told.at(-1).some(i => i.includes(words)), 'the agent gets his words');
  assert.equal(tried.state, 'waiting', JSON.stringify(tried));
  for (const [id, text] of [['T-2', 'Drop it'], ['T-3', 'drop it.']]) {
    const dropped = await said(id, text);
    assert.equal(dropped.state, 'failed', text);
    assert.equal(dropped.ran, 0, `${text} runs nothing`);
    assert.equal(db.ticket(id).stage, 'stopped', text);
  }
});

test('an answer of Please do not drop it, try the other branch is a try even when it comes in as the choice; the picked Drop it still drops', async () => {
  const db = open(':memory:');
  const agent = { run: async () => { throw failedWith(); } };
  const said = async (id, choice) => {
    const run = start(db, id, build);
    await executeRun(db, run, { runbooks: { build }, adapters: { agent } });
    assert.ok(answer(db, id, { round: db.openQuestion(id).round, choice }));
    again(db, run);
    return executeRun(db, run, { runbooks: { build }, adapters: { agent } });
  };
  const tried = await said('P-1', 'Please do not drop it, try the other branch');
  assert.equal(tried.state, 'waiting', JSON.stringify(tried));
  assert.notEqual(db.ticket('P-1').stage, 'stopped', 'words with drop it inside are not Drop it');
  for (const [id, choice] of [['P-2', 'Drop it'], ['P-3', 'drop it!']]) {
    assert.equal((await said(id, choice)).state, 'failed', choice);
    assert.equal(db.ticket(id).stage, 'stopped', choice);
  }
});

test('the Try again and Drop it choices say what happens to the ticket and its work', async () => {
  const { failureQuestion } = await import('../src/failure.mjs');
  for (const q of [failureQuestion({ error: 'x', failed: { reason: 'x' } }), failureQuestion({ error: 'x' })]) {
    const [tryIt, drop] = q.choices;
    assert.match(tryIt.description, /^The ticket runs .* again .*\. Its work continues\.$/);
    assert.equal(drop.description, 'The ticket closes as Canceled. Its work stops, and you must reopen it to continue.');
  }
});

test('a failed result without what was tried or a recommendation is asked for once, then still asked as a question', async () => {
  const db = open(':memory:');
  const run = start(db, 'A-4', build);
  const told = [];
  const agent = { run: async ({ instructions }) => { told.push(instructions); throw failedWith({ tried: null, suggestion: null }); } };
  const res = await executeRun(db, run, { runbooks: { build }, adapters: { agent } });
  assert.equal(told.length, 2, 'asked for the missing parts once');
  assert.ok(told[1].some(i => /left out what you tried/.test(i)));
  assert.equal(res.state, 'waiting');
  assert.match(db.openQuestion('A-4').body.text, /could not finish this/);
});

test('a run that keeps breaking asks after its retries; outages and rate limits ask nothing', async () => {
  const db = open(':memory:');
  const run = start(db, 'B-1', crash);
  const short = await executeRun(db, run, { runbooks: { crash }, policy: { transientTries: 2 }, code: { push: () => { throw Object.assign(new Error('the reply was cut short'), { kind: 'transient' }); } } });
  assert.equal(short.kind, 'transient', 'the first short fault is a retry');
  assert.equal(db.openQuestion('B-1'), null);
  again(db, run);
  const res = await executeRun(db, run, { runbooks: { crash }, policy: { transientTries: 2 }, code: { push: () => { throw Object.assign(new Error('the reply was cut short'), { kind: 'transient' }); } } });
  assert.equal(res.state, 'waiting');
  assert.notEqual(db.ticket('B-1').stage, 'stopped');
  assert.match(db.openQuestion('B-1').body.text, /keeps breaking: the reply was cut short/);

  const run2 = start(db, 'B-2', crash);
  for (let i = 0; i < 5; i++) {
    const r = await executeRun(db, run2, { runbooks: { crash }, policy: { transientTries: 1 }, code: { push: () => { throw Object.assign(new Error('rate limited'), { rateLimited: true }); } } });
    assert.equal(r.kind, 'transient');
    again(db, run2);
  }
  assert.equal(db.openQuestion('B-2'), null, 'a rate limit keeps waiting and asks nothing');
});

test('the same fault on three tickets makes one question, and its answer applies to all of them', async () => {
  const db = open(':memory:');
  const runs = ['C-1', 'C-2', 'C-3'].map(id => start(db, id, crash));
  let broken = true;
  const ran = [];
  const code = { push: ({ ticket }) => { ran.push(ticket.id); if (broken) throw new Error(`step cut off 3 times on ${ticket.id}`); return 'ok'; } };
  for (const r of runs) assert.equal((await executeRun(db, r, { runbooks: { crash }, code })).state, 'waiting');
  assert.equal(db.openQuestionIds().length, 1, 'one question');
  assert.equal(db.openQuestionIds()[0], 'C-1');
  for (const id of ['C-2', 'C-3']) assert.notEqual(db.ticket(id).stage, 'stopped');
  // Before the answer the joined runs only wait.
  again(db, runs[1]);
  assert.equal((await executeRun(db, runs[1], { runbooks: { crash }, code })).state, 'waiting');
  assert.equal(ran.length, 3);
  assert.ok(answer(db, 'C-1', { round: db.openQuestion('C-1').round, choice: 'Try again' }));
  broken = false;
  for (const r of runs) { if (db.run(r).state === 'waiting') again(db, r); assert.equal((await executeRun(db, r, { runbooks: { crash }, code })).state, 'done'); }
  assert.deepEqual(ran.slice(3).sort(), ['C-1', 'C-2', 'C-3']);
});

test('Drop it on the shared question stops every ticket it holds', async () => {
  const db = open(':memory:');
  const runs = ['D-1', 'D-2', 'D-3'].map(id => start(db, id, crash));
  const code = { push: () => { throw new Error('agent gave no RESULT line'); } };
  for (const r of runs) await executeRun(db, r, { runbooks: { crash }, code });
  assert.ok(answer(db, 'D-1', { round: db.openQuestion('D-1').round, choice: 'Drop it' }));
  for (const r of runs) { again(db, r); assert.equal((await executeRun(db, r, { runbooks: { crash }, code })).state, 'failed'); }
  assert.deepEqual(['D-1', 'D-2', 'D-3'].map(id => db.ticket(id).stage), ['stopped', 'stopped', 'stopped']);
});

test('the CLI agent passes a failed result on with its reason, what it tried and its recommendation', async () => {
  const line = 'RESULT: {"status":"failed","result":"no endpoint","tried":["v1","v2"],"suggestion":"use the export"}';
  const agent = cliAgent({ preset: 'claude-code', cmd: 'x', output: 'text', run: async () => line });
  const e = await agent.run({ ticket: { id: 'E-1', title: 't' } }).catch(x => x);
  assert.deepEqual(e.failed, { reason: 'no endpoint', tried: 'v1; v2', suggestion: 'use the export' });
});

test('the controller holds the joined runs until the shared question is answered, then runs them all', async () => {
  const { createController } = await import('../src/controller.mjs');
  const db = open(':memory:');
  let broken = true;
  const ran = [];
  const c = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 3 }], slots: 3, runbooks: { crash }, code: { push: ({ ticket }) => { ran.push(ticket.id); if (broken) throw new Error('disk image is malformed in worktree'); return 'ok'; } } });
  for (const id of ['F-1', 'F-2', 'F-3']) db.upsertTicket(T(id, 'crash'));
  await c.tick(); await c.settle();
  assert.equal(ran.length, 3);
  assert.equal(db.openQuestionIds().length, 1, 'one question for the three');
  await c.tick(); await c.settle();
  assert.equal(ran.length, 3, 'nothing runs again before the answer');
  const [first] = db.openQuestionIds();
  assert.ok(answer(db, first, { round: db.openQuestion(first).round, choice: 'Try again' }));
  broken = false;
  await c.tick(); await c.settle();
  assert.deepEqual(ran.slice(3).sort(), ['F-1', 'F-2', 'F-3']);
  assert.deepEqual(['F-1', 'F-2', 'F-3'].map(id => db.ticket(id).stage), ['done', 'done', 'done']);
});

test('a failure whose question cannot be stored waits with one alarm and asks on the next pass, never ending as failed', async () => {
  const db = open(':memory:');
  const run = start(db, 'C-1', build);
  let broken = true;
  const forRun = db.forRun.bind(db);
  db.forRun = (...a) => { const h = forRun(...a); h.openQuestion = (...b) => { if (broken) throw new Error('the questions table refused the write'); return db.openQuestion(...b); }; return h; };
  const res = await executeRun(db, run, { runbooks: { build }, adapters: { agent: { run: async () => { throw failedWith(); } } } });
  assert.equal(res.state, 'waiting', JSON.stringify(res));
  assert.equal(db.run(run).state, 'waiting');
  assert.notEqual(db.ticket('C-1').stage, 'stopped', 'no Canceled without his Drop it');
  assert.equal(db.openQuestion('C-1'), null);
  const alarms = db.alarms().filter(a => a.key === `engine:ask:${run}`);
  assert.equal(alarms.length, 1);
  assert.match(alarms[0].text, /could not be asked.*the questions table refused the write/);
  broken = false;
  again(db, run);
  const next = await executeRun(db, run, { runbooks: { build }, adapters: { agent: { run: async () => { throw new Error('the agent must not run again before he answers'); } } } });
  assert.equal(next.state, 'waiting', JSON.stringify(next));
  assert.match(db.openQuestion('C-1').body.text, /could not finish this: the API has no such endpoint/);
  assert.equal(db.alarms().filter(a => a.key === `engine:ask:${run}`).length, 0, 'the alarm clears once the question is stored');
});

// "Try again" on a wait that sends work back to an agent step is a new agent round, not another look at the same conflict (owner, 2026-12-10).
test('Try again on a wait whose redo count is spent runs a new agent round with his words, and asks again only after it', async () => {
  const db = open(':memory:');
  const merge = { id: 'merge', steps: [{ id: 'make', kind: 'agent', index: 'make.md' }, { id: 'merged', kind: 'wait', until: 'merged', onConflict: 'make', maxRedo: 1 }] };
  const run = start(db, 'W-1', merge);
  let rounds = 0;
  const agent = { run: async () => { rounds++; return { status: 'done', result: 'ok' }; } };
  const waits = { merged: () => { throw Object.assign(new Error('pull request 7 conflicts with main'), { conflict: true, kind: 'conflict' }); } };
  const engine = { runbooks: { merge }, adapters: { agent }, waits };
  const pass = () => { if (db.run(run).state === 'waiting') again(db, run); return executeRun(db, run, engine); };
  const first = await executeRun(db, run, engine);
  assert.equal(first.redo, 'make', 'the first conflict takes the one redo');
  for (let i = 0; i < 4 && !db.openQuestion('W-1'); i++) await pass();
  const q1 = db.openQuestion('W-1');
  assert.match(q1.body.text, /keeps breaking/, 'the redo count is spent: he is asked');
  const before = rounds;
  assert.ok(answer(db, 'W-1', { round: q1.round, choice: 'Try again', text: 'fix the blocker and try again' }));
  const res = await pass();
  assert.equal(res.redo, 'make', 'his answer sends the run back to the agent step');
  assert.equal(db.openQuestion('W-1'), null, 'no new question before the agent round has run');
  assert.equal(rounds, before, 'the agent has not run yet');
  const sent = db.entries('W-1', 'instruction').filter(x => x.key.startsWith(`redo:${run}:merge/merged:`)).at(-1);
  assert.match(sent.body.text, /pull request 7 conflicts with main/);
  assert.match(sent.body.text, /fix the blocker and try again/, 'his words are in the instruction');
  for (let i = 0; i < 4 && !db.openQuestion('W-1'); i++) await pass();
  assert.equal(rounds, before + 2, 'his round ran, then the count (1) started again and its one redo ran');
  const q2 = db.openQuestion('W-1');
  assert.ok(q2 && q2.round !== q1.round, 'the wait failed again after the round: he is asked again');
});
