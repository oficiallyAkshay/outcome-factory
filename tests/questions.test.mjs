import { test } from 'node:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { ask, raise, deliverQuestions, answer, takeNote, replyJob, takeInstructions, questionThread } from '../src/questions.mjs';
import { runJob } from '../src/runner.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { chat } from '../adapters/chat.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';

let clock = 1000;
const fresh = () => open(':memory:', { now: () => ++clock });
const T = id => ({ id, source: 'tracker', job: 'build', outcome: 'o' });

// Fakes: a tracker that keeps comments, a chat that keeps posts, an agent that reads notes by their ending.
function fakes() {
  const comments = [], posts = [], replies = [], runs = [];
  return {
    comments, posts, replies, runs,
    tracker: { comment: async (id, body) => { comments.push({ id, body }); return { success: true }; } },
    chat: { post: async (text, opts = {}) => { posts.push({ text, ...opts }); return { ok: true, ts: `t${posts.length}`, thread: opts.thread ?? `t${posts.length}` }; } },
    agent: {
      interpret: async n => (n.text.endsWith('?') ? { kind: 'question', text: n.text }
        : n.text.startsWith('please') ? { kind: 'instruction', text: n.text.replace(/^please /, '') }
          : { kind: 'answer', text: n.text }),
      reply: async ({ text }) => { replies.push(text); return `Answer to: ${text}`; },
      run: async args => { runs.push(args); return { result: 'ok' }; },
    },
  };
}

test('one open question per ticket: a second ask returns the open round and posts nothing', async () => {
  const db = fresh();
  db.upsertTicket(T('a'));
  const f = fakes();
  assert.equal(await raise(db, 'a', { text: 'Which name?', choices: ['x', 'y'] }, f), 1);
  assert.equal(await raise(db, 'a', { text: 'Another thing?' }, f), 1);
  assert.equal(ask(db, 'a', { text: 'And a third?' }), 1);
  assert.equal(db.entries('a', 'question').length, 1);
  assert.equal(f.comments.length, 1);
  assert.equal(f.posts.length, 1);
  await takeNote(db, 'a', { id: 'n1', text: 'x' }, { interpret: f.agent.interpret });
  assert.equal(await raise(db, 'a', { text: 'Next?' }, f), 2);
});

test('a question is posted to the tracker as a comment and to chat', async () => {
  const db = fresh();
  db.upsertTicket(T('a'));
  const f = fakes();
  await raise(db, 'a', { text: 'Which name?', choices: ['x', 'y'], suggestion: 'x' }, f);
  assert.equal(f.comments[0].id, 'a');
  assert.match(f.comments[0].body, /Which name\?/);
  assert.match(f.comments[0].body, /x \/ y/);
  assert.match(f.posts[0].text, /a: Which name\?/);
  assert.equal(questionThread(db, 'a', 1), 't1');
});

test('a question still posts to chat when the tracker fails', async () => {
  const db = fresh();
  db.upsertTicket(T('a'));
  const f = fakes();
  f.tracker.comment = async () => { throw new Error('down'); };
  await raise(db, 'a', { text: 'ok?' }, f);
  assert.equal(f.posts.length, 1);
});

test('the reply job answers a note that is a question and posts where the note came from', async () => {
  const db = fresh();
  db.upsertTicket(T('a'));
  const f = fakes();
  await raise(db, 'a', { text: 'Which name?', choices: ['x', 'y'] }, f);
  const thread = questionThread(db, 'a', 1);
  // From chat, in the question's thread: the reply goes to that thread.
  const r1 = await takeNote(db, 'a', { id: 'n1', text: 'what does x mean?', source: 'chat', thread }, { interpret: f.agent.interpret, reply: f });
  assert.equal(r1.kind, 'question');
  assert.equal(f.posts.at(-1).text, 'Answer to: what does x mean?');
  assert.equal(f.posts.at(-1).thread, thread);
  assert.equal(f.comments.length, 1);
  // From the tracker: the reply is a comment.
  await takeNote(db, 'a', { id: 'n2', text: 'and y?', source: 'linear' }, { interpret: f.agent.interpret, reply: f });
  assert.equal(f.comments.at(-1).body, 'Answer to: and y?');
  assert.equal(db.entries('a', 'reply').length, 2);
  // The question stays open; the next answer closes it.
  assert.equal(db.ticket('a').stage, 'waiting');
  const r3 = await takeNote(db, 'a', { id: 'n3', text: 'neither, use z' }, { interpret: f.agent.interpret, reply: f });
  assert.equal(r3.round, 1);
  assert.equal(db.ticket('a').stage, 'ready');
});

test('the reply job runs once per note', async () => {
  const db = fresh();
  db.upsertTicket(T('a'));
  const f = fakes();
  const note = { id: 'n1', text: 'why?', source: 'linear' };
  await replyJob(db, 'a', note, f);
  await replyJob(db, 'a', note, f);
  assert.equal(f.replies.length, 1);
  assert.equal(f.comments.length, 1);
});

test('an instruction note is recorded and does not answer the open question', async () => {
  const db = fresh();
  db.upsertTicket(T('a'));
  const f = fakes();
  await raise(db, 'a', { text: 'ok?' }, f);
  const r = await takeNote(db, 'a', { id: 'n1', text: 'please skip the tests' }, { interpret: f.agent.interpret });
  assert.equal(r.kind, 'instruction');
  assert.deepEqual(db.entries('a', 'instruction').map(e => e.body.text), ['skip the tests']);
  assert.equal(db.entries('a', 'answer').length, 0);
  assert.equal(db.ticket('a').stage, 'waiting');
});

test('the next agent step receives an instruction once; a retry of that step receives it again', async () => {
  const db = fresh();
  db.upsertTicket(T('a'));
  const f = fakes();
  await takeNote(db, 'a', { id: 'n1', text: 'please skip the tests' }, { interpret: f.agent.interpret });
  let fail = 1;
  const agent = { run: async args => { f.runs.push(args); if (fail-- > 0) throw new Error('flaky'); return { result: 'ok' }; } };
  const runbook = { id: 'b', steps: [{ id: 's1', kind: 'agent', index: 'i.md', retries: 1 }, { id: 's2', kind: 'agent', index: 'i.md' }] };
  const res = await runJob(db, { run: 'r', runbook, ticket: db.ticket('a'), adapters: { agent } });
  assert.equal(res.state, 'done');
  assert.deepEqual(f.runs.map(a => a.instructions), [['skip the tests'], ['skip the tests'], []]);
  assert.deepEqual(takeInstructions(db, 'a', 'r2', 'b/s1'), []);
});

test('the controller runs the reply job for a question note from chat', async () => {
  const db = fresh();
  const f = fakes();
  const c = createController(db, { lanes: [], slots: 0, adapters: f });
  db.upsertTicket(T('a'));
  db.addEvent({ key: 'e1', source: 'chat', type: 'note', ticket: 'a', payload: { text: 'is this live?', thread: 'th9' } });
  await c.tick();
  assert.deepEqual(f.posts, [{ text: 'Answer to: is this live?', thread: 'th9' }]);
});

test('the question.ask step posts the question', async () => {
  const db = fresh();
  db.upsertTicket(T('a'));
  const f = fakes();
  const { code } = builtins(f);
  const out = await code['question.ask']({ db, ticket: db.ticket('a'), step: { text: 'Go?' } });
  assert.equal(out, 1);
  assert.equal(f.comments.length, 1);
  assert.equal(f.posts.length, 1);
});

test('chat posts by webhook, or by the Web API with thread replies', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return { ok: true, json: async () => ({ ok: true, ts: '111.2' }) }; };
  const hook = chat({ webhook: 'https://hooks.example/x', fetchImpl });
  assert.equal((await hook.post('hi')).ok, true);
  assert.deepEqual(calls[0].body, { text: 'hi' });
  const api = chat({ token: 'xoxb-test', channel: 'C1', fetchImpl });
  const first = await api.post('q?');
  assert.equal(first.ts, '111.2');
  assert.equal(first.thread, '111.2');
  await api.post('a', { thread: first.thread });
  assert.equal(calls[1].url, 'https://slack.com/api/chat.postMessage');
  assert.equal(calls[1].init.headers.authorization, 'Bearer xoxb-test');
  assert.deepEqual(calls[1].body, { channel: 'C1', text: 'q?' });
  assert.deepEqual(calls[2].body, { channel: 'C1', text: 'a', thread_ts: '111.2' });
  assert.equal((await chat({ fetchImpl }).post('x')).ok, false);
});

test('the chat Web API reports a Slack error as not ok', async () => {
  const fetchImpl = async () => ({ ok: true, json: async () => ({ ok: false, error: 'channel_not_found' }) });
  const r = await chat({ token: 't', channel: 'C1', fetchImpl }).post('x');
  assert.equal(r.ok, false);
  assert.equal(r.error, 'channel_not_found');
});

test('the CLI agent passes instructions in its prompt and has a reply method', async () => {
  const prompts = [];
  const run = async (_c, _a, opts) => { prompts.push(opts.input); return 'RESULT: done'; };
  const a = cliAgent({ run, output: 'text' });
  await a.run({ index: 'i.md', ticket: { id: 'a' }, outputs: {}, instructions: ['skip the tests'] });
  assert.match(prompts[0], /skip the tests/);
  assert.equal(await a.reply({ ticket: { id: 'a' }, text: 'why?', question: null }), 'RESULT: done');
});

test('a note that fails to read does not stop the tick: later events apply, work starts, and with a question open the note is taken as the answer', async () => {
  // Changed 2026-12-08: a failed read used to keep the note unread, which lost the owner's answer to an open question.
  const db = open();
  const c = createController(db, { lanes: [{ id: 'm', min: 0, max: 2, rank: 1 }], slots: 2, runbooks: { build: { id: 'build', steps: [{ id: 's', kind: 'code', run: 'x' }] } }, code: { x: () => 1 },
    adapters: { agent: { interpret: async () => { throw new Error('capacity: every account is exhausted'); } } } });
  db.upsertTicket({ id: 'A', source: 't', job: 'build' });
  ask(db, 'A', { text: 'q' });
  db.addEvent({ key: 'n', source: 'linear', type: 'note', ticket: 'A', payload: { text: 'yes' } });
  db.addEvent({ key: 't', source: 't', type: 'ticket.upsert', payload: { id: 'B', job: 'build' } });
  await c.tick(); await c.settle();
  assert.ok(db.ticket('B'), 'the later event was applied');
  assert.equal(db.pendingEvents().length, 0, 'the failed event is handled, not retried forever');
  assert.deepEqual(db.entries('A', 'answer').map(e => e.body.text), ['yes'], 'the answer is kept as written');
  assert.ok(db.runs().length > 0, 'ready work started');
});

test('a blocked build agent asks its question, the run waits, and the answer reaches the agent when it resumes', async () => {
  // Live 2026-12-08: a look review ticket ended "blocked" and the engine stopped it, so the owner never saw a question.
  const db = open();
  const seen = [];
  let calls = 0;
  const run = async () => (++calls === 1 ? 'RESULT: {"status":"blocked","result":"Is the look a yes?","choices":["Yes","Fix it"],"suggestion":"Fix it"}' : 'RESULT: {"status":"done","result":"ok"}');
  const base = cliAgent({ preset: 'codex', run });
  const agent = { run: async ctx => { seen.push(ctx.instructions ?? []); return base.run(ctx); } };
  const runbook = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md', retries: 1 }] };
  const c = createController(db, { lanes: [{ id: 'all', min: 0, max: 1, rank: 1 }], slots: 1, runbooks: { build: runbook }, adapters: { agent } });
  db.addEvent({ key: 'e1', source: 'tracker', type: 'ticket.upsert', payload: { id: 'L-1', source: 'test', job: 'build', outcome: 'a' } });
  await c.tick(); await c.settle();
  assert.equal(calls, 1, 'a blocked step is not retried');
  assert.equal(db.ticket('L-1').stage, 'waiting');
  const q = db.entries('L-1', 'question').at(-1);
  assert.equal(q.body.text, 'Is the look a yes?');
  assert.deepEqual(q.body.choices, [{ label: 'Yes' }, { label: 'Fix it' }]);
  await c.tick(); await c.settle();
  assert.equal(calls, 1, 'the run waits while the question is open');
  await takeNote(db, 'L-1', { id: 'n1', text: 'Fix it' });
  await c.tick(); await c.settle();
  assert.equal(calls, 2);
  assert.match(seen[1].join('\n'), /The owner answered: Fix it/);
  assert.equal(db.ticket('L-1').stage, 'done');
});

test('an answer is never lost when the note reader fails: with a question open, the note is the answer', async () => {
  // Live 2026-12-08: a look review question carried 10 pictures; reading the owner's answer failed (spawn E2BIG) and it was kept as a plain note.
  const db = open();
  db.upsertTicket({ id: 'P-1', source: 't', job: 'build' });
  ask(db, 'P-1', { text: 'Does it look right?', choices: ['Yes', 'Fix it'], images: ['data:image/jpeg;base64,' + 'A'.repeat(1000)] });
  const r = await takeNote(db, 'P-1', { id: 'n1', text: 'B: Fix it' }, { interpret: async () => { throw new Error('spawn E2BIG'); } });
  assert.equal(r.kind, 'answer');
  assert.equal(db.entries('P-1', 'answer')[0].body.text, 'B: Fix it');
  assert.equal(db.ticket('P-1').stage, 'ready');
});

test('the note reader sends the agent only the words of the question, never its pictures', async () => {
  let prompt = '';
  const agent = cliAgent({ preset: 'codex', run: async (...a) => { prompt = JSON.stringify(a); return '{"kind":"answer","text":"yes"}'; } });
  await agent.interpret({ text: 'yes' }, { text: 'Q?', choices: ['Yes'], images: ['data:image/jpeg;base64,SECRETPIXELS'] });
  assert.ok(!prompt.includes('SECRETPIXELS'));
  assert.match(prompt, /Q\?/);
});

test('a question is a typed record: choices by label, attachments as blob links, never inline', async () => {
  const db = fresh();
  db.upsertTicket(T('a'));
  const f = fakes();
  const hash = db.putBlob(Buffer.from('picture bytes'), 'image/png');
  await raise(db, 'a', { text: 'Which logo?', choices: ['Round', { label: 'Square', description: 'sharp corners' }],
    attachments: [{ hash, name: 'logo.png', type: 'image/png' }] }, { ...f, base: 'http://engine.test' });
  const q = db.entries('a', 'question')[0].body;
  assert.deepEqual(q.choices, [{ label: 'Round' }, { label: 'Square', description: 'sharp corners' }]);
  assert.deepEqual(q.attachments, [{ hash, name: 'logo.png', type: 'image/png' }]);
  assert.equal(q.text, 'Which logo?');
  for (const out of [f.comments[0].body, f.posts[0].text]) {
    assert.match(out, /Choices: Round \/ Square \(sharp corners\)/);
    assert.ok(out.includes(`logo.png: http://engine.test/api/blobs/${hash}`));
    assert.doesNotMatch(out, /object Object|picture bytes/);
  }
});

test('a blocked agent asks the way a review does: its question reaches the tracker and chat once', async () => {
  const db = open();
  const f = fakes();
  const run = async () => 'RESULT: {"status":"blocked","result":"Which colour?","choices":["Blue","Green"]}';
  const agent = cliAgent({ preset: 'codex', run });
  const runbook = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] };
  const c = createController(db, { lanes: [{ id: 'all', min: 0, max: 1, rank: 1 }], slots: 1, runbooks: { build: runbook }, adapters: { agent, tracker: f.tracker, chat: f.chat } });
  db.addEvent({ key: 'e1', source: 'tracker', type: 'ticket.upsert', payload: { id: 'L-1', source: 'test', job: 'build', outcome: 'a' } });
  await c.tick(); await c.settle();
  await c.tick(); await c.settle();
  assert.equal(db.ticket('L-1').stage, 'waiting');
  assert.equal(f.comments.length, 1);
  assert.match(f.comments[0].body, /Which colour\?\nChoices: Blue \/ Green/);
  assert.equal(f.posts.length, 1);
  assert.equal(questionThread(db, 'L-1', 1), 't1');
});

test('a typed answer reaches the blocked agent as its choice and text when the run resumes', async () => {
  const db = open();
  const seen = [];
  let calls = 0;
  const run = async () => (++calls === 1 ? 'RESULT: {"status":"blocked","result":"Which colour?","choices":["Blue","Green"]}' : 'RESULT: {"status":"done","result":"ok"}');
  const base = cliAgent({ preset: 'codex', run });
  const agent = { run: async ctx => { seen.push(ctx.instructions ?? []); return base.run(ctx); } };
  const runbook = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] };
  const c = createController(db, { lanes: [{ id: 'all', min: 0, max: 1, rank: 1 }], slots: 1, runbooks: { build: runbook }, adapters: { agent } });
  db.addEvent({ key: 'e1', source: 'tracker', type: 'ticket.upsert', payload: { id: 'L-1', source: 'test', job: 'build', outcome: 'a' } });
  await c.tick(); await c.settle();
  assert.equal(answer(db, 'L-1', { round: 1, choice: 'Green', text: 'a darker one' }), true);
  await c.tick(); await c.settle();
  assert.equal(calls, 2);
  assert.match(seen[1].join('\n'), /The owner answered: Green: a darker one/);
  assert.equal(db.ticket('L-1').stage, 'done');
});

test('a blocked agent result carries attachments as worktree file paths, and the runner stores them as blobs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-wt-'));
  writeFileSync(join(dir, 'shot.png'), 'png bytes');
  const db = open();
  const f = fakes();
  const run = async () => 'RESULT: {"status":"blocked","result":"Does it look right?","choices":["Yes","Fix it"],"attachments":["shot.png","../outside.txt"]}';
  const agent = cliAgent({ preset: 'codex', run, cwd: dir });
  const runbook = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] };
  const c = createController(db, { lanes: [{ id: 'all', min: 0, max: 1, rank: 1 }], slots: 1, runbooks: { build: runbook }, adapters: { agent, tracker: f.tracker, base: 'http://engine.test' } });
  db.addEvent({ key: 'e1', source: 'tracker', type: 'ticket.upsert', payload: { id: 'L-1', source: 'test', job: 'build', outcome: 'a' } });
  await c.tick(); await c.settle();
  const hash = createHash('sha256').update('png bytes').digest('hex');
  assert.deepEqual(db.entries('L-1', 'question')[0].body.attachments, [{ hash, name: 'shot.png', type: 'image/png' }], 'a path outside the worktree is dropped');
  assert.equal(Buffer.from(db.blob(hash).data).toString(), 'png bytes');
  assert.ok(f.comments[0].body.includes(`shot.png: http://engine.test/api/blobs/${hash}`));
});

test('a question posted to the tracker carries a stable key, so a retried write posts it once', async () => {
  const db = fresh();
  db.upsertTicket(T('k'));
  const keys = [];
  await raise(db, 'k', { text: 'Which size?', choices: ['S', 'M'] }, { tracker: { comment: async (id, body, key) => { keys.push(key); } } });
  assert.deepEqual(keys, [db.entries('k', 'question')[0].key]);
});

test('a reply posted to the tracker carries a stable key, so a retried write posts it once', async () => {
  const db = fresh();
  db.upsertTicket(T('r'));
  const keys = [];
  await replyJob(db, 'r', { id: 'n1', text: 'Why?' }, { agent: { reply: async () => 'Because.' }, tracker: { comment: async (id, body, key) => { keys.push(key); } } });
  assert.deepEqual(keys, ['r:r:n1']);
});

test('a question whose posts failed is delivered again, and a delivered one is not posted twice', async () => {
  const db = fresh();
  db.upsertTicket(T('a'));
  const f = fakes();
  const down = { tracker: { comment: async () => { throw new Error('down'); } }, chat: { post: async () => { throw new Error('down'); } } };
  assert.equal(await raise(db, 'a', { text: 'Which name?' }, down), 1);
  assert.equal(f.comments.length + f.posts.length, 0);
  await deliverQuestions(db, f);
  assert.equal(f.comments.length, 1);
  assert.equal(f.posts.length, 1);
  assert.equal(questionThread(db, 'a', 1), 't1');
  await deliverQuestions(db, f);
  assert.equal(f.comments.length + f.posts.length, 2);
});

test('only the failed channel is sent again', async () => {
  const db = fresh();
  db.upsertTicket(T('a'));
  const f = fakes();
  await raise(db, 'a', { text: 'Which?' }, { tracker: f.tracker, chat: { post: async () => { throw new Error('down'); } } });
  await deliverQuestions(db, f);
  assert.equal(f.comments.length, 1);
  assert.equal(f.posts.length, 1);
});

test('a chat note read while a typed answer lands leaves one answer for the round', async () => {
  const db = fresh();
  db.upsertTicket(T('a'));
  ask(db, 'a', { text: 'which?' });
  const r = await takeNote(db, 'a', { id: 'n1', text: 'use x' }, {
    interpret: async n => { answer(db, 'a', { round: 1, text: 'typed' }); return { kind: 'answer', text: n.text }; },
  });
  const answers = db.entries('a', 'answer');
  assert.equal(answers.length, 1);
  assert.equal(answers[0].body.text, 'typed');
  assert.equal(answers[0].key, 'a:a:1');
  assert.equal(r.kind, 'note');
  assert.equal(db.entries('a', 'note').length, 1);
});
