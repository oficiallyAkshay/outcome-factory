// Every chat message ends in a reply or a named failure, and `questions check chat-replies` counts the replies (src/chat-replies.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { ask } from '../src/questions.mjs';
import { readChat, sendChat, chatErrorLine } from '../src/question-chat.mjs';
import { chatReplies } from '../src/chat-replies.mjs';

const Q = { text: 'Which colour?', choices: ['Blue', 'Green'], need: { kind: 'ticket' }, suggestion: 'Blue', evidence: ['a test'] };
const T0 = 1_800_000_000_000;
function board(extra = ['A-1']) {
  const clock = { t: T0 };
  const db = open(':memory:', { now: () => clock.t });
  for (const id of extra) { db.upsertTicket({ id, source: 't' }); ask(db, id, Q); }
  return { db, clock };
}
const says = reply => ({ complete: async () => JSON.stringify({ reply }) });
const never = { complete: () => new Promise(() => {}) };
const quiet = { log: () => {} };
// A message at the clock's time with its reply `after` ms later, or a failure mark.
function message(db, clock, n, how, { ticket = 'A-1', after = 1000 } = {}) {
  const key = `chat:${ticket}:${n}`;
  db.addEntry({ ticket, kind: 'chat', round: 1, key, body: { from: 'owner', text: `m${n}` } });
  const sent = clock.t;
  clock.t += after;
  if (how === 'reply') db.addEntry({ ticket, kind: 'chat', round: 1, key: `${key}:reply`, body: { from: 'agent', to: key, text: 'ok' } });
  if (how === 'fail') db.addEntry({ ticket, kind: 'chat', round: 1, key: `${key}:fail:1`, body: { from: 'agent', to: key, text: '', failed: true, error: 'x' } });
  clock.t = sent + 60_000;
  return key;
}
const NOW = db => db.now() + 200_000;

test('a message with no reply after 90 seconds is marked failed and the history shows it', async () => {
  const { db, clock } = board();
  db.addEntry({ ticket: 'A-1', kind: 'chat', round: 1, key: 'chat:A-1:1', body: { from: 'owner', text: 'Why?' } });
  clock.t += 89_000;
  assert.equal(readChat(db, 'A-1')[0].status, 'waiting');
  clock.t += 2000;
  const m = readChat(db, 'A-1')[0];
  assert.equal(m.status, 'failed');
  const mark = db.entries('A-1', 'chat').find(e => e.body.failed);
  assert.match(mark.body.error, /no reply came within 90 seconds/);
  readChat(db, 'A-1');
  assert.equal(db.entries('A-1', 'chat').filter(e => e.body.failed).length, 1);
});

test('a reply run that never ends fails the message at its time limit', async () => {
  const { db } = board();
  const lines = [];
  const r = await sendChat(db, never, 'A-1', { text: 'Why?', replyMs: 20, log: l => lines.push(l) });
  assert.equal(r.status, 502);
  assert.equal(readChat(db, 'A-1')[0].status, 'failed');
  assert.match(lines[0], /question-chat error A-1 chat:A-1:1 no reply came within 90 seconds/);
});

test('send again sends the same text and stores the reply', async () => {
  const { db } = board();
  await sendChat(db, never, 'A-1', { text: 'Why blue?', replyMs: 10, ...quiet });
  const seen = [];
  const r = await sendChat(db, { complete: async p => { seen.push(p); return JSON.stringify({ reply: 'Because.' }); } }, 'A-1', { retry: 'chat:A-1:1', ...quiet });
  assert.equal(r.status, 200);
  assert.match(seen[0], /Owner: Why blue\?/);
  const chat = readChat(db, 'A-1');
  assert.deepEqual(chat.map(m => m.text), ['Why blue?', 'Because.']);
  assert.equal(chat[0].status, 'sent');
});

test('an empty reply and an error text are failures, never replies', async () => {
  for (const reply of ['', '   ', 'Error: overloaded', 'API Error: 529 try later']) {
    const { db } = board();
    const r = await sendChat(db, says(reply), 'A-1', { text: 'Why?', ...quiet });
    assert.equal(r.status, 502, reply);
    assert.equal(db.entries('A-1', 'chat').filter(e => e.body.from === 'agent' && !e.body.failed).length, 0);
    assert.equal(readChat(db, 'A-1')[0].status, 'failed');
  }
  const { db } = board();
  assert.equal((await sendChat(db, { complete: async () => 'Error: the call failed' }, 'A-1', { text: 'Why?', ...quiet })).status, 502);
  assert.equal((await sendChat(db, says('The error is in option 2.'), 'A-1', { text: 'Where?', ...quiet })).status, 200);
});

test('10 replies print 10', () => {
  const { db, clock } = board();
  for (let n = 1; n <= 10; n++) message(db, clock, n, 'reply');
  assert.equal(chatReplies(db, '', NOW(db)).count, 10);
});

test('one failure in the newest 10 keeps the count; two reset it', () => {
  const one = board();
  for (let n = 1; n <= 9; n++) message(one.db, one.clock, n, n === 5 ? 'fail' : 'reply');
  assert.equal(chatReplies(one.db, '', NOW(one.db)).count, 8);
  const two = board();
  for (let n = 1; n <= 9; n++) message(two.db, two.clock, n, n === 3 || n === 6 ? 'fail' : 'reply');
  const r = chatReplies(two.db, '', NOW(two.db));
  assert.equal(r.count, 3);
  assert.match(r.why[0], /second failure/);
});

test('a message with no reply and no mark after 90 seconds resets; a young one waits', () => {
  const { db, clock } = board();
  for (let n = 1; n <= 3; n++) message(db, clock, n, 'reply');
  db.addEntry({ ticket: 'A-1', kind: 'chat', round: 1, key: 'chat:A-1:4', body: { from: 'owner', text: 'lost' } });
  clock.t += 10_000;
  assert.equal(chatReplies(db, '', clock.t).count, 3);
  assert.equal(chatReplies(db, '', clock.t + 100_000).count, 0);
});

test('a reply stored on another question than its message resets', () => {
  const { db, clock } = board(['A-1', 'B-2']);
  message(db, clock, 1, 'reply');
  const key = 'chat:A-1:2';
  db.addEntry({ ticket: 'A-1', kind: 'chat', round: 1, key, body: { from: 'owner', text: 'm2' } });
  db.addEntry({ ticket: 'B-2', kind: 'chat', round: 1, key: `${key}:reply`, body: { from: 'agent', to: key, text: 'ok' } });
  const r = chatReplies(db, '', NOW(db));
  assert.equal(r.count, 0);
  assert.match(r.why[0], /not on its own question/);
});

test('a slow reply adds nothing and planted questions are left out', () => {
  const { db, clock } = board();
  message(db, clock, 1, 'reply');
  message(db, clock, 2, 'reply', { after: 31_000 });
  message(db, clock, 3, 'reply');
  assert.equal(chatReplies(db, '', NOW(db)).count, 2);
  db.addEntry({ ticket: 'planted-chat-open', kind: 'chat', round: 1, key: 'chat:planted-chat-open:1', body: { from: 'owner', text: 'x' } });
  assert.equal(chatReplies(db, '', NOW(db)).count, 2);
});

test('an engine log error that no message shows as a named failure resets the count and --why prints it', () => {
  const { db, clock } = board();
  const first = clock.t;
  for (let n = 1; n <= 4; n++) message(db, clock, n, 'reply');
  const at = first + 120_000;
  const route = chatErrorLine('A-1', null, 'database is locked', at);
  const r = chatReplies(db, `noise\n${route}\n`, NOW(db));
  assert.equal(r.count, 0);
  assert.ok(r.why.some(l => l.includes('database is locked')));
  const old = chatErrorLine('A-1', null, 'old', first - 5000);
  assert.equal(chatReplies(db, `${old}\n`, NOW(db)).count, 4);
});

test('a log error of a message that shows as a named failure resets nothing', () => {
  const { db, clock } = board();
  const first = clock.t;
  message(db, clock, 1, 'reply');
  const bad = message(db, clock, 2, 'fail');
  message(db, clock, 3, 'reply');
  const line = chatErrorLine('A-1', bad, 'the agent sent no reply', first + 90_000);
  assert.equal(chatReplies(db, `${line}\n`, NOW(db)).count, 2);
  const other = chatErrorLine('A-1', 'chat:A-1:99', 'the agent sent no reply', first + 90_000);
  assert.equal(chatReplies(db, `${other}\n`, NOW(db)).count, 0);
});

test('the command prints one number, and an unreadable log or store exits with an error', () => {
  const dir = mkdtempSync(join(tmpdir(), 'chatr-'));
  const cfg = join(dir, 'of.json');
  writeFileSync(cfg, JSON.stringify({ db: 'chat.db' }));
  const run = (...a) => spawnSync(process.execPath, ['bin/of.mjs', 'questions', 'check', 'chat-replies', '--config', cfg, ...a], { encoding: 'utf8', env: { ...process.env, HOME: dir } });
  const noStore = run();
  assert.notEqual(noStore.status, 0);
  assert.equal(noStore.stdout, '');
  const db = open(join(dir, 'chat.db')); db.close();
  const noLog = run();
  assert.notEqual(noLog.status, 0);
  assert.equal(noLog.stdout, '');
  assert.match(noLog.stderr, /cannot read the engine log/);
  for (const place of ['engine.log', 'serve.log', join('Library', 'Logs', 'Outcome Factory', 'engine.log')]) assert.ok(noLog.stderr.includes(place), `names ${place}`);
  mkdirSync(join(dir, 'Library', 'Logs', 'Outcome Factory'), { recursive: true });
  writeFileSync(join(dir, 'Library', 'Logs', 'Outcome Factory', 'engine.log'), '');
  const viaApp = run();
  assert.equal(viaApp.status, 0);
  assert.equal(viaApp.stdout, '0\n');
  rmSync(join(dir, 'Library'), { recursive: true });
  mkdirSync(join(dir, '.outcome-factory'));
  writeFileSync(join(dir, '.outcome-factory', 'serve.log'), '');
  const viaService = run();
  assert.equal(viaService.status, 0);
  assert.equal(viaService.stdout, '0\n');
  writeFileSync(join(dir, 'engine.log'), '');
  const good = run();
  assert.equal(good.status, 0);
  assert.equal(good.stdout, '0\n');
  assert.equal(run('--why').stdout, '0\n');
});
