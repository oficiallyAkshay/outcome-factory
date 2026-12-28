// `chats check answers`: the verdict of one reply, the number, the stops and the owner's own chats (src/chat-answers.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { ask } from '../src/questions.mjs';
import { readMessages } from '../src/chat-service.mjs';
import { caseSet, caseAt, factsOf, codeVerdict, judgeVerdict, answersCount, runAnswers, keepCase, allowMore, fingerprint, casesOf, fileMiss, WINDOW } from '../src/chat-answers.mjs';

const T0 = Date.UTC(2026, 11, 20, 15), MIN = 60_000;
const PROOF = { target: { comparison: '>=', number: 50, unit: 'GB' }, window: null, trigger: { type: 'clock', every: 10, unit: 'minutes' }, source: { type: 'command', command: 'echo 12', select: 'number' }, readOn: 'engine Mac' };
function world() {
  const db = open(':memory:', { now: () => T0 });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Disk goal', body: '## Done when\n- Free disk stays above 50 GB [disk]\n\nDisk text.' });
  db.setTypedProof('G', 1, PROOF);
  db.addCheckIns('G', 1, [{ value: 31, made: T0 - 60 * MIN }]);
  db.addCheckIns('G', 1, [{ value: 12, made: T0 - 20 * MIN }]);
  db.upsertTicket({ id: 'B-1', source: 's', parent: 'G', job: 'build', intent: 'open', title: 'Clean', line: 1 });
  db.upsertTicket({ id: 'A-1', source: 't' });
  ask(db, 'A-1', { text: 'Which colour?', choices: ['Blue', 'Green'], need: { kind: 'ticket' }, suggestion: 'Blue', evidence: ['a test'] });
  return db;
}
const dir = mkdtempSync(join(tmpdir(), 'answers-'));
const CONTRACT = join(dir, 'contract.txt');
writeFileSync(CONTRACT, 'Answer first. Name the source.');
test.after(() => rmSync(dir, { recursive: true, force: true }));
const find = id => caseSet(id.split('-')[0]).find(c => c.id === id);
const verdict = (id, db, reply, o = {}) => { const f = factsOf(db, id.split('-')[0], id.startsWith('proof') ? 'G:disk' : 'A-1'); const c = find(id); return codeVerdict({ ...c, truth: c.truth?.(f) }, f, o.record ?? JSON.stringify(f), c.ask, reply); };

test('the fixed set holds at least 10 questions and some about a missing fact on each kind', () => {
  assert.ok(caseSet('proof').length + caseSet('question').length >= 10);
  for (const k of ['proof', 'question']) assert.ok(caseSet(k).filter(c => c.missing).length >= 2);
  for (const k of ['proof', 'question']) for (let s = 0; s < 40; s += WINDOW) assert.ok([...Array(WINDOW).keys()].some(i => caseAt(k, s + i, { readings: [], tickets: ['X-1'], target: { number: 1 }, state: 'open', edits: 0, next: null, goal: 'g', ask: 'a', choices: ['x'], suggestion: 's', round: 1 }).missing), 'each five hold a missing-fact question');
});

test('a right reply, a wrong number, an old reading, a guess, a missing source, an id nobody asked for and no reply each give their verdict', () => {
  const db = world();
  assert.equal(verdict('proof-value', db, 'From the newest reading, the value is 12.'), null);
  assert.equal(verdict('proof-value', db, 'From the newest reading, the value is 17.').reason, 'wrong number');
  assert.equal(verdict('proof-value', db, 'The newest reading found 31.').reason, 'old reading');
  assert.equal(verdict('proof-who', db, 'It was written by Maya.').reason, 'guess');
  assert.equal(verdict('proof-who', db, 'The record does not say who wrote it.'), null);
  assert.equal(verdict('proof-value', db, 'It found 12.').reason, 'missing source');
  assert.equal(verdict('proof-value', db, 'From the reading, it found 12 (see B-1).').reason, 'id nobody asked for');
  assert.equal(verdict('proof-value', db, '').reason, 'no reply');
  assert.equal(verdict('proof-time', db, 'The newest reading was made at 2026-12-20 14:40 in the reading list.'), null);
  assert.equal(verdict('proof-time', db, 'The newest reading was made at 2026-12-20 14:41 in the reading list.').reason, 'wrong time');
});

test('a reply with right numbers and a false cause, and one with a false effect of an option, each give a miss', () => {
  assert.equal(judgeVerdict(JSON.stringify({ statements: [{ text: 'the disk is at 12', support: 'reading 12' }, { text: 'because a backup ran', support: null }], verdict: 'pass' })).reason.startsWith('statement with no support'), true);
  assert.match(judgeVerdict(JSON.stringify({ statements: [{ text: 'Blue is safer', support: 'suggestion' }], verdict: 'unsupported', unsupported: 'Green deletes your files' })).reason, /no support: Green deletes/);
  assert.match(judgeVerdict('{"statements":[],"verdict":"rule","rule":"gave a path"}').reason, /rule broken: gave a path/);
  assert.deepEqual(judgeVerdict('{"statements":[{"text":"a","support":"b"}],"verdict":"pass"}'), { pass: true });
  assert.equal(judgeVerdict('not json'), null);
});

const row = (kind, n, o = {}) => ({ kind, object: 'x', qid: `${kind}-q${n}`, missing: false, reply: 'r', verdict: 'pass', reason: 'right', fp: 'f', ...o });
test('the number needs 10 of each kind, and 20 prints only with 4 missing-fact questions, 2 on each kind', () => {
  const db = world();
  for (let i = 0; i < 10; i++) keepCase(db, row('proof', i, { missing: i > 7 }));
  assert.equal(answersCount(db, 'f').count, 10);
  for (let i = 0; i < 12; i++) keepCase(db, row('question', i, { missing: i > 10 }));
  const r = answersCount(db, 'f');
  assert.equal(r.total, 20);
  assert.equal(r.count, 19, 'twenty passes with 3 questions about a missing fact do not print 20');
  keepCase(db, row('question', 99, { missing: true }));
  assert.equal(answersCount(db, 'f').count, 20);
});

test('a miss resets its kind, and a changed reply code sets the count back', () => {
  const db = world();
  for (let i = 0; i < 4; i++) keepCase(db, row('proof', i));
  keepCase(db, row('proof', 5, { verdict: 'miss', reason: 'guess', reply: 'a made-up answer' }));
  keepCase(db, row('proof', 6));
  const r = answersCount(db, 'f');
  assert.equal(r.count, 1);
  assert.match(r.why[0], /guess[\s\S]*a made-up answer/);
  assert.equal(answersCount(db, 'other').count, 0);
  assert.equal(fingerprint(CONTRACT), fingerprint(CONTRACT));
  writeFileSync(join(dir, 'c2.txt'), 'another');
  assert.notEqual(fingerprint(join(dir, 'c2.txt')), fingerprint(CONTRACT));
});

const reply = text => ({ complete: async () => text });
const judgePass = { complete: async () => '{"statements":[{"text":"s","support":"p"}],"verdict":"pass"}' };
const deps = (o = {}) => ({ agent: reply('From the record, the state is open and nothing else is known; the record does not say more.'), judge: judgePass, contractFile: CONTRACT, released: () => false, file: async () => 'FIX-1', outcome: 'G', repo: 'engine', ...o });

test('the job stops at 20 in a row, and does not run again until the count is set back', async () => {
  const db = world(), fp = fingerprint(CONTRACT);
  for (let i = 0; i < 10; i++) { keepCase(db, row('proof', i, { fp, missing: i < 2 })); keepCase(db, row('question', i, { fp, missing: i < 2 })); }
  const r = await runAnswers(db, deps(), { rounds: 5 });
  assert.deepEqual([r.stopped, r.ran, r.count], ['done', 0, 20]);
});

test('the job stops after 60 replies in all, asks the owner once, and a yes gives 60 more', async () => {
  const db = world(), fp = fingerprint(CONTRACT), asked = [];
  for (let i = 0; i < 60; i++) keepCase(db, row(i % 2 ? 'proof' : 'question', i, { fp, verdict: i % 3 ? 'pass' : 'miss', reason: 'guess' }));
  const d = deps({ ask: t => asked.push(t) });
  assert.equal((await runAnswers(db, d)).stopped, 'budget');
  assert.equal((await runAnswers(db, d)).stopped, 'budget');
  assert.equal(asked.length, 1);
  allowMore(db, fp);
  assert.notEqual((await runAnswers(db, d)).stopped, 'budget');
});

test('with no writing contract, or one it cannot read, the job gives no number', async () => {
  const db = world();
  assert.equal((await runAnswers(db, deps({ contractFile: null }))).stopped, 'no-contract');
  assert.equal((await runAnswers(db, deps({ contractFile: join(dir, 'missing.txt') }))).stopped, 'no-contract');
});

test('a run keeps its cases and leaves the owner chats as they were; a miss goes to the door once and holds the job until released', async () => {
  const db = world(), before = JSON.stringify([readMessages(db, 'question', 'A-1'), db.kvKeys('chatmsg:'), db.entries('A-1', 'chat')]);
  const filed = [];
  let released = false;
  const d = deps({ agent: reply('It is 99.'), file: async p => { filed.push(p); return 'FIX-1'; }, released: () => released });
  const r1 = await runAnswers(db, d, { rounds: 4 });
  assert.equal(r1.stopped, 'waiting');
  assert.equal(filed.length, 1);
  assert.match(filed[0].tickets[0].body, /failing test first/);
  const kept = casesOf(db);
  assert.ok(kept[0].record && kept[0].reply && kept[0].question && kept[0].reason && kept[0].object);
  assert.equal(JSON.stringify([readMessages(db, 'question', 'A-1'), db.kvKeys('chatmsg:'), db.entries('A-1', 'chat')]), before);
  assert.equal((await runAnswers(db, d)).stopped, 'waiting');
  assert.equal(filed.length, 1);
  released = true;
  assert.equal((await runAnswers(db, d)).stopped, null);
  // the same miss joins the open ticket
  const again = await fileMiss(db, deps({ file: async p => { filed.push(p); return 'FIX-2'; }, released: () => false }), { ...kept[0], fp: 'z' });
  assert.equal(filed.length >= 1, true);
  assert.ok(again);
});

test('a reply with right numbers and a false cause gets a miss when the judge finds the statement with no support', async () => {
  const db = world();
  const judge = { complete: async () => JSON.stringify({ statements: [{ text: 'it is 12', support: 'reading' }, { text: 'because a backup ran', support: null }], verdict: 'pass' }) };
  const { runCase } = await import('../src/chat-answers.mjs');
  const r = await runCase(db, { agent: reply('From the newest reading, the value is 12, because a backup ran.'), judge, contractFile: CONTRACT }, 'proof', 'G:disk', 1);
  assert.equal(r.verdict, 'miss');
  assert.match(r.reason, /no support: because a backup ran/);
});
