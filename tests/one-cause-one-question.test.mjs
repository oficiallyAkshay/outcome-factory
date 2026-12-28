// One cause raises one question (src/cause.mjs): tickets that stop for the same cause hold one open question, and one answer reaches all.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { executeRun, bundleOf } from '../src/runner.mjs';
import { answer, ask } from '../src/questions.mjs';
import { holdsOf } from '../src/holds.mjs';
import { mergeCauses } from '../src/cause.mjs';
import { unstick } from '../src/unstick.mjs';
import { duplicatesCount } from '../src/question-counts.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { askSignIn, closeSignIn, signInCause, KEYCHAIN_CAUSE } from '../src/sign-in.mjs';
import { blockedCause } from '../src/cause.mjs';

const build = { id: 'build', steps: [{ id: 'work', kind: 'agent', index: 'build.md' }] };
function start(db, id, extra = {}) {
  db.upsertTicket({ id, source: 'test', job: 'build', outcome: 'a', ...extra });
  assert.ok(db.startRun({ id: `r-${id}`, ticket: id, job: 'build', runbook: bundleOf({ build }, 'build') }));
  return `r-${id}`;
}
const again = (db, run) => assert.ok(db.moveRun(run, ['waiting'], 'running', { claimUntil: db.now() + 60_000 }));
const hand = (cmds, id) => Object.assign(new Error('agent blocked'), { kind: 'fatal', blocked: true, question: { text: `Can ${id} go on after you run the command?`, choices: [], commands: cmds, suggestion: 'Run it', evidence: ['it needs a step only the owner can do'], files: [], lost: [] } });
let stop = true;
const agent = cmds => ({ run: async ({ ticket }) => { if (stop) throw hand(cmds, ticket.id); return { status: 'done', result: 'ok' }; } });
const run = (db, id, cmds) => executeRun(db, `r-${id}`, { runbooks: { build }, adapters: { agent: agent(cmds) } });
const SAME = ['gh auth login', 'gh auth setup-git'];

test('three tickets whose agents name the same commands make one open question that holds all three, and one answer starts all three', async () => {
  const db = open(':memory:'); stop = true;
  for (const id of ['H-1', 'H-2', 'H-3']) start(db, id);
  const a = await run(db, 'H-1', SAME), b = await run(db, 'H-2', SAME), c = await run(db, 'H-3', SAME);
  assert.equal(db.openQuestionIds().length, 1, JSON.stringify([a, b, c]));
  const q = db.openQuestion('H-1');
  assert.deepEqual(db.openQuestion('H-1').body.cause.kind, 'hand step');
  assert.deepEqual(b.joins, { ticket: 'H-1', round: q.round });
  assert.deepEqual(holdsOf(db, 'H-1', q.round).sort(), ['H-1', 'H-2', 'H-3']);
  // A fourth ticket that reaches the cause later joins the open question; other commands are another question.
  start(db, 'H-4'); start(db, 'H-5');
  await run(db, 'H-4', SAME); await run(db, 'H-5', ['gh auth refresh']);
  assert.deepEqual(holdsOf(db, 'H-1', q.round).sort(), ['H-1', 'H-2', 'H-3', 'H-4']);
  assert.deepEqual(db.openQuestionIds().sort(), ['H-1', 'H-5']);
  // One answer reaches every joined ticket.
  assert.ok(answer(db, 'H-1', { round: q.round, text: 'done, I ran them' }));
  stop = false;
  for (const id of ['H-1', 'H-2', 'H-3', 'H-4']) { again(db, `r-${id}`); assert.equal((await run(db, id, SAME)).state, 'done', id); }
});

test('after an answer, two tickets that hit the cause again make one new question', async () => {
  const db = open(':memory:'); stop = true;
  for (const id of ['R-1', 'R-2', 'R-3']) start(db, id);
  for (const id of ['R-1', 'R-2', 'R-3']) await run(db, id, SAME);
  const round = db.openQuestion('R-1').round;
  assert.ok(answer(db, 'R-1', { round, choice: null, text: 'ran them' }));
  for (const id of ['R-2', 'R-3']) { again(db, `r-${id}`); await run(db, id, SAME); }
  assert.deepEqual(db.openQuestionIds(), ['R-2']);
  assert.deepEqual(holdsOf(db, 'R-2', db.openQuestion('R-2').round).sort(), ['R-2', 'R-3']);
});

test('the ticket that carries the question is cancelled: the question stays while a joined ticket needs it, and closes when none does', async () => {
  const db = open(':memory:'); stop = true;
  for (const id of ['C-1', 'C-2', 'C-3']) start(db, id);
  for (const id of ['C-1', 'C-2', 'C-3']) await run(db, id, SAME);
  db.upsertTicket({ id: 'C-1', source: 'test', intent: 'cancelled' });
  const { settleUnneeded } = await import('../src/questions.mjs');
  settleUnneeded(db, ['C-1']);
  assert.equal(db.openQuestionIds().length, 1, 'C-2 and C-3 still wait on it');
  assert.ok(['C-2', 'C-3'].every(id => holdsOf(db, 'C-1', 1).includes(id)));
  for (const id of ['C-2', 'C-3']) db.upsertTicket({ id, source: 'test', intent: 'cancelled' });
  assert.equal(settleUnneeded(db, ['C-1']), 1);
  assert.equal(db.openQuestionIds().length, 0);
});

const L = layoutOf([{ id: 'oss', slots: 3, mode: 'live' }], 3, []);
const behind = n => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O', source: 'local', title: 'O', job: 'review', repo: 'web', labels: ['stream:oss'], blockers: [] });
  db.upsertTicket({ id: 'B-0', parent: 'O', source: 'local', title: 'B-0', job: 'build', repo: 'web', blockers: [] });
  for (let i = 1; i <= n; i++) db.upsertTicket({ id: `W-${i}`, parent: 'O', source: 'local', title: `W-${i}`, job: 'build', repo: 'web', blockers: ['B-0'] });
  db.startRun({ id: 'B-0#1', ticket: 'B-0', job: 'build', lane: 'oss', ttl: 60_000, owner: 't' });
  db.moveRun('B-0#1', ['running'], 'failed'); db.refreshStage('B-0');
  return db;
};

test('five tickets behind one failed blocker get one question, and Drop the blocker takes it off all five', async () => {
  const db = behind(5);
  await unstick(db, L, {}, { repos: ['web'] });
  await unstick(db, L, {}, { repos: ['web'] });
  const ids = db.openQuestionIds();
  assert.equal(ids.length, 1);
  const q = db.openQuestion(ids[0]);
  assert.deepEqual(q.body.cause, { kind: 'blocker', key: 'B-0' });
  assert.equal(holdsOf(db, ids[0], q.round).length, 5);
  answer(db, ids[0], { round: q.round, choice: 'Drop the blocker' });
  await unstick(db, L, {}, { repos: ['web'] });
  for (let i = 1; i <= 5; i++) assert.deepEqual(db.ticket(`W-${i}`).blockers, [], `W-${i}`);
});

test('a new waiter behind a blocker he answered Keep waiting for takes that answer, and nothing is asked', async () => {
  const db = behind(1);
  await unstick(db, L, {}, { repos: ['web'] });
  answer(db, 'W-1', { round: 1, choice: 'Keep waiting' });
  await unstick(db, L, {}, { repos: ['web'] });
  db.upsertTicket({ id: 'W-2', parent: 'O', source: 'local', title: 'W-2', job: 'build', repo: 'web', blockers: ['B-0'] });
  await unstick(db, L, {}, { repos: ['web'] });
  assert.equal(db.openQuestionIds().length, 0);
});

test('two open questions of one cause merge into the oldest at start, and a repeat changes nothing', async () => {
  const db = behind(2);
  await unstick(db, L, {}, { repos: ['web'] });
  // An older engine asked once for each waiter: the second ticket's question has no stored cause.
  const second = db.openQuestionIds().length === 1 ? 'W-2' : null;
  assert.equal(second, 'W-2');
  ask(db, 'W-2', { need: { kind: 'ticket' }, text: 'Drop the blocker B-0 "B-0", or keep waiting?', choices: [{ label: 'Drop the blocker', description: 'x' }, { label: 'Keep waiting', description: 'y' }], class: 'other', suggestion: 'Keep waiting', evidence: 'b', quoted: true });
  db.addEntry({ ticket: 'W-2', kind: 'note', key: 'unstick:W-2:1:blocker', body: { text: 'Asked about a stopped blocker: B-0' } });
  assert.equal(db.openQuestionIds().length, 2);
  assert.equal(mergeCauses(db), 1);
  assert.deepEqual(db.openQuestionIds(), ['W-1']);
  assert.equal(mergeCauses(db), 0);
  assert.equal(holdsOf(db, 'W-1', 1).includes('W-2'), true);
});

test('the duplicates count reads above 0 for five open questions behind one blocker, and each part adds', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'B-0', source: 'local', title: 'B-0', job: 'build', blockers: [] });
  const legacy = n => { for (let i = 1; i <= n; i++) {
    db.upsertTicket({ id: `D-${i}`, source: 'local', title: `D-${i}`, job: 'build', blockers: ['B-0'] });
    ask(db, `D-${i}`, { need: { kind: 'ticket' }, text: 'Drop the blocker B-0, or keep waiting?', choices: [{ label: 'Drop the blocker', description: 'x' }, { label: 'Keep waiting', description: 'y' }], class: 'other', suggestion: 'Keep waiting', evidence: 'b', quoted: true });
    db.addEntry({ ticket: `D-${i}`, kind: 'note', key: `unstick:D-${i}:1:blocker`, body: { text: 'Asked about a stopped blocker: B-0' } });
  } };
  legacy(5);
  // 4 beyond the first + 5 with no stored cause + 1 for no question that stores a cause yet.
  assert.equal(duplicatesCount(db, 24), 4 + 5 + 1);
  db.kv('causes-since', String(db.now() - 1000));
  assert.equal(duplicatesCount(db, 24), 4 + 5 + 1);
  assert.equal(mergeCauses(db), 4);
  assert.equal(duplicatesCount(db, 24), 1, 'the oldest keeps its cause in a stored row; no question asked since the rule started has one in its body');
});

test('a cause asked again twice after an answer inside the window adds one, and a question that stores its cause clears the last part', async () => {
  let t = 1_000_000; const db = open(':memory:', { now: () => (t += 10) });
  const cause = { kind: 'hand step', key: '["gh auth login"]' };
  const q = id => { db.upsertTicket({ id, source: 'local', title: id, job: 'build', blockers: [] }); return ask(db, id, { need: { kind: 'ticket' }, text: `Can ${id} go on after you run it?`, choices: [{ label: 'Done', description: 'It runs again.' }], class: 'other', suggestion: 'Done', evidence: 'e', quoted: true, cause, commands: ['gh auth login'] }); };
  db.kv('causes-since', String(t));
  q('A-1');
  assert.equal(duplicatesCount(db, 24), 0);
  answer(db, 'A-1', { round: 1, choice: 'Done' });
  q('A-2');
  assert.equal(duplicatesCount(db, 24), 0, 'one new question after the answer is no duplicate');
  db.addEntry({ ticket: 'A-2', kind: 'answer', round: 1, body: { choice: 'Done' } });
  q('A-3'); q('A-4');
  assert.equal(duplicatesCount(db, 24), 1 + 1, 'A-4 is a second open question of the cause, and the cause was asked twice after an answer');
  t += 25 * 3_600_000;
  assert.equal(duplicatesCount(db, 24), 1, 'outside the window only the open duplicate counts');
});

test('a single old open browser question has its cause stored at start, so the duplicates count goes from 1 to 0', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O-1', source: 'local', title: 'O-1', job: 'build', blockers: [] });
  const sees = { text: 'Can O-1 go on after you sign in to the browser?', choices: [{ label: 'Done', description: 'It runs again.' }], class: 'other', suggestion: 'Done', evidence: 'e', quoted: true };
  // A question asked by an engine that stored no cause: the step waits with the browser fault.
  ask(db, 'O-1', { need: { kind: 'ticket' }, ...sees, commands: ['open the browser'] });
  db.kv('causes-since', String(db.now() - 1000));
  const before = db.openQuestion('O-1').body;
  // A newer question stores its cause in its body, so part 4 is met.
  db.upsertTicket({ id: 'N-1', source: 'local', title: 'N-1', job: 'build', blockers: [] });
  ask(db, 'N-1', { need: { kind: 'ticket' }, ...sees, text: 'Can N-1 go on?', cause: { kind: 'hand step', key: '["other"]' }, commands: ['other'] });
  assert.equal(duplicatesCount(db, 24), 1);
  assert.equal(mergeCauses(db), 0);
  assert.equal(duplicatesCount(db, 24), 0);
  assert.deepEqual(db.openQuestion('O-1').body, before, 'its text is unchanged');
  assert.equal(mergeCauses(db), 0);
  assert.equal(duplicatesCount(db, 24), 0);
});

test('a waiting run that joined a question by its step is held by that question and round alone', () => {
  const db = open(':memory:');
  start(db, 'Q-1');
  const run = start(db, 'J-1'), other = start(db, 'J-2');
  assert.deepEqual(holdsOf(db, 'Q-1', 1), ['Q-1']);
  for (const [r, round] of [[run, 1], [other, 2]]) {
    db.setStep(r, 'build/work', 'waiting', { joins: { ticket: 'Q-1', round }, until: { kind: 'question', ticket: 'Q-1', round } });
    assert.ok(db.moveRun(r, ['running'], 'waiting'));
  }
  assert.deepEqual([holdsOf(db, 'Q-1', 1), holdsOf(db, 'Q-1', 2), holdsOf(db, 'J-1', 1)], [['Q-1', 'J-1'], ['Q-1', 'J-2'], ['J-1']]);
  again(db, run);
  assert.deepEqual(holdsOf(db, 'Q-1', 1), ['Q-1'], 'a run that goes on is held no more');
});

// The signed-out app (src/sign-in.mjs): before a run starts, the engine finds the app signed out and asks once for the site.
test('3 tickets that need one signed-out app make one question that names the site, and the answer starts all 3 with no failed try', async () => {
  const db = open(':memory:');
  mergeCauses(db); // the rule's start is recorded, as at an engine start
  const ids = ['G-1', 'G-2', 'G-3'];
  for (const id of ids) start(db, id);
  for (const id of ids) assert.ok(db.moveRun(`r-${id}`, ['running'], 'waiting'));
  const made = ids.map(id => askSignIn(db, id, signInCause('example'), { run: `r-${id}`, step: 'work', waiting: 3 }));
  assert.deepEqual(db.openQuestionIds(), ['G-1'], 'one question, not 3');
  assert.equal(made[0].asked, 1);
  assert.deepEqual(made.slice(1).map(m => m.joins), [{ ticket: 'G-1', round: 1 }, { ticket: 'G-1', round: 1 }]);
  const q = db.openQuestion('G-1');
  assert.equal(q.text ?? q.body.text, 'Sign in to example in your own Chrome');
  assert.deepEqual(q.body.cause, { kind: 'sign-in', key: 'example' });
  assert.deepEqual(holdsOf(db, 'G-1', q.round).sort(), ids);
  assert.equal(duplicatesCount(db), 0);
  assert.ok(closeSignIn(db, 'G-1', q.round));
  stop = false;
  for (const id of ids) { again(db, `r-${id}`); assert.equal((await run(db, id, SAME)).state, 'done', id); }
  assert.ok(ids.every(id => db.runsOf(id).every(r => r.state === 'done')));
  assert.deepEqual(db.openQuestionIds(), []);
});

test('the keychain question is asked once for every site, and a page that turns into a sign-in page in a run takes the same cause', () => {
  const db = open(':memory:');
  for (const id of ['K-1', 'K-2']) start(db, id);
  const a = askSignIn(db, 'K-1', KEYCHAIN_CAUSE, { run: 'r-K-1', step: 'work' }), b = askSignIn(db, 'K-2', KEYCHAIN_CAUSE, { run: 'r-K-2', step: 'work' });
  assert.ok(a.asked && b.joins);
  assert.equal((db.openQuestion('K-1').text ?? db.openQuestion('K-1').body.text), 'Approve the keychain window, with Always Allow');
  assert.deepEqual(blockedCause({ text: 'The browser shows the example sign-in page at https://example.com/login' }), { kind: 'sign-in', key: 'example' });
});
