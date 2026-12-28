// An audit finding that changes something visible carries two labeled pictures, Before and After, so the owner judges the fix by
// looking at it. After is a real rendering of the fix, never a drawing. A finding with nothing visible carries no picture. An open
// pick question asked before this goes back to its agent once for the pairs and is asked again with them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { pickQuestion, reaskForPairs } from '../src/picks.mjs';
import { ask } from '../src/questions.mjs';

const RUNBOOK = { id: 'audit', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] };
const seenOne = more => ({ key: 'footer-gap', title: 'The footer overlaps the text', problem: 'Impact: a line is hidden on a phone.', ...more });
const codeOne = { key: 'retry-loop', title: 'Releases retry forever', problem: 'Impact: a release waits 10 minutes before it fails.', detail: 'src/release.mjs:40 retries with no limit.', visible: false };
const pair = (b = 'before.png', a = 'after.png') => ({ images: [{ label: 'Before', image: b, shows: 'screen' }, { label: 'After', image: a, shows: 'screen' }] });

function setup(...turns) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'A', source: 's', title: 'Audit the page', labels: ['role:audit-pick'], job: 'audit', intent: 'open' });
  db.startRun({ id: 'A#1', ticket: 'A', job: 'audit' });
  const dir = mkdtempSync(join(tmpdir(), 'pairs-'));
  for (const f of ['before.png', 'after.png', 'gap.png']) writeFileSync(join(dir, f), `${f} bytes`);
  writeFileSync(join(dir, 'after.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  const heard = [];
  const agent = { dir: async () => dir, run: async ({ instructions }) => { heard.push(instructions.join('\n')); const t = turns[Math.min(heard.length, turns.length) - 1]; if (t instanceof Error) throw t; return t; } };
  const go = () => runJob(db, { run: 'A#1', runbook: RUNBOOK, ticket: db.ticket('A'), adapters: { agent, tracker: local({ db }) }, code: {} });
  return { db, go, heard };
}
const done = (...findings) => ({ status: 'done', skill: 'skills/audit@pinned', parts: [{ part: 'all', ran: 'ran' }], result: 'found', findings });
const nameOf = (q, hash) => q.attachments.find(a => a.hash === hash)?.name;

test('a visible finding carries two labeled pictures, Before and After, on its choice and its pick', async () => {
  const { db, go, heard } = setup(done(seenOne(pair()), codeOne));
  assert.equal((await go()).state, 'waiting');
  assert.equal(heard.length, 1, 'a finding with its pair is not sent back');
  const q = db.openQuestion('A').body;
  const shots = q.choices[0].images;
  assert.deepEqual(shots.map(s => s.label), ['Before', 'After']);
  assert.deepEqual(shots.map(s => nameOf(q, s.image)), ['before.png', 'after.png']);
  assert.deepEqual(q.picks[0].images.map(s => s.label), ['Before', 'After']);
  assert.ok(!q.choices[1].image && !q.choices[1].images, 'the finding with nothing visible carries no picture');
});

test('a visible finding with one picture is sent back once for its Before and After, and the second pass shows the pair', async () => {
  const { db, go, heard } = setup(done(seenOne({ image: 'gap.png' }), codeOne), done(seenOne(pair()), codeOne));
  assert.equal((await go()).state, 'waiting');
  assert.equal(heard.length, 2);
  assert.match(heard[1], /The footer overlaps the text/);
  assert.match(heard[1], /"label":"Before".*"label":"After"/);
  assert.match(heard[1], /real rendering of the proposed fix/);
  assert.doesNotMatch(heard[1].split('Your list was')[0], /Releases retry forever/, 'the finding with nothing visible is not asked for pictures');
  assert.deepEqual(db.openQuestion('A').body.choices[0].images.map(s => s.label), ['Before', 'After']);
});

test('a drawn After is no rendering of the fix: it is sent back', async () => {
  const { heard, go } = setup(done(seenOne(pair('before.png', 'after.svg'))));
  await go();
  assert.equal(heard.length, 2);
  assert.match(heard[1], /never a drawing/);
});

test('an open pick question asked before the pairs goes back to its agent once and is asked again with them', async () => {
  const { db, go, heard } = setup(done(seenOne(pair()), codeOne));
  // The question as the engine asked it before: one picture on the visible finding, held by the waiting audit step.
  const old = pickQuestion([seenOne({ image: 'a'.repeat(64) }), codeOne]);
  const round = ask(db, 'A', old);
  db.setStep('A#1', 'audit/make', 'waiting', { picks: { round, out: { status: 'done', skill: 'skills/audit@pinned', parts: [{ part: 'all', ran: 'ran' }], result: 'found' } }, until: { kind: 'question', ticket: 'A', round } });
  db.moveRun('A#1', ['running'], 'waiting', { keepStage: true });
  assert.equal(reaskForPairs(db), 1);
  assert.equal(db.openQuestion('A'), null, 'the old question is closed');
  assert.equal(reaskForPairs(db), 0, 'the sweep runs once');
  db.moveRun('A#1', ['waiting'], 'running', { keepStage: true });
  assert.equal((await go()).state, 'waiting');
  assert.equal(heard.length, 1);
  assert.match(heard[0], /The footer overlaps the text/);
  assert.match(heard[0], /"label":"Before"/);
  const q = db.openQuestion('A');
  assert.ok(q.round > round, 'a new question is asked');
  assert.deepEqual(q.body.choices[0].images.map(s => s.label), ['Before', 'After']);
});

test('the re-asked agent that gives nothing back still has its findings asked', async () => {
  const { db, go } = setup(done());
  const round = ask(db, 'A', pickQuestion([seenOne({ image: 'a'.repeat(64) })]));
  db.setStep('A#1', 'audit/make', 'waiting', { picks: { round, out: { status: 'done', skill: 'skills/audit@pinned', parts: [{ part: 'all', ran: 'ran' }], result: 'found' } }, until: { kind: 'question', ticket: 'A', round } });
  db.moveRun('A#1', ['running'], 'waiting', { keepStage: true });
  reaskForPairs(db);
  db.moveRun('A#1', ['waiting'], 'running', { keepStage: true });
  assert.equal((await go()).state, 'waiting');
  assert.equal(db.openQuestion('A').body.picks[0].key, 'footer-gap');
});

test('an open pick with nothing visible is left as it was', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'A', source: 's', title: 'Audit', labels: ['role:audit-pick'], job: 'audit', intent: 'open' });
  db.startRun({ id: 'A#1', ticket: 'A', job: 'audit' });
  const round = ask(db, 'A', pickQuestion([codeOne]));
  db.setStep('A#1', 'audit/make', 'waiting', { picks: { round, out: {} }, until: { kind: 'question', ticket: 'A', round } });
  assert.equal(reaskForPairs(db), 0);
  assert.equal(db.openQuestion('A').round, round);
});
