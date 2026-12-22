// A findings list or a set of choices that goes back to its agent (for a picture, a pair, a split) is never cut in the middle, and
// what the second pass leaves out is never lost: it is asked as first given, unless the agent takes it back by name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { backList, keepHeld, withdrawnOf, CHOICES, pickQuestion, reaskForPairs } from '../src/picks.mjs';
import { ask } from '../src/questions.mjs';
import { parseResult } from '../adapters/agent/result.mjs';

const LONG = 'The release waits ten minutes before it fails and nobody is told why. '.repeat(11).trim();
const seenOne = more => ({ key: 'footer-gap', title: 'The footer overlaps the text', problem: 'Impact: a line is hidden on a phone.', visible: true, ...more });
const pair = { images: [{ label: 'Before', image: 'before.png', shows: 'screen' }, { label: 'After', image: 'after.png', shows: 'screen' }] };
const hidden = n => ({ key: `slow-step-${n}`, title: `Step ${n} waits too long`, problem: `Impact: step ${n} is slow. ${LONG}`, visible: false });
const THIRTEEN = [seenOne(), ...Array.from({ length: 12 }, (_, i) => hidden(i + 1))];
const done = (findings, more = {}) => ({ status: 'done', result: 'found', findings, ...more });
// The list an instruction holds, read back as JSON: a list cut in the middle does not parse.
const listIn = (text, mark) => JSON.parse(text.slice(text.indexOf(mark)).replace(/^.*?n full: /s, '').split(/\]\.(?: The engine holds|$)/)[0] + ']');

function audit(...turns) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'A', source: 's', title: 'Audit the page', job: 'audit', intent: 'open' });
  db.startRun({ id: 'A#1', ticket: 'A', job: 'audit' });
  const dir = mkdtempSync(join(tmpdir(), 'lists-'));
  for (const f of ['before.png', 'after.png']) writeFileSync(join(dir, f), `${f} bytes`);
  const heard = [];
  const agent = { dir: async () => dir, run: async ({ instructions }) => { heard.push(instructions.join('\n')); return turns[Math.min(heard.length, turns.length) - 1]; } };
  const go = () => runJob(db, { run: 'A#1', runbook: { id: 'audit', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] }, ticket: db.ticket('A'), adapters: { agent, tracker: local({ db }) }, code: {} });
  return { db, go, heard };
}
const sentBack = db => db.entries('A', 'instruction').find(x => x.key.startsWith('pick-pictures:')).body.text;

test('13 findings longer than 8,000 characters go back for one picture, the agent returns 9, and the question holds all 13', async () => {
  assert.ok(JSON.stringify(THIRTEEN).length > 8000);
  const { db, go, heard } = audit(done(THIRTEEN), done([seenOne(pair), ...THIRTEEN.slice(1, 9)]));
  assert.equal((await go()).state, 'waiting');
  assert.equal(heard.length, 2);
  const q = db.openQuestion('A').body;
  assert.deepEqual(q.picks.map(p => p.key), THIRTEEN.map(f => f.key), 'all 13 are asked, in their first order');
  assert.deepEqual(q.picks[0].images.map(s => s.label), ['Before', 'After'], 'the one sent back carries its pictures');
  assert.match(q.picks[12].text, /step 12 is slow/, 'a finding the second list left out keeps its first form');
  assert.match(db.entries('A', 'note').find(x => x.key.startsWith('pick-kept:')).body.text, /left out 4 of the 13 findings held/);
});

test('the findings send-back holds only the findings that need a picture, in full, and names the others as held', async () => {
  const { db, go } = audit(done(THIRTEEN), done(THIRTEEN.map(f => (f.key === 'footer-gap' ? seenOne(pair) : f))));
  await go();
  const text = sentBack(db);
  const list = listIn(text, 'Your list was:');
  assert.deepEqual(list.map(f => f.key), ['footer-gap']);
  assert.equal(list[0].problem, 'Impact: a line is hidden on a phone.');
  assert.match(text, /The engine holds the other 12 findings as you gave them: slow-step-1; .*slow-step-12\./);
  assert.match(text, /"withdrawn"/);
  assert.equal(db.openQuestion('A').body.picks.length, 13);
});

test('a finding the agent withdraws by name in the second pass is not asked', async () => {
  const { db, go } = audit(done(THIRTEEN), done([seenOne(pair), ...THIRTEEN.slice(1, 9)], { withdrawn: ['slow-step-12'] }));
  assert.equal((await go()).state, 'waiting');
  const keys = db.openQuestion('A').body.picks.map(p => p.key);
  assert.equal(keys.length, 12);
  assert.ok(!keys.includes('slow-step-12'));
  assert.ok(keys.includes('slow-step-11'), 'one that is only left out is still asked');
  assert.match(db.entries('A', 'note').find(x => x.key.startsWith('pick-kept:')).body.text, /Taken back by name, not asked: slow-step-12/);
  assert.deepEqual(parseResult('RESULT: {"status":"done","result":"r","withdrawn":["slow-step-12"]}').withdrawn, ['slow-step-12'], 'the result line carries the word');
});

test('an open pick that goes back for its pairs at engine start holds its whole list too', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'A', source: 's', title: 'Audit', job: 'audit', intent: 'open' });
  db.startRun({ id: 'A#1', ticket: 'A', job: 'audit' });
  const { visible, ...old } = seenOne({ image: 'a'.repeat(64) });
  const round = ask(db, 'A', pickQuestion([old, ...THIRTEEN.slice(1)]));
  db.setStep('A#1', 'audit/make', 'waiting', { picks: { round, out: { status: 'done', result: 'found' } }, until: { kind: 'question', ticket: 'A', round } });
  db.moveRun('A#1', ['running'], 'waiting', { keepStage: true });
  assert.equal(reaskForPairs(db), 1);
  const text = db.entries('A', 'instruction').find(x => x.key.startsWith('pick-pairs:')).body.text;
  assert.deepEqual(listIn(text, 'Your list was:').map(f => f.key), ['footer-gap']);
  assert.match(text, /holds the other 12 findings/);
});

// ---- The choices of a question that goes back ----------------------------------------------------------------------------------
const choice = n => ({ label: `Fix the header ${n}`, description: `The page header ${n} changes. ${LONG}` });
const MANY = Array.from({ length: 12 }, (_, i) => choice(i + 1));

async function build(...questions) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'A', source: 's', title: 'Look at the page', job: 'build', intent: 'open' });
  db.startRun({ id: 'A#1', ticket: 'A', job: 'build' });
  const dir = mkdtempSync(join(tmpdir(), 'lists-'));
  for (let i = 1; i <= 12; i++) writeFileSync(join(dir, `h${i}.png`), `picture ${i}`);
  const heard = [];
  const agent = { dir: async () => dir, run: async ({ instructions }) => {
    heard.push(instructions.join('\n'));
    const q = questions[Math.min(heard.length, questions.length) - 1];
    throw Object.assign(new Error('blocked'), { blocked: true, question: { text: 'Which fixes do you want?', multi: true, suggestion: 'Fix the header 1', evidence: ['e'], files: [], ...q } });
  } };
  await runJob(db, { run: 'A#1', runbook: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] }, ticket: db.ticket('A'), adapters: { agent, tracker: local({ db }) }, code: {} });
  return { db, heard };
}
const withPicture = (c, i) => ({ ...c, image: `h${i + 1}.png` });

test('choices longer than 8,000 characters go back whole, and a choice the next question leaves out is still asked', async () => {
  assert.ok(JSON.stringify(MANY).length > 8000);
  const { db, heard } = await build({ choices: MANY }, { choices: MANY.slice(0, 9).map(withPicture) });
  assert.equal(heard.length, 2);
  const text = db.entries('A', 'instruction').find(x => x.key.startsWith('ask-pictures:')).body.text;
  const list = listIn(text, 'Your choices were:');
  assert.deepEqual(list, MANY, 'each choice that needs a picture is there whole');
  const q = db.openQuestion('A').body;
  assert.deepEqual(q.choices.map(c => c.label), MANY.map(c => c.label), 'all 12 choices are asked');
  assert.ok(q.choices[0].image && !q.choices[11].image);
});

test('a choice the agent withdraws by name is not asked, and a question with a new choice is taken as it is', async () => {
  const less = await build({ choices: MANY }, { choices: MANY.slice(0, 9).map(withPicture), withdrawn: ['Fix the header 12'] });
  assert.deepEqual(less.db.openQuestion('A').body.choices.map(c => c.label), MANY.slice(0, 11).map(c => c.label));
  const other = [{ label: 'Fix the footer', description: 'The page footer changes.', image: 'h1.png' }, { label: 'Fix the menu', description: 'The page menu changes.', image: 'h2.png' }];
  const fresh = await build({ choices: MANY }, { choices: other });
  assert.deepEqual(fresh.db.openQuestion('A').body.choices.map(c => c.label), ['Fix the footer', 'Fix the menu']);
});

// ---- The parts ---------------------------------------------------------------------------------------------------------------
test('no list is cut in the middle: the named things go whole, the others by name, and a data address is not sent', () => {
  const list = Array.from({ length: 40 }, (_, i) => ({ key: `k${i}`, title: `T${i}`, problem: LONG }));
  const text = backList(list, [list[3], list[30]]);
  assert.deepEqual(listIn(`Your list was: ${text}`, 'Your list was:'), [list[3], list[30]]);
  assert.equal(text.match(/k\d+(?=;|\.)/g).length, 38, 'each held one is named');
  const all = backList(list, list);
  assert.deepEqual(listIn(`Your list was: ${all}`, 'Your list was:'), list);
  assert.doesNotMatch(all, /The engine holds/);
  const shown = backList(['Yes', { label: 'Wide', image: `data:image/png;base64,${'A'.repeat(9000)}`, images: [{ label: 'One', image: 'one.png' }] }], ['Yes'], CHOICES);
  assert.match(shown, /1 choice named above, in full: \["Yes"\]\. The engine holds the other 1 choice as you gave it: Wide\./);
  assert.doesNotMatch(backList([{ label: 'Wide', image: `data:image/png;base64,${'A'.repeat(9000)}` }], [], CHOICES) + JSON.stringify(CHOICES.show({ label: 'Wide', image: 'data:image/png;base64,AAAA' })), /base64/);
});

test('the second list is matched to the held one by key', () => {
  const held = [{ key: 'a', text: 'first a' }, { key: 'b', text: 'first b' }, { key: 'c', text: 'first c' }];
  const got = keepHeld(held, [{ key: 'b', text: 'second b' }, { key: 'd', text: 'new d' }], withdrawnOf({ withdrawn: ['C'] }));
  assert.deepEqual(got.list, [{ key: 'a', text: 'first a' }, { key: 'b', text: 'second b' }, { key: 'd', text: 'new d' }]);
  assert.deepEqual(got.kept.map(f => f.key), ['a']);
  assert.deepEqual(got.withdrawn.map(f => f.key), ['c']);
});
