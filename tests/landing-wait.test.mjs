// The wait for the checks of a landing (src/landing.mjs landWait): the agent ends its turn, the run holds no slot, and GitHub's messages
// start the same session again. Few reads of GitHub, no message missed, no loop, and no wait for ever.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { branchFor } from '../adapters/agent/worktree.mjs';
import { LAND, landWait, MERGE_WAIT, KEEP_ON_PR } from '../src/landing.mjs';
import { takeInstructions, giveInstructions, ask, answer } from '../src/questions.mjs';
import { recordHandled } from '../src/step-fails.mjs';

const SHIPPED = JSON.parse(readFileSync(new URL('../template/runbooks/build.json', import.meta.url), 'utf8'));
const MIN = 60_000, checks = (more = {}) => ({ failing: [], pending: [], cancelled: [], ...more });
const RUNNING = checks({ pending: ['gate'] }), RED = checks({ failing: ['gate'] });

// The word the landing text tells an agent to end with: the engine must take that one.
const WORD = MERGE_WAIT;

// A board with one slot. `turns`: what each start of the agent does to the pull request 7 of A-1; it ends waiting unless it gives 'done'.
function world({ turns, slots = 1 }) {
  let t = 1_800_000_000_000, n = 0;
  const w = { prs: {}, calls: [], reads: [], others: [] };
  const db = w.db = open(':memory:', { now: () => t });
  const read = (name, f) => async (...a) => { w.reads.push(name); await w.onRead?.(name); return f(...a); };
  const hub = { slug: 'o/r', findPr: read('findPr', b => (w.prs[7]?.state === 'open' && w.prs[7].branch === b ? { number: 7 } : null)), pr: read('pr', k => (w.prs[k] ? { ...w.prs[k] } : null)),
    prState: async k => w.prs[k]?.state ?? null, checks: async () => ({}), changed: async at => at.ticket === 'A-1' && w.prs[7]?.state !== 'merged', localHead: async () => null, branchFacts: async () => ({ tip: null, prs: [] }),
    failedTests: async () => [], failedLog: async () => 'expected 4, got 5', deleteBranch: async () => {} };
  w.hub = hub;
  const agent = { limitMs: () => 7_200_000, run: async call => {
    if (call.ticket.id !== 'A-1') { w.others.push(call.ticket.id); return { status: 'done', noChange: true, result: 'x', met: [{ line: 1, evidence: 'read back' }], leftOut: [], proof: { sessionId: 'o' } }; }
    if (call.instructions?.join('\n').includes(KEEP_ON_PR)) throw Object.assign(new Error('agent waiting'), { kind: 'fatal', proof: { sessionId: 's1' }, waiting: { on: [], reason: 'pushed', condition: WORD } }); // sent back to stay on its pull request, it still ends its turn
    w.calls.push(call);
    const end = await turns[Math.min(w.calls.length, turns.length) - 1](w);
    if (end === 'done') return { status: 'done', result: 'added the sum', met: [{ line: 1, evidence: 'read back' }], leftOut: [], proof: { sessionId: 's1' } };
    throw Object.assign(new Error('agent waiting'), { kind: 'fatal', proof: { sessionId: 's1' }, waiting: { on: [], reason: 'pushed', condition: WORD } });
  } };
  const adapters = { github: hub, agent, tracker: { name: 'linear', comment: async (id, text) => { w.said = text; } } }, steps = builtins(adapters);
  const T = (id, more) => db.upsertTicket({ id, source: 'linear', job: 'build', intent: 'open', repo: 'r', title: 'Add a sum', body: 'Done when:\n- it adds', ...more });
  w.ticket = T;
  T('A-1');
  const c = createController(db, { lanes: [{ id: 'main', catchAll: true, slots }], slots, runbooks: { build: SHIPPED }, ...steps, adapters });
  // Passes until nothing moves, with no time gone by.
  w.go = async (ms = 0) => { t += ms; for (let i = 0; i < 6; i++) { await c.tick(); await c.settle(); } };
  w.tick = async () => { await c.tick(); await c.settle(); };
  w.push = (more = {}) => { w.prs[7] = { state: 'open', conflicting: false, behind: false, branch: branchFor('A-1'), head: `h${++n}`, checks: RUNNING, ...more }; };
  w.event = (type, more = {}) => db.addEvent({ key: `e${++n}`, source: 'github', type, ticket: 'A-1', payload: { repo: 'o/r', prs: [7], number: 7, sha: w.prs[7].head, ...more } });
  w.run = () => db.runsOf('A-1')[0];
  w.told = i => w.calls[i].instructions.join('\n');
  w.later = ms => { t += ms; };
  return w;
}
const push = more => w => w.push(more), stay = () => {}, merge = w => { w.prs[7].state = 'merged'; return 'done'; };

test('an ordinary landing: no slot is held while the checks run, the message starts the same session again, and it merges', async () => {
  const w = world({ turns: [push(), merge] });
  await w.go();
  assert.equal(w.run().state, 'waiting');
  assert.equal(w.calls.length, 1, 'no agent looks at the checks');
  assert.deepEqual(w.reads, ['findPr', 'pr'], 'the pull request is read once as the wait begins');
  w.ticket('B-1');
  await w.go(MIN);
  assert.deepEqual(w.others, ['B-1'], 'the one slot is free for other work');
  w.reads.length = 0;
  await w.go(5 * MIN);
  assert.deepEqual(w.reads, [], 'nothing is read while no message comes');
  w.prs[7].checks = checks();
  w.event('check.finished', { conclusion: 'success' });
  await w.go(MIN);
  assert.equal(w.calls.length, 2);
  assert.equal(w.calls[1].resume, 's1', 'the same session goes on');
  assert.match(w.told(1), /no check of it failed, and it is not merged. Go on from step 6/);
  assert.equal(w.run().state, 'done');
  assert.match(w.said, /added the sum/, 'the report is of the work, not of the wait');
  assert.equal(landWait(w.db, w.run().id), null);
  assert.deepEqual(w.reads, ['pr', 'findPr', 'pr'], 'one read at the message, two at the merge');
});

test('a check that ended before the run waits is not missed, nor one that ends while the engine reads', async () => {
  const early = world({ turns: [w => { w.push({ checks: checks() }); w.event('check.finished'); }, merge] });
  await early.go();
  assert.equal(early.run().state, 'done');
  const mid = world({ turns: [push(), merge] });
  mid.onRead = name => { if (name === 'pr' && !mid.once) { mid.once = true; mid.event('check.finished'); mid.later(1000); } };
  await mid.tick();
  mid.prs[7].checks = checks();
  await mid.go();
  assert.equal(mid.run().state, 'done', 'the message that came during the read ends the wait');
});

test('a message about an older commit reads nothing, and with no message there is one read in 15 minutes', async () => {
  const w = world({ turns: [push(), merge] });
  await w.go();
  w.reads.length = 0;
  w.event('check.finished', { sha: 'old', conclusion: 'cancelled' });
  await w.go(MIN);
  assert.deepEqual(w.reads, []);
  await w.go(13 * MIN);
  assert.deepEqual(w.reads, []);
  await w.go(MIN);
  assert.deepEqual(w.reads, ['pr']);
  await w.go(14 * MIN);
  assert.deepEqual(w.reads, ['pr']);
  w.prs[7].checks = checks(); // its message is lost
  await w.go(MIN);
  assert.equal(w.run().state, 'done');
});

for (const [name, change, type, says] of [
  ['red', { checks: RED }, 'check.finished', /The checks of pull request 7 failed: gate/],
  ['in conflict', { conflicting: true }, null, /conflicts with main/],
  ['closed', { state: 'closed' }, 'pr.closed', /closed without merging/],
]) test(`a pull request that is ${name} starts the same session again`, async () => {
  const w = world({ turns: [push(), stay] });
  await w.go();
  Object.assign(w.prs[7], change);
  if (type) w.event(type);
  await w.tick(); await w.tick();
  if (!type) { assert.equal(w.calls.length, 1); w.later(15 * MIN); await w.tick(); await w.tick(); }
  assert.equal(w.calls.length, 2);
  assert.equal(w.calls[1].resume, 's1');
  assert.match(w.told(1), says);
});

test('a pull request that somebody else merged ends the run with no agent', async () => {
  const w = world({ turns: [push(), stay] });
  await w.go();
  w.prs[7].state = 'merged';
  w.event('pr.merged');
  await w.go(MIN);
  assert.equal(w.run().state, 'done');
  console.log("CALLS", w.calls.map(c => c.instructions.join(" ").slice(0, 200)));
  assert.equal(w.calls.length, 1);
});

test('red checks that the agent fixes again and again with new commits are not counted, so the fourth round still merges', async () => {
  const red = push({ checks: RED });
  const w = world({ turns: [red, red, red, red, red, push({ checks: checks() }), merge] });
  await w.go(); await w.go(MIN);
  assert.equal(w.run().state, 'done');
  assert.equal(w.calls.length, 7);
});

test('a round of the landing is told only what the pull request shows now, never the failure of an older commit', async () => {
  const w = world({ turns: [push({ checks: RED }), push({ checks: checks() }), merge] });
  await w.go(); await w.go(MIN);
  assert.match(w.told(1), /The checks of pull request 7 failed: gate/);
  assert.match(w.told(2), /no check of it failed, and it is not merged. Go on from step 6/);
  assert.doesNotMatch(w.told(2), /failed: gate|merge origin\/main first/);
  assert.equal(w.run().state, 'done');
});

test('send-backs an older version left as not given are taken, and only the newest is told, beside every other instruction', () => {
  const db = open(':memory:'); db.upsertTicket({ id: 'T-1', source: 't', job: 'build' }); db.startRun({ id: 'r1', ticket: 'T-1', job: 'build' });
  const add = (key, text, landing) => db.addEntry({ ticket: 'T-1', kind: 'instruction', key, body: { text, ...(landing && { landing }) } });
  add('redo:r1:build/landed:1', 'red', 'red'); add('n:T-1:1', 'Keep the blue button.'); add('redo:r1:build/landed:2', 'add the test', 'test'); add('redo:r1:build/landed:3', 'green', 'green');
  const taken = [];
  assert.deepEqual(takeInstructions(db, 'T-1', 'r1', 'build/land', taken), ['Keep the blue button.', 'add the test', 'green']);
  assert.equal(taken.length, 4);
  giveInstructions(db, 'T-1', 'r1', 'build/land', taken);
  assert.deepEqual(takeInstructions(db, 'T-1', 'r1', 'build/land'), []);
});

for (const [name, first] of [['a green pull request', push({ checks: checks() })], ['no pull request', stay]]) test(`an agent that ends its turn at once with ${name} cannot loop`, async () => {
  const w = world({ turns: [first, stay] });
  await w.tick();
  for (let i = 0; i < 10; i++) await w.tick();
  assert.equal(w.calls.length, 4, 'one round after the wait and the two that count, then it stops');
});

test('checks that never end: the agent looks after 90 minutes, and the run stops after a bounded number of looks', async () => {
  const w = world({ turns: [push(), stay] });
  await w.go();
  for (let i = 0; i < 5; i++) await w.go(15 * MIN);
  console.log("CALLS", w.calls.map(c => c.instructions.join(" ").slice(0, 200)));
  assert.equal(w.calls.length, 1);
  await w.go(15 * MIN);
  assert.equal(w.calls.length, 2);
  assert.match(w.told(1), /checks still run: gate/);
  let failed = null;
  for (let i = 0; i < 80 && !failed; i++) { await w.go(15 * MIN); failed = w.db.entries('A-1', 'fault').find(e => e.body?.code === 'landing-checks-running') ?? null; }
  assert.ok(failed, 'the wait ends as a failure of the step with its own cause code, which has its own way on');
  assert.ok(w.calls.length <= 9, String(w.calls.length));
});

test('checks that have not started yet are waited for, and a repository with none goes on after two minutes', async () => {
  const w = world({ turns: [push({ checks: checks({ missing: ['gate'] }) }), merge] });
  await w.go(); await w.go(5 * MIN);
  console.log("CALLS", w.calls.map(c => c.instructions.join(" ").slice(0, 200)));
  assert.equal(w.calls.length, 1);
  const none = world({ turns: [push({ checks: checks({ none: true }) }), merge] });
  await none.go();
  assert.equal(none.calls.length, 1);
  await none.go(2 * MIN);
  assert.equal(none.run().state, 'done');
});

test('a new head whose checks are not listed yet is waited for from the new head, never told to merge after an old wait', async () => {
  const w = world({ turns: [push(), stay, merge] });
  await w.go();
  console.log("CALLS", w.calls.map(c => c.instructions.join(" ").slice(0, 200)));
  assert.equal(w.calls.length, 1);
  // The wait is long over when the agent pushes a newer commit (main merged in): GitHub lists no check of it yet.
  w.later(30 * MIN);
  w.prs[7] = { ...w.prs[7], head: 'h-new', checks: checks({ none: true }) };
  w.event('check.finished', { conclusion: 'cancelled' });
  await w.go();
  assert.equal(w.calls.length, 1, 'no agent is told to merge while a check of the newest head may still appear');
  assert.equal(w.run().state, 'waiting');
  await w.go(2 * MIN);
  assert.equal(w.calls.length, 2, 'a head that still lists none goes on after two minutes counted from the new head');
  assert.match(w.told(1), /Go on from step 6/);
});

test('a run that goes on to land its change takes the free slot before new work, also Urgent work', async () => {
  const w = world({ turns: [push(), merge] });
  await w.go();
  for (const id of ['B-1', 'B-2']) w.ticket(id, { priority: 1, rank: 1000 });
  w.prs[7].checks = checks();
  w.event('check.finished');
  await w.tick(); // the look finds the checks ended while a new build may take the slot
  const before = w.others.length;
  await w.tick();
  assert.equal(w.run().state, 'done', 'it has the next free slot');
  assert.equal(w.others.length, before, 'and no second new build went before it');
});

test('every agent, also one on another machine or with no session to go on in, gets the text that keeps it on its pull request', async () => {
  const far = LAND({ branch: 'b' });
  assert.match(far, /Wait for its checks yourself/);
  assert.doesNotMatch(far, /sleep \d/);
  const db = open(':memory:'); db.upsertTicket({ id: 'T-1', source: 't', job: 'build' }); db.startRun({ id: 'r1', ticket: 'T-1', job: 'build' });
  const said = `RESULT: {"status":"waiting","waitsFor":"${WORD}","result":"pushed"}`, stream = `${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'S-1', model: 'm' })}\n${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, session_id: 'S-1', result: said, usage: {} })}\n`;
  const ask = async preset => {
    let input;
    const agent = cliAgent({ preset, run: async (cmd, args, o) => { input = o.input; return preset === 'codex' ? said : stream; } }, { scratch: mkdtempSync(join(tmpdir(), 'of-land-')) });
    const e = await agent.run({ db, run: 'r1', step: { id: 'make', lands: true }, index: 'i.md', ticket: { id: 'T-1', title: 'x' }, outputs: {}, landing: far }).then(() => null, x => x);
    return { input, waiting: e.waiting };
  };
  for (const preset of ['claude-code', 'codex']) {
    const { input, waiting } = await ask(preset);
    assert.match(input, /Wait for its checks yourself/, preset);
    assert.equal(waiting.condition, WORD, preset);
  }
});

test('work an older version sent back gets the landing text of today, once, and keeps the other words of its instructions', async () => {
  const now = LAND({ branch: 'b' });
  const old = now.replace(/^3\. Wait for its checks[^\n]*/m, '3. Wait for the checks yourself: `sleep 300`, then `gh pr checks <number>`, for $& and $1.');
  assert.notEqual(old, now);
  const kept = [`The checks of pull request 7 failed: gate. Finish the landing now. \n${old}`, 'Keep the blue button.', `Pull request 7 conflicts with main. Finish the landing now. \n${old}`];
  const once = text => text.split(now).length - 1;
  const db = open(':memory:'); db.upsertTicket({ id: 'T-1', source: 't', job: 'build' }); db.startRun({ id: 'r1', ticket: 'T-1', job: 'build' });
  const said = `RESULT: {"status":"waiting","waitsFor":"${WORD}","result":"pushed"}`, stream = `${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'S-1', model: 'm' })}\n${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, session_id: 'S-1', result: said, usage: {} })}\n`;
  const ask = async (instructions, more = {}) => {
    let input;
    const agent = cliAgent({ preset: 'claude-code', run: async (cmd, args, o) => { input = o.input; return stream; } }, { scratch: mkdtempSync(join(tmpdir(), 'of-land-')) });
    await agent.run({ db, run: 'r1', step: { id: 'make', lands: true }, index: 'i.md', ticket: { id: 'T-1', title: 'x' }, outputs: {}, landing: now, instructions, ...more }).catch(() => null);
    return input;
  };
  for (const more of [{}, { resume: 'S-1' }]) {
    const input = await ask(kept, more), at = JSON.stringify(more);
    assert.doesNotMatch(input, /Wait for the checks yourself/, at);
    assert.equal(once(input), 1, at);
    for (const words of ['The checks of pull request 7 failed: gate.', 'Keep the blue button.', 'Pull request 7 conflicts with main.']) assert.ok(input.includes(words), `${at}: ${words}`);
  }
  assert.equal(once(await ask(['Keep the blue button.'])), 1, 'a start with no send-back gets the text too');
  const hold = 'Commit the work and end: do not land it yet: he looks first.';
  const held = await ask(kept, { landing: hold });
  assert.ok(held.includes(hold) && !held.includes('Land the work yourself'), 'a step that must not land yet is not told to land by an old send-back');
});

test('a green branch that holds a merge commit, in a repository that merges by rebase only, is made one commit by the engine as soon as it is seen, before green: no agent is started for it', async () => {
  const w = world({ turns: [push(), merge] });
  const made = [];
  w.hub.oneCommit = async n => { made.push(n); if (w.prs[n].head === 'one') return false; w.prs[n].head = 'one'; w.prs[n].checks = RUNNING; return { head: 'one' }; };
  await w.go();
  assert.deepEqual(made, [7], 'the commit is made while the checks still run, before any green');
  assert.equal(w.prs[7].head, 'one');
  assert.equal(w.calls.length, 1, 'no agent round for it');
  w.prs[7].checks = checks();
  w.event('check.finished', { conclusion: 'success' });
  await w.go(5 * MIN);
  assert.deepEqual(made, [7, 7], 'the new head is read once after green and gets no second commit');
  assert.equal(w.prs[7].head, 'one', 'no new head after green');
  assert.equal(w.calls.length, 2);
  assert.match(w.told(1), /Go on from step 6/);
  assert.equal(w.run().state, 'done');
});

test('a check that only ended cancelled, with no newer run, runs again 20 minutes after the cancel; a second cancel at the same commit goes back to the agent', async () => {
  const w = world({ turns: [push(), stay] });
  let reruns = 0;
  w.hub.rerunFailed = async () => { reruns++; };
  await w.go();
  console.log("CALLS", w.calls.map(c => c.instructions.join(" ").slice(0, 200)));
  assert.equal(w.calls.length, 1);
  w.prs[7].checks = RED;
  w.prs[7].checks = checks({ failing: ['ci'], cancelled: ['u'], cancelledAt: w.db.now() });
  w.event('check.finished');
  await w.go(5 * MIN);
  assert.equal(reruns, 0, 'not before 20 minutes');
  assert.equal(w.calls.length, 1, 'no agent for a cancel');
  await w.go(16 * MIN);
  assert.equal(reruns, 1, 'run again once');
  console.log("CALLS", w.calls.map(c => c.instructions.join(" ").slice(0, 200)));
  assert.equal(w.calls.length, 1);
  w.prs[7].checks = checks({ failing: ['ci'], cancelled: ['u'], cancelledAt: w.db.now() + 1 });
  w.later(MIN);
  w.event('check.finished');
  await w.go(MIN);
  assert.equal(reruns, 1, 'never a second rerun');
  assert.ok(w.calls.length >= 2, 'the second cancel starts the agent on the ticket');
});

// After the fix ticket of the landing closed with the check still red (src/landing.mjs afterRounds): the agent hears the failing log again,
// in rounds counted apart, with a wait between them that doubles.
const closedFix = w => {
  w.db.upsertTicket({ id: 'F-1', source: 'linear', job: 'build', intent: 'cancelled', title: 'Fix the landing' });
  recordHandled(w.db, { ticket: 'A-1', sid: 'build/landed' }, 'fix', { fix: 'F-1' });
};

test('a check that stays red after the fix ticket closed starts the agent again with the failing log, and the waits between the rounds double', async () => {
  const red = push({ checks: RED });
  const w = world({ turns: [red, red, red, red, red, red, red, red, red, red] });
  closedFix(w);
  await w.go();
  assert.equal(w.calls.length, 2, 'the build starts, and the first round after the fix goes at once');
  assert.match(w.told(1), /expected 4, got 5/, 'with the failing log');
  await w.go(20 * MIN);
  assert.equal(w.calls.length, 2, 'the next round waits 30 minutes');
  await w.go(11 * MIN);
  assert.equal(w.calls.length, 3);
  await w.go(40 * MIN);
  assert.equal(w.calls.length, 3, 'the wait doubled to 60 minutes');
  await w.go(21 * MIN);
  assert.equal(w.calls.length, 4);
  await w.go(24 * 60 * MIN); await w.go(24 * 60 * MIN);
  assert.equal(w.calls.length, 4, 'three rounds after the fix, then the step only holds');
});

test('a check that is red on main too starts no agent after the fix ticket closed', async () => {
  const red = push({ checks: RED });
  const w = world({ turns: [red, red, red, red, red, red] });
  w.hub.failedTests = async () => [{ name: 'the sum adds' }];
  w.db.kv('mainred:o/r', JSON.stringify({ red: true, ticket: null, sha: 'c1', flaky: [], tests: ['the sum adds'] }));
  closedFix(w);
  await w.go(); await w.go();
  const sent = w.calls.length;
  await w.go(24 * 60 * MIN); await w.go(24 * 60 * MIN);
  assert.equal(w.calls.length, sent, 'no agent starts while main fails the same test');
  assert.ok(sent <= 2);
});

test('a required check that an outside poster sets is waited for once the agent was told, never sent back for again and again', async () => {
  const w = world({ turns: [push({ checks: checks({ missing: ['replay'] }) }), stay, merge] });
  await w.go();
  for (let i = 0; i < 40; i++) await w.go(15 * MIN);
  assert.equal(w.calls.length, 2, 'the agent is told once, at the same commit');
  assert.match(w.told(1), /never started: replay/);
  assert.equal(w.run().state, 'waiting', 'the run waits with no agent while the check is missing');
  w.prs[7].checks = checks();
  w.event('check.finished', { conclusion: 'success' });
  await w.go(MIN);
  assert.equal(w.calls.length, 3);
  assert.equal(w.run().state, 'done');
});

test('a failed check starts the agent at once while another still runs, and is told once for a commit', async () => {
  const w = world({ turns: [push(), stay, merge] });
  await w.go();
  w.prs[7].checks = checks({ failing: ['repo-checks'], pending: ['gate'] });
  w.event('check.finished', { conclusion: 'failure' });
  await w.go(MIN);
  assert.equal(w.calls.length, 2, 'the slow check does not hide the failure');
  assert.match(w.told(1), /failed: repo-checks\. Others still run \(gate\)/);
  await w.go(MIN);
  assert.equal(w.calls.length, 2, 'the same commit is not sent back again while the rest runs');
  assert.equal(w.run().state, 'waiting');
  w.prs[7].checks = checks();
  w.event('check.finished', { conclusion: 'success' });
  await w.go(MIN);
  assert.equal(w.calls.length, 3);
  assert.equal(w.run().state, 'done');
});

test('a clean pull request that a rule of the repository blocks is waited for once the agent was told, never sent back for again and again', async () => {
  const w = world({ turns: [push({ checks: checks(), refused: 'blocked' }), stay, merge] });
  await w.go();
  for (let i = 0; i < 40; i++) await w.go(15 * MIN);
  assert.equal(w.calls.length, 2, 'the agent is told once, at the same commit');
  assert.match(w.told(1), /rule of the repository blocks the merge/);
  assert.equal(w.run().state, 'waiting', 'the run waits with no agent while the rule blocks');
  delete w.prs[7].refused;
  w.event('check.finished', { conclusion: 'success' });
  await w.go(MIN);
  assert.equal(w.calls.length, 3);
  assert.equal(w.run().state, 'done');
});

test('jobs that were only cancelled wait for the rest of their run', async () => {
  const w = world({ turns: [push(), merge] });
  await w.go();
  w.prs[7].checks = checks({ failing: ['gate'], pending: ['scan'], cancelledAt: 1 });
  w.event('check.finished', { conclusion: 'cancelled' });
  await w.go(MIN);
  console.log("CALLS", w.calls.map(c => c.instructions.join(" ").slice(0, 200)));
  assert.equal(w.calls.length, 1);
  assert.equal(w.run().state, 'waiting');
});

test('a clean pull request whose mergeability GitHub has not settled is read again later, and the agent is not sent back for it', async () => {
  const w = world({ turns: [push({ checks: checks(), unknown: true }), merge] });
  await w.go(); await w.go(MIN);
  assert.equal(w.calls.length, 1, 'no send-back while GitHub still computes the merge');
  assert.notEqual(w.run().state, 'failed');
  w.prs[7].unknown = false;
  await w.go(2 * MIN);
  assert.equal(w.calls.length, 2, 'once settled, the usual landing goes on');
  assert.equal(w.run().state, 'done');
});

// A ticket that reads Done while its pull request is open and its landing waits: red checks start the agent again on the branch;
// a pull request that closed without a merge starts nothing.
test('a done ticket whose open pull request fails its checks gets its agent again, and one whose pull request closed gets none', async () => {
  const w = world({ turns: [push(), merge] });
  await w.go();
  assert.equal(w.run().state, 'waiting');
  w.db.setIntent('A-1', 'closed');
  assert.equal(w.db.ticket('A-1').stage, 'done');
  w.prs[7].checks = RED;
  w.event('check.finished', { conclusion: 'failure' });
  await w.go(MIN);
  assert.equal(w.calls.length, 2, 'the agent runs again on the branch');
  assert.match(w.told(1), /The checks of pull request 7 failed: gate/);

  const c = world({ turns: [push(), stay] });
  await c.go();
  c.db.setIntent('A-1', 'closed');
  c.prs[7].state = 'closed';
  c.event('pr.closed');
  await c.go(MIN);
  assert.equal(c.calls.length, 1, 'no run starts for a pull request that closed');
});

// An answer given after the work merged: the build step reads it before the ticket closes (or closes with no second build when it orders nothing).
async function answeredAfterMerge(label, words) {
  const w = world({ turns: [push(), () => 'done', () => 'done'] });
  await w.go();
  w.prs[7].state = 'merged'; w.prs[7].checks = checks();
  ask(w.db, 'A-1', { need: { kind: 'step', step: 'build/make' }, text: 'Add a second field too?', suggestion: 'Yes, add it', evidence: ['the ticket'], choices: [{ label: 'Yes, add it', description: 'one more field' }, { label: 'No, leave it', description: 'nothing changes' }] });
  answer(w.db, 'A-1', { round: 1, choice: label, text: words });
  w.event('pr.merged');
  await w.go(MIN);
  return w;
}
test('an answer that orders a change after the merge runs the build step again with it', async () => {
  const w = await answeredAfterMerge('Yes, add it', 'add the field price');
  assert.ok(w.calls.length >= 2, 'the agent started again');
  assert.match(w.told(1), /add the field price/);
  assert.match(w.told(1), /orders a change/);
});
test('an answer that orders no new work lets the ticket close with no second build for it', async () => {
  const w = await answeredAfterMerge('No, leave it', '');
  assert.ok(!w.calls.some(c => /orders a change|leave it/.test(c.instructions.join('\n'))), 'no build with the answer');
  assert.equal(w.run().state, 'done');
});
