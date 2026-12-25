// A failed run asks "Try again" or "Drop it" and never cancels its ticket by itself (owner, 2026-12-10).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { executeRun, bundleOf } from '../src/runner.mjs';
import { answer } from '../src/questions.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { NO_BROWSER } from '../src/signed-in-browser.mjs';

const T = (id, job) => ({ id, source: 'test', job, outcome: 'a' });
const build = { id: 'build', steps: [{ id: 'work', kind: 'agent', index: 'build.md' }] };
const crash = { id: 'crash', steps: [{ id: 'push', kind: 'code', run: 'push' }] };

function start(db, id, runbook) {
  db.upsertTicket(T(id, runbook.id));
  assert.ok(db.startRun({ id: `r-${id}`, ticket: id, job: runbook.id, runbook: bundleOf({ [runbook.id]: runbook }, runbook.id) }));
  return `r-${id}`;
}
const again = (db, run) => assert.ok(db.moveRun(run, ['waiting'], 'running', { claimUntil: db.now() + 60_000 }));
const failedWith = (fields = {}) => Object.assign(new Error('agent failed: the API has no such endpoint'), { kind: 'fatal', class: 'owner', failed: { reason: 'the API has no such endpoint', tried: 'the v1 and v2 routes', suggestion: 'use the export file', ...fields } });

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

test('a run that keeps breaking is retried, then held with one alarm and no question; outages and rate limits ask nothing', async () => {
  const db = open(':memory:');
  const run = start(db, 'B-1', crash);
  const short = await executeRun(db, run, { runbooks: { crash }, policy: { transientTries: 2 }, code: { push: () => { throw Object.assign(new Error('the reply was cut short'), { kind: 'transient' }); } } });
  assert.equal(short.kind, 'transient', 'the first short fault is a retry');
  assert.equal(db.openQuestion('B-1'), null);
  // Its short-fault tries spent, the break has no cause found: the step runs again limits.unknownTries times, then asks (no fix outcome here).
  let res, retries = 0;
  for (let i = 0; i < 12; i++) {
    again(db, run);
    res = await executeRun(db, run, { runbooks: { crash }, policy: { transientTries: 2 }, code: { push: () => { throw Object.assign(new Error('the reply was cut short'), { kind: 'transient' }); } } });
    if (res.kind === 'retry') retries++;
  }
  assert.equal(retries, 3, 'three reruns with no question first');
  assert.equal(res.state, 'waiting');
  assert.notEqual(db.ticket('B-1').stage, 'stopped');
  assert.equal(db.openQuestion('B-1'), null, 'no place to file a fix: held, never asked');
  assert.match(db.alarms().find(a => a.key === 'engine:stuck:B-1:crash/push').text, /no cause/);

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
  // The same error word for word: a text that differs only in a number is another break (OSS-3451).
  const code = { push: ({ ticket }) => { ran.push(ticket.id); if (broken) throw Object.assign(new Error('step cut off 3 times'), { class: 'owner' }); return 'ok'; } };
  const policy = { unknownTries: 0 }; // the shared question itself: the reruns of a break with no cause found are off
  for (const r of runs) assert.equal((await executeRun(db, r, { runbooks: { crash }, code, policy })).state, 'waiting');
  assert.equal(db.openQuestionIds().length, 1, 'one question');
  assert.equal(db.openQuestionIds()[0], 'C-1');
  for (const id of ['C-2', 'C-3']) assert.notEqual(db.ticket(id).stage, 'stopped');
  // Before the answer the joined runs only wait.
  again(db, runs[1]);
  assert.equal((await executeRun(db, runs[1], { runbooks: { crash }, code, policy })).state, 'waiting');
  assert.equal(ran.length, 3);
  assert.ok(answer(db, 'C-1', { round: db.openQuestion('C-1').round, choice: 'Try again' }));
  broken = false;
  for (const r of runs) { if (db.run(r).state === 'waiting') again(db, r); assert.equal((await executeRun(db, r, { runbooks: { crash }, code, policy })).state, 'done'); }
  assert.deepEqual(ran.slice(3).sort(), ['C-1', 'C-2', 'C-3']);
});

test('Drop it on the shared question stops every ticket it holds', async () => {
  const db = open(':memory:');
  const runs = ['D-1', 'D-2', 'D-3'].map(id => start(db, id, crash));
  // A crash, not a RESULT line of the wrong shape: a shape fault is the agent's own and never shares a question.
  const code = { push: () => { throw Object.assign(new Error('step cut off 3 times'), { class: 'owner' }); } }, policy = { unknownTries: 0 };
  for (const r of runs) await executeRun(db, r, { runbooks: { crash }, code, policy });
  assert.ok(answer(db, 'D-1', { round: db.openQuestion('D-1').round, choice: 'Drop it' }));
  for (const r of runs) { again(db, r); assert.equal((await executeRun(db, r, { runbooks: { crash }, code, policy })).state, 'failed'); }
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
  const c = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 3 }], slots: 3, runbooks: { crash }, policy: { unknownTries: 0 }, code: { push: ({ ticket }) => { ran.push(ticket.id); if (broken) throw Object.assign(new Error('disk image is malformed in worktree'), { class: 'owner' }); return 'ok'; } } });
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

test('a failure whose question cannot be stored waits with one alarm, runs its step again on the next pass and asks then, never ending as failed', async () => {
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
  const alarms = db.alarms().filter(a => a.key === 'engine:stuck:C-1:build/work');
  assert.equal(alarms.length, 1);
  assert.match(alarms[0].text, /keeps failing.*the questions table refused the write/);
  assert.equal(db.waitingStep(run).output.until.kind, 'time', 'the hold names the time its step runs again');
  broken = false;
  again(db, run);
  let ran = 0;
  const next = await executeRun(db, run, { runbooks: { build }, adapters: { agent: { run: async () => { ran++; throw failedWith(); } } } });
  assert.equal(next.state, 'waiting', JSON.stringify(next));
  assert.equal(ran, 1, 'the held step runs again, and its new failure is asked');
  assert.match(db.openQuestion('C-1').body.text, /could not finish this: the API has no such endpoint/);
  assert.equal(db.alarms().filter(a => a.key === 'engine:stuck:C-1:build/work').length, 1, 'the alarm of the held step stays across runs until the step passes or the ticket ends');
});

// "Try again" on a wait that sends work back to an agent step is a new agent round, not another look at the same conflict (owner, 2026-12-10).
test('Try again on a wait whose redo count is spent runs a new agent round with his words, and asks again only after it', async () => {
  const db = open(':memory:');
  const merge = { id: 'merge', steps: [{ id: 'make', kind: 'agent', index: 'make.md' }, { id: 'merged', kind: 'wait', until: 'merged', onConflict: 'make', maxRedo: 1 }] };
  const run = start(db, 'W-1', merge);
  let rounds = 0;
  const agent = { run: async () => { rounds++; return { status: 'done', result: 'ok' }; } };
  // Failed checks: a conflict has rounds of its own and never asks by itself (see the conflict tests below).
  const waits = { merged: () => { throw Object.assign(new Error('checks failed on pull request 7: test'), { checksFailed: true, kind: 'checks-failed', class: 'owner' }); } };
  const engine = { runbooks: { merge }, adapters: { agent }, waits };
  const pass = () => { if (db.run(run).state === 'waiting') again(db, run); return executeRun(db, run, engine); };
  const first = await executeRun(db, run, engine);
  assert.equal(first.redo, 'make', 'the first failure takes the one redo');
  for (let i = 0; i < 4 && !db.openQuestion('W-1'); i++) await pass();
  const q1 = db.openQuestion('W-1');
  assert.match(q1.body.text, /keeps failing/, 'the redo count is spent: he is asked');
  const before = rounds;
  assert.ok(answer(db, 'W-1', { round: q1.round, choice: 'Try again', text: 'fix the blocker and try again' }));
  const res = await pass();
  assert.equal(res.redo, 'make', 'his answer sends the run back to the agent step');
  assert.equal(db.openQuestion('W-1'), null, 'no new question before the agent round has run');
  assert.equal(rounds, before, 'the agent has not run yet');
  const sent = db.entries('W-1', 'instruction').filter(x => x.key.startsWith(`redo:${run}:merge/merged:`)).at(-1);
  assert.match(sent.body.text, /checks failed on pull request 7/);
  assert.match(sent.body.text, /fix the blocker and try again/, 'his words are in the instruction');
  for (let i = 0; i < 4 && !db.openQuestion('W-1'); i++) await pass();
  assert.equal(rounds, before + 2, 'his round ran, then the count (1) started again and its one redo ran');
  const q2 = db.openQuestion('W-1');
  assert.ok(q2 && q2.round !== q1.round, 'the wait failed again after the round: he is asked again');
});

// One writer for owner questions: a question that repeats the last one he answered with one of its choices, on the same state, is not
// written, by any path. The state is the ticket's text, which of its steps are done, and each agent round (owner, 2026-12-10: one
// ticket was asked five times in three minutes while nothing changed).
test('a pull request that keeps the same failure asks one question per answer, and asks again only after a change', async () => {
  const db = open(':memory:');
  const pr = { id: 'pr', steps: [{ id: 'make', kind: 'agent', index: 'make.md' }, { id: 'merged', kind: 'wait', until: 'merged' }] };
  const run = start(db, 'Q-1', pr);
  let rounds = 0, looks = 0;
  const engine = { runbooks: { pr }, adapters: { agent: { run: async () => { rounds++; return { status: 'done', result: 'ok' }; } } },
    waits: { merged: () => { looks++; throw Object.assign(new Error(`checks failed on pull request 7: test (run ${looks})`), { checksFailed: true, kind: 'checks-failed', class: 'owner' }); } } };
  const pass = () => { if (db.run(run).state === 'waiting') again(db, run); return executeRun(db, run, engine); };
  const asked = () => db.entries('Q-1', 'question').length, answered = () => db.entries('Q-1', 'answer').length;
  await pass();
  assert.equal(asked(), 1, 'the failure is asked');
  for (let i = 0; i < 5; i++) {
    const q = db.openQuestion('Q-1');
    if (q) assert.ok(answer(db, 'Q-1', { round: q.round, choice: 'Try again' }));
    await pass();
    assert.ok(asked() <= answered(), `one question per answer: ${asked()} questions, ${answered()} answers`);
  }
  assert.equal(asked(), 1, 'the same failure on the same state is not asked again');
  assert.equal(rounds, 1, 'no agent round ran');
  assert.equal(looks, 6, 'his Try again looked once more, then each pass past a hold runs the step itself again (the controller times the passes)');
  assert.equal(db.waitingStep(run).output.until.kind, 'time', 'the hold names the time its step runs again');
  assert.equal(db.run(run).state, 'waiting');
  assert.match(db.alarms().find(a => a.key === `engine:stuck:Q-1:pr/merged`)?.text ?? '', /same way after your answer to question 1/);
  db.upsertTicket({ ...T('Q-1', 'pr'), body: 'Use the other test data.' });
  await pass();
  assert.equal(asked(), 2, 'a change to the ticket asks again');
  assert.ok(db.openQuestion('Q-1'));
});

test('every path that writes a question goes through the one writer and its repeat refusal', async () => {
  const { ask } = await import('../src/questions.mjs');
  const db = open(':memory:');
  const run = start(db, 'Q-2', build);
  const q = { need: { kind: 'ticket' }, text: 'Use the export file?', choices: [{ label: 'Yes', description: 'The work uses it.' }, { label: 'No', description: 'Nothing changes.' }], suggestion: 'Yes', evidence: ['e'] };
  assert.equal(ask(db, 'Q-2', q), 1);
  assert.ok(answer(db, 'Q-2', { round: 1, choice: 'Yes' }));
  const raw = { ticket: 'Q-2', kind: 'question', round: 2, key: 'q:Q-2:2', body: { text: q.text, choices: q.choices, suggestion: 'Yes', evidence: ['e'], class: 'other' } };
  assert.equal(ask(db, 'Q-2', q), 1, 'the writer returns the answered round');
  assert.equal(db.addEntry(raw), false, 'a write to the store is refused the same way');
  assert.equal(db.forRun(run, db.run(run).epoch ?? 0).addEntry(raw), false, 'and a write through a run');
  assert.equal(db.entries('Q-2', 'question').length, 1);
  assert.equal(ask(db, 'Q-2', { need: { kind: 'ticket' }, ...q, text: 'Use the import file?' }), 2, 'another question is asked');
  assert.ok(answer(db, 'Q-2', { round: 2, text: 'not sure, which file is newer?' }));
  assert.equal(ask(db, 'Q-2', { need: { kind: 'ticket' }, ...q, text: 'Use the import file?' }), 3, 'an answer in his own words is no choice: the question may come again');
});

// OSS-3451: a conflict at the merge step is routine build work. Two runs sat on "This keeps breaking: merge conflict on pull request
// 466" after their check redos were spent, and a desk pull request was joined to that engine question by the text with its number taken out.
test('a build whose pull request conflicts with main resolves it, runs the checks again and merges, with no owner question', async () => {
  const db = open(':memory:');
  const merge = { id: 'merge', steps: [{ id: 'make', kind: 'agent', index: 'make.md' }, { id: 'merged', kind: 'wait', until: 'merged', onConflict: 'make', maxRedo: 2 }] };
  const run = start(db, 'M-1', merge);
  const told = [];
  const agent = { run: async ({ instructions }) => { told.push(instructions); return { status: 'done', result: 'ok' }; } };
  // CI fails twice (the check redos are spent), then main moves on three times, then the checks pass and it merges.
  const looks = ['checks', 'checks', 'conflict', 'conflict', 'conflict', 'merged'];
  const waits = { merged: () => {
    const now = looks.shift();
    if (now === 'checks') throw Object.assign(new Error('checks failed on pull request 466: test'), { checksFailed: true, kind: 'checks-failed', class: 'owner' });
    if (now === 'conflict') throw Object.assign(new Error('merge conflict on pull request 466'), { conflict: true, kind: 'conflict' });
    return true;
  } };
  const engine = { runbooks: { merge }, adapters: { agent }, waits };
  let res = await executeRun(db, run, engine);
  for (let i = 0; i < 10 && res.state === 'waiting'; i++) { again(db, run); res = await executeRun(db, run, engine); }
  assert.equal(res.state, 'done', JSON.stringify(res));
  assert.equal(db.entries('M-1', 'question').length, 0, 'no owner question');
  assert.equal(told.length, 6, 'the first round, two check rounds and three resolve rounds');
  assert.ok(told.at(-1).some(i => /merge origin\/main into this branch.*both sides keep their intent.*test files of the files you changed.*CI runs it on the push.*never a question to the owner/s.test(i)), 'the build is told to resolve, keep both sides and run the checks');
});

test('a conflict that outlives its resolve rounds is sent back once more as a known fix, never asked as a break', async () => {
  const db = open(':memory:');
  const merge = { id: 'merge', steps: [{ id: 'make', kind: 'agent', index: 'make.md' }, { id: 'merged', kind: 'wait', until: 'merged', onConflict: 'make' }] };
  const run = start(db, 'M-2', merge);
  let rounds = 0;
  const agent = { run: async () => { rounds++; return { status: 'done', result: 'ok' }; } };
  const waits = { merged: () => { throw Object.assign(new Error('merge conflict on pull request 90'), { conflict: true, kind: 'conflict' }); } };
  const engine = { runbooks: { merge }, adapters: { agent }, waits };
  const res = [];
  for (let i = 0; i < 4; i++) { if (db.run(run).state === 'waiting') again(db, run); res.push(await executeRun(db, run, engine)); }
  assert.equal(rounds, 4, 'the first round and three resolve rounds');
  assert.equal(res.at(-1).redo, 'make', 'past its rounds the diagnosis sends it back once more to rebase');
  assert.ok(db.entrySeq(`diagnosed:${run}:merge/merged:update-conflict`), 'as the known conflict fix');
  assert.equal(db.openQuestion('M-2'), null, 'no question');
});

test('the same break in two repositories, or on two pull requests, is never joined to one question', async () => {
  const db = open(':memory:');
  const crash = { id: 'crash', steps: [{ id: 'push', kind: 'code', run: 'push' }] };
  const at = { 'R-1': ['engine', 'merge conflict on pull request 7'], 'R-2': ['desk', 'merge conflict on pull request 7'], 'R-3': ['engine', 'merge conflict on pull request 8'], 'R-4': ['engine', 'merge conflict on pull request 7'] };
  for (const [id, [repo]] of Object.entries(at)) {
    db.upsertTicket({ ...T(id, 'crash'), repo });
    assert.ok(db.startRun({ id: `r-${id}`, ticket: id, job: 'crash', runbook: bundleOf({ crash }, 'crash') }));
  }
  const code = { push: ({ ticket }) => { throw Object.assign(new Error(at[ticket.id][1]), { class: 'owner' }); } };
  const res = {};
  for (const id of Object.keys(at)) res[id] = await executeRun(db, `r-${id}`, { runbooks: { crash }, code });
  assert.deepEqual(db.openQuestionIds().sort(), ['R-1', 'R-2', 'R-3'], 'another repository, or another pull request number, asks on its own');
  assert.deepEqual(res['R-4'].joins, { ticket: 'R-1', round: db.openQuestion('R-1').round }, 'the same error in the same repository joins');
  assert.equal(res['R-2'].joins, undefined);
});

// A done step is final: its failure is never asked, and an alarm that it could not be asked goes (a run that ended done raised
// "could not be asked ... a done step is final" 36 times, 2026-12-21).
test('a failure that names a done step asks nothing and raises no ask alarm', async () => {
  const db = open(':memory:');
  // The first step is done; a fault outside any step (a missing code check) leaves the run with no failed step to name.
  const rb = { id: 'gone', steps: [{ id: 'make', kind: 'code', run: 'make' }, { id: 'merged', kind: 'agent', index: 'merged.md', when: 'missing' }] };
  const run = start(db, 'G-1', rb);
  const res = await executeRun(db, run, { runbooks: { gone: rb }, code: { make: () => 'ok' } });
  assert.equal(db.step(run, 'gone/make').state, 'done');
  assert.equal(db.openQuestion('G-1'), null, 'no question about a done step');
  assert.deepEqual(db.alarms().filter(a => a.key === `engine:ask:${run}`).map(a => a.text), [], 'no ask alarm');
  assert.notEqual(res.state, 'failed', JSON.stringify(res));
});

test('a held failure ask whose step is then done is never asked again on the tick, and its alarm clears', async () => {
  const { createController } = await import('../src/controller.mjs');
  const db = open(':memory:');
  const one = { id: 'one', steps: [{ id: 'a', kind: 'code', run: 'a' }] };
  const run = start(db, 'H-1', one);
  let broken = true;
  const forRun = db.forRun.bind(db);
  db.forRun = (...a) => { const h = forRun(...a); h.openQuestion = (...b) => { if (broken) throw new Error('the questions table refused the write'); return db.openQuestion(...b); }; return h; };
  await executeRun(db, run, { runbooks: { one }, policy: { unknownTries: 0 }, code: { a: () => { throw Object.assign(new Error('disk image is malformed in worktree'), { class: 'owner' }); } } });
  assert.equal(db.alarms().filter(a => a.key === 'engine:stuck:H-1:one/a').length, 1, 'the ask is held with one alarm');
  assert.ok(db.waitingStep(run)?.output?.failure, 'the failure ask is pending');
  broken = false;
  db.setStep(run, 'one/a', 'done', 'ok'); // the step is done: the pending ask is final
  const ran = [];
  const c = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 1 }], slots: 1, runbooks: { one }, code: { a: ({ ticket }) => { ran.push(ticket.id); return 'ok'; } } });
  await c.tick(); await c.settle(); await c.tick(); await c.settle();
  assert.deepEqual(ran, [], 'the done step does not run again');
  assert.equal(db.openQuestion('H-1'), null, 'no ask retry');
  assert.deepEqual(db.alarms().filter(a => a.key.startsWith('engine:stuck:')).map(a => a.key), [], 'no ask alarm');
});

test('a second ticket stopped by the same missing browser joins the first question and takes its answer', async () => {
  const db = open(':memory:');
  const told = [];
  let stop = true;
  const blocked = id => Object.assign(new Error('agent blocked'), { kind: 'fatal', blocked: true, question: { text: `Can ${id} check the private app without a signed-in browser?`, choices: [], suggestion: 'Set up the browser', evidence: [`OF_BROWSER_ERROR: ${NO_BROWSER}`], files: [], lost: [] } });
  const agent = { run: async ({ ticket, instructions }) => { told.push({ id: ticket.id, instructions }); if (stop) throw blocked(ticket.id); return { status: 'done', result: 'ok' }; } };
  const first = start(db, 'B-1', build), second = start(db, 'B-2', build);
  const a = await executeRun(db, first, { runbooks: { build }, adapters: { agent } });
  const b = await executeRun(db, second, { runbooks: { build }, adapters: { agent } });
  const round = db.openQuestion('B-1').round;
  assert.equal(a.asked, round);
  assert.deepEqual(b.joins, { ticket: 'B-1', round }, JSON.stringify(b));
  assert.equal(db.openQuestion('B-2'), null, 'the second ticket asks nothing of its own');
  assert.ok(db.entries('B-2', 'note').some(n => /same missing browser stopped B-1/.test(n.body.text)));
  // Another cause (a browser that is set but down) is another question.
  const third = start(db, 'B-3', build);
  const other = Object.assign(new Error('agent blocked'), { kind: 'fatal', blocked: true, question: { text: 'Can B-3 go on without the browser?', choices: [], suggestion: 'Start it', evidence: ['no Chrome answers on port 9333'], files: [], lost: [] } });
  const c = await executeRun(db, third, { runbooks: { build }, adapters: { agent: { run: async () => { throw other; } } } });
  assert.equal(c.joins, undefined);
  assert.ok(db.openQuestion('B-3'));
  // His answer on the first reaches both agents.
  assert.ok(answer(db, 'B-1', { round, text: 'the browser is set up now' }));
  stop = false;
  again(db, first); again(db, second);
  assert.equal((await executeRun(db, first, { runbooks: { build }, adapters: { agent } })).state, 'done');
  assert.equal((await executeRun(db, second, { runbooks: { build }, adapters: { agent } })).state, 'done');
  assert.ok(told.findLast(t => t.id === 'B-2').instructions.some(i => /the browser is set up now/.test(i)), 'the second agent gets his answer');
});
