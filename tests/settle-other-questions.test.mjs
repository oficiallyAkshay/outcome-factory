import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { raise, repost, settleChoice } from '../src/questions.mjs';
import { createController } from '../src/controller.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';

// Only his calls reach him: a question outside the owner's classes is settled by the engine, and every owner class is still posted.
let clock = 1000;
const fresh = () => open(':memory:', { now: () => ++clock });
function fakes() {
  const comments = [], posts = [];
  return { comments, posts, tracker: { comment: async (id, body) => { comments.push({ id, body }); return { success: true }; } }, chat: { post: async text => { posts.push(text); return { ok: true }; } } };
}
const CHOICES = [
  { label: 'Keep the old name', description: 'Nothing changes for you.', undoable: true },
  { label: 'Rename it', description: 'The command gets a new name; one line changes back to undo it.', undoable: true },
];

test('a blocked result with class other and an undoable suggestion posts no question and writes a decision with the choice and why', async () => {
  const db = open();
  const f = fakes();
  const seen = [];
  let calls = 0;
  const run = async () => (++calls === 1
    ? `RESULT: ${JSON.stringify({ status: 'blocked', result: 'Rename the command?', suggestion: 'Rename it', evidence: 'the old name clashes', class: 'other', choices: CHOICES })}`
    : 'RESULT: {"status":"done","result":"ok"}');
  const base = cliAgent({ preset: 'codex', run });
  const agent = { run: async ctx => { seen.push(ctx.instructions ?? []); return base.run(ctx); } };
  const runbook = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] };
  const c = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: runbook }, adapters: { agent, tracker: f.tracker, chat: f.chat } });
  db.addEvent({ key: 'e1', source: 'tracker', type: 'ticket.upsert', payload: { id: 'L-1', source: 'test', job: 'build', outcome: 'a' } });
  await c.tick(); await c.settle();
  assert.equal(f.posts.length, 0, 'nothing reaches chat');
  assert.equal(f.comments.length, 1, 'only the call reaches the tracker, as a record: no question is posted');
  assert.match(f.comments[0].body, /The engine settled question 1 on L-1 without asking you: Rename the command\?/);
  assert.match(f.comments[0].body, /It took: Rename it\. It is the suggestion, it needs nothing from the owner, and it can be undone\./);
  assert.equal(db.openQuestion('L-1'), null);
  const [d] = db.entries('L-1', 'decision');
  assert.equal(d.body.question, 'Rename the command?');
  assert.equal(d.body.choice, 'Rename it');
  assert.match(d.body.why, /suggestion.*can be undone/);
  await c.tick(); await c.settle();
  assert.equal(calls, 2, 'the run goes on as if the owner had answered');
  assert.match(seen[1].join('\n'), /The engine decided: Rename it/);
  assert.equal(db.ticket('L-1').stage, 'done');
  await c.tick(); await c.settle();
  assert.equal(f.comments.length, 1, 'the call is written once');
});

test('a call whose tracker post fails is written by the next repost, once', async () => {
  const db = fresh();
  db.upsertTicket({ id: 'a', source: 'tracker', job: 'build', outcome: 'o' });
  const f = fakes();
  let down = true;
  const tracker = { comment: async (id, body) => { if (down) throw new Error('down'); f.comments.push({ id, body }); return { success: true }; } };
  await raise(db, 'a', { need: { kind: 'ticket' }, text: 'Rename the command?', suggestion: 'Rename it', evidence: 'a test', class: 'other', choices: CHOICES }, { tracker, chat: f.chat });
  assert.equal(f.comments.length, 0);
  assert.equal(f.posts.length, 0);
  down = false;
  await repost(db, { tracker });
  await repost(db, { tracker });
  assert.equal(f.comments.length, 1);
  assert.match(f.comments[0].body, /It took: Rename it/);
});

test('a suggestion that cannot be undone gives way to the first choice that can', () => {
  const pick = settleChoice({ class: 'other', suggestion: 'Drop the table', choices: [{ label: 'Drop the table' }, ...CHOICES] });
  assert.equal(pick.choice, 'Keep the old name');
  assert.match(pick.why, /Drop the table/);
  assert.equal(settleChoice({ class: 'other', suggestion: 'Rename it', choices: [{ label: 'Rename it', undoable: true, needsOwner: true }] }), null, 'a choice that needs the owner is never taken');
  const look = { class: 'other', suggestion: 'Rename it', choices: CHOICES, look: true };
  assert.equal(settleChoice({ ...look, need: { kind: 'step', step: 'design/ask' } }), null, 'the look of a design run is his');
  assert.equal(settleChoice({ ...look, need: { kind: 'step', step: 'build/work' } }).choice, 'Rename it');
  assert.equal(settleChoice({ class: 'other', suggestion: 'x', choices: ['x', 'y'] }), null, 'no choice marked undoable: the owner is asked');
  assert.equal(settleChoice({ class: 'other', suggestion: 'Rename it', choices: CHOICES, commands: ['turn on Remote Login'] }), null, 'a hand step is his');
  assert.equal(settleChoice({ class: 'other', suggestion: 'Rename it', choices: CHOICES, attachments: [{ name: 'plan.md', hash: 'h', type: 'text/markdown' }] }), null, 'a report or plan is his');
  assert.equal(settleChoice({ class: 'other', suggestion: 'Rename it', choices: CHOICES, picks: [{ key: 'k', text: 't' }] }), null, 'a pick of findings is his');
});

for (const cls of ['money', 'client data', 'brand', 'security', 'accounts', 'deletion', 'release', 'owner']) {
  test(`a question of the owner class ${cls} is still posted`, async () => {
    const db = fresh();
    db.upsertTicket({ id: 'a', source: 'tracker', job: 'build', outcome: 'o' });
    const f = fakes();
    await raise(db, 'a', { need: { kind: 'ticket' }, text: 'Rename the command?', suggestion: 'Rename it', evidence: 'a test', class: cls, choices: CHOICES }, f);
    assert.equal(f.comments.length, 1);
    assert.equal(db.openQuestion('a').body.class, cls);
    assert.equal(db.entries('a', 'decision').length, 0);
  });
}

// A class other question with no choices gave the engine nothing to take, so it reached the owner with its own answer as its suggestion.
const bareRun = (results) => {
  const db = open();
  const f = fakes();
  const seen = [];
  let calls = 0;
  const run = async () => `RESULT: ${JSON.stringify(results[Math.min(calls++, results.length - 1)])}`;
  const base = cliAgent({ preset: 'codex', run });
  const agent = { run: async ctx => { seen.push(ctx.instructions ?? []); return base.run(ctx); } };
  const runbook = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] };
  const c = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: runbook }, adapters: { agent, tracker: f.tracker, chat: f.chat } });
  db.addEvent({ key: 'e1', source: 'tracker', type: 'ticket.upsert', payload: { id: 'L-1', source: 'test', job: 'build', outcome: 'a' } });
  return { db, f, seen, c, calls: () => calls };
};
const BARE = { status: 'blocked', result: 'Is the link to a private repository a fault?', suggestion: 'Leave the link out of the page', evidence: 'a visitor sees a 404 on it', class: 'other' };

test('a class other question with no choices is sent back to the run once and is not posted', async () => {
  const { db, f, seen, c, calls } = bareRun([BARE, { status: 'done', result: 'left the link out; call recorded' }]);
  await c.tick(); await c.settle();
  await c.tick(); await c.settle();
  assert.equal(calls(), 2, 'the run gets the question back');
  assert.match(seen[1].join('\n'), /class other and no choices.*Take your own suggestion/s);
  assert.equal(f.comments.length + f.posts.length, 0, 'nothing reaches the owner');
  assert.equal(db.entries('L-1', 'question').length, 0);
  assert.equal(db.ticket('L-1').stage, 'done');
});

test('sent back and marked undoable, the suggestion is recorded as the engine decision and the run goes on', async () => {
  const { db, f, seen, c, calls } = bareRun([BARE, { ...BARE, undoable: true }, { status: 'done', result: 'ok' }]);
  for (let i = 0; i < 4; i++) { await c.tick(); await c.settle(); }
  assert.equal(calls(), 3);
  assert.equal(f.posts.length, 0);
  assert.equal(f.comments.length, 1, 'only the call reaches the tracker');
  assert.match(f.comments[0].body, /It took: Leave the link out of the page/);
  const [d] = db.entries('L-1', 'decision');
  assert.equal(d.body.choice, 'Leave the link out of the page');
  assert.match(d.body.why, /marked it as needing nothing from the owner and as undoable/);
  assert.match(seen[2].join('\n'), /The engine decided: Leave the link out of the page/);
  assert.equal(db.ticket('L-1').stage, 'done');
});

test('asked again with no choices and not marked, or marked as needing the owner, the question is posted', async () => {
  for (const again of [BARE, { ...BARE, undoable: true, needsOwner: true }]) {
    const { db, f, c } = bareRun([BARE, again]);
    for (let i = 0; i < 3; i++) { await c.tick(); await c.settle(); }
    assert.equal(f.comments.length, 1);
    assert.match(f.comments[0].body, /private repository a fault/);
    assert.equal(db.entries('L-1', 'decision').length, 0);
    assert.ok(db.openQuestion('L-1'));
  }
  assert.equal(settleChoice({ class: 'other', suggestion: 'Let the engine reset the branch', undoable: true }), null, 'an act of the engine on the branch is never taken');
});

for (const cls of ['money', 'client data', 'brand', 'security', 'accounts', 'deletion', 'release', 'owner']) {
  test(`a question of the owner class ${cls} with no choices still reaches the owner, with no send-back`, async () => {
    const { db, f, c, calls } = bareRun([{ ...BARE, class: cls, undoable: true }]);
    await c.tick(); await c.settle();
    assert.equal(calls(), 1);
    assert.equal(f.comments.length, 1);
    assert.equal(db.openQuestion('L-1').body.class, cls);
    assert.equal(db.entries('L-1', 'decision').length, 0);
  });
}

test('a choice that only promises a fact is never taken; a choice the run can do alone still is', () => {
  const where = { class: 'other', suggestion: 'The file is at this path; use it', choices: [{ label: 'The file is at this path; use it', undoable: true }] };
  assert.equal(settleChoice(where), null);
  assert.equal(settleChoice({ ...where, suggestion: 'I will give the path of the 2026-10-31 file', choices: [{ label: 'I will give the path of the 2026-10-31 file', undoable: true }] }), null);
  assert.equal(settleChoice({ ...where, choices: [...where.choices, ...CHOICES] }).choice, 'Keep the old name');
  assert.equal(settleChoice({ class: 'other', suggestion: 'Rename it', choices: CHOICES }).choice, 'Rename it');
});

test('a question asked again right after a decision of the engine goes to the owner', async () => {
  const db = fresh();
  db.upsertTicket({ id: 'a', source: 'tracker', job: 'build', outcome: 'o' });
  const f = fakes();
  const q = text => ({ need: { kind: 'ticket' }, text, suggestion: 'Rename it', evidence: 'a test', class: 'other', choices: CHOICES });
  await raise(db, 'a', q('Rename the command?'), { tracker: f.tracker, chat: f.chat });
  assert.equal(db.openQuestion('a'), null, 'round 1 is settled');
  await raise(db, 'a', q('Rename the command now?'), { tracker: f.tracker, chat: f.chat });
  assert.equal(db.openQuestion('a')?.round, 2, 'round 2 stays open for the owner');
  assert.equal(db.entries('a', 'decision').length, 1);
});
