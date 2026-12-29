// `chats check runs`: the agent's runs through the live chat (src/chats-runs.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { saveRun, readRuns, incomplete, runsCount, nextRun, grantMore, fileFaults, runsStep, runBrief, parseRun } from '../src/chats-runs.mjs';

const LIST = [{ id: 'press', places: ['chrome', 'webkit'] }, { id: 'long-text' }];
const NOW = { app: 'a1', engine: 'e1' };
const cases = () => ['press', 'long-text'].flatMap(c => ['chrome', 'webkit', 'mac'].filter(p => c !== 'press' || p !== 'mac').map(p => ({ case: c, place: p, picture: `${c}-${p}.png` })));
let n = 0;
const run = (o = {}) => ({ id: `r${++n}`, start: 1000 * n, end: 1000 * n + 3_600_000, code: NOW, cases: cases(), looked: { from: 0, to: 31 * 60_000 }, faults: [], ...o });
const db = rs => { const d = open(':memory:'); rs.forEach(r => saveRun(d, r)); return d; };
const count = (d, released = NOW) => runsCount(d, { list: LIST, released }).count;

test('a clean run counts, two in a row give 2', () => { assert.equal(count(db([run(), run()])), 2); });
test('an incomplete run adds nothing and ends nothing', () => {
  const d = db([run(), run({ end: undefined }), run()]);
  assert.equal(count(d), 2);
  assert.deepEqual(incomplete(run({ end: undefined }), LIST), ['no end']);
});
test('a case not reached, a missing picture, a short look and a missing version make a run incomplete', () => {
  assert.ok(incomplete(run({ cases: cases().slice(1) }), LIST).includes('not reached: press chrome'));
  assert.ok(incomplete(run({ cases: cases().map(c => ({ ...c, picture: '' })) }), LIST).some(w => /no picture/.test(w)));
  assert.ok(incomplete(run({ looked: { from: 0, to: 60_000 } }), LIST).some(w => /30 minutes/.test(w)));
  assert.ok(incomplete(run({ code: { app: 'a1' } }), LIST).includes('no chat code version in the engine'));
});
test('a faulty run sets the row back to 0 and names the fault', () => {
  const d = db([run(), run({ faults: [{ key: 'stray-key', steps: 's', picture: 'p.png', repo: 'x' }] })]);
  const r = runsCount(d, { list: LIST, released: NOW });
  assert.equal(r.count, 0);
  assert.ok(r.why.some(l => /fault stray-key/.test(l)));
});
test('a change to the chat code after a run gives 0 until a run on the new code', () => {
  const d = db([run(), run()]);
  assert.equal(count(d, { app: 'a2', engine: 'e1' }), 0);
  saveRun(d, run({ code: { app: 'a2', engine: 'e1' } }));
  assert.equal(count(d, { app: 'a2', engine: 'e1' }), 1);
});
test('the loop stops at two clean, waits on an open fault ticket, asks after 10 runs and a yes gives 10 more', () => {
  const faulty = () => run({ faults: [{ key: 'k', steps: 's', picture: 'p', repo: 'x', ticket: 'T-1' }] });
  assert.equal(nextRun(db([run(), run()]), { list: LIST, released: NOW }), 'done');
  assert.equal(nextRun(db([faulty()]), { list: LIST, released: NOW, open: () => true }), 'wait');
  assert.equal(nextRun(db([faulty()]), { list: LIST, released: NOW, open: () => false }), 'start');
  const d = db(Array.from({ length: 10 }, (_, i) => (i % 2 ? run() : faulty())));
  assert.equal(nextRun(d, { list: LIST, released: NOW }), 'ask');
  grantMore(d, NOW);
  assert.equal(nextRun(d, { list: LIST, released: NOW }), 'start');
  assert.equal(nextRun(d, { list: LIST, released: { app: 'a2', engine: 'e1' } }), 'start');
});
test('a planted fault is filed once, joins a covering ticket, and is named in the record', async () => {
  const d = db([run({ faults: [{ key: 'planted-fault', kind: 'fast presses', steps: 'press twice', picture: 'p.png', repo: 'outcome-factory' }] })]);
  const plans = [];
  const deps = { file: async p => { plans.push(p); return 'T-9'; }, outcome: 'GOAL-1', line: 3 };
  assert.deepEqual(await fileFaults(d, deps), ['T-9']);
  assert.deepEqual(await fileFaults(d, deps), []);
  assert.equal(plans.length, 1);
  assert.match(plans[0].tickets[0].body, /failing test first/);
  assert.equal(readRuns(d)[0].faults[0].ticket, 'T-9');
  const e = db([run({ faults: [{ key: 'other', steps: 's', picture: 'p', repo: 'x' }] })]);
  await fileFaults(e, { ...deps, covering: () => 'T-2', file: async () => assert.fail('filed') });
  assert.equal(readRuns(e)[0].faults[0].ticket, 'T-2');
});

const recText = (o = {}) => 'notes\nRUN: ' + JSON.stringify({ start: 1, end: 3_600_000, code: NOW, cases: cases(), looked: { from: 0, to: 31 * 60_000 }, faults: [], ...o });
test('a run that finds a planted fault is saved, filed once and named in the record; then the next run waits for the ticket', async () => {
  const d = open(':memory:'), plans = [];
  const fault = { key: 'planted-fault', kind: 'fast presses', repo: 'outcome-factory', steps: 'press twice', picture: 'p.png' };
  const deps = { list: LIST, released: NOW, outcome: 'GOAL-1', open: () => true, file: async p => { plans.push(p); return 'T-5'; }, start: async b => { assert.match(b, /session": "run"/); assert.match(b, /30 minutes/); return recText({ faults: [fault] }); } };
  assert.equal(await runsStep(d, deps), 'started');
  assert.equal(plans.length, 1);
  assert.equal(readRuns(d)[0].faults[0].ticket, 'T-5');
  assert.equal(await runsStep(d, { ...deps, start: async () => assert.fail('started') }), 'wait');
  assert.equal(plans.length, 1);
  assert.match(runsCount(d, { list: LIST, released: NOW }).why.join('\n'), /fault planted-fault \(T-5\)/);
});
test('a record the agent did not give is no run, and 10 faulty runs ask once; a yes gives 10 more', async () => {
  const d = open(':memory:'), asked = [];
  assert.equal(await runsStep(d, { list: LIST, released: NOW, start: async () => 'no line' }), 'failed');
  assert.equal(readRuns(d).length, 0);
  for (let i = 0; i < 10; i++) saveRun(d, run({ faults: [{ key: `k${i}`, steps: 's', picture: 'p', repo: 'x', ticket: 'T-1' }] }));
  let answer = null;
  const deps = { list: LIST, released: NOW, open: () => false, ask: t => { asked.push(t); return { ticket: 'G', round: 1 }; }, answer: () => answer, start: async () => recText() };
  assert.equal(await runsStep(d, deps), 'ask');
  assert.equal(await runsStep(d, deps), 'ask');
  assert.equal(asked.length, 1);
  answer = 'Yes, run 10 more';
  assert.equal(await runsStep(d, deps), 'started');
  assert.equal(parseRun('RUN: {bad', 'x'), null);
  assert.match(runBrief({ list: LIST, released: NOW, id: 'x' }), /RUN:/);
});
