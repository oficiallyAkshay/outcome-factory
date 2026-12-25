// A build whose release note keeps two sentences after its send-backs never stops the run: the engine opens the pull request with
// the note's first sentence that passes the plain-writing rules. Before, the pull request step broke 4 times on the same note,
// with no cause found, and filed an engine fix that the ticket waited on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { executeRun, bundleOf } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { mendNote } from '../scripts/plain-note.mjs';
import { noteOf, noteGap, kindFault } from '../scripts/pr-kind.mjs';

const base = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'push', kind: 'code', run: 'github.push' }, { id: 'pr', kind: 'code', run: 'github.pr.open' }] };
const checked = { id: 'build', steps: base.steps.map(x => (x.id === 'pr' ? { ...x, with: { checkSteps: true } } : x)) };
const NOTE = 'Search the loads list by city name. The list shows each match at once.';
const feature = { status: 'done', result: 'Built.', prKind: 'feature', title: 'Search the loads list', note: NOTE, picture: '.github/notes/search.svg', steps: [{ target: '.oc-card', text: 'See each match on the card.' }] };

function board(answer = () => feature, build = base) {
  const db = open(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'of-mend-'));
  db.upsertTicket({ id: 'ABC-1', source: 'local', title: 'Search loads', body: 'Let a user search the loads list.', job: 'build', intent: 'open', repo: 'app' });
  const run = 'ABC-1#1';
  assert.ok(db.startRun({ id: run, ticket: 'ABC-1', job: 'build', runbook: bundleOf({ build }, 'build') }));
  const given = [], opened = [];
  const hub = { changed: async () => true, changedFiles: async () => ['src/search.mjs'], push: async () => 'pushed', openPr: async pr => { opened.push(pr); return 'https://github.com/o/r/pull/7'; } };
  const adapters = { tracker: local({ db }), githubFor: () => hub, agent: { run: async ({ instructions }) => { given.push(instructions); return answer(given.length); }, dir: async () => dir } };
  const engine = { runbooks: { build }, rules: {}, adapters, code: builtins(adapters).code };
  return { db, run, given, opened, go: () => executeRun(db, run, engine) };
}
const again = (db, run) => assert.ok(db.moveRun(run, ['waiting'], 'running', { claimUntil: db.now() + 60_000 }));

test('a note of two sentences after both send-backs opens the pull request with its first sentence, with no fault and no question', async () => {
  const { db, run, given, opened, go } = board();
  let res = await go();
  for (let i = 0; res.state === 'waiting' && i < 5; i++) { again(db, run); res = await go(); }
  assert.equal(res.state, 'done', JSON.stringify(res));
  assert.equal(given.length, 3, 'the build was sent back twice with the gate\'s words');
  assert.match(given[1].join('\n'), /Rule 1, one sentence: the note has 2 sentences/);
  assert.equal(opened.length, 1);
  assert.equal(noteOf(opened[0].body).note, 'Search the loads list by city name.');
  assert.equal(noteGap(opened[0].body), null, 'the gate check passes the body');
  assert.equal(db.openQuestion('ABC-1'), null, 'no question to the owner');
  assert.deepEqual(db.keyed(`unknown:${run}:`), [], 'no break with no cause, so no engine fix');
});

test('a build that fixes its note on a send-back keeps its own note', async () => {
  const { db, run, opened, go } = board(n => (n === 1 ? feature : { ...feature, note: 'Search the loads list by city name and see each match.' }));
  let res = await go();
  for (let i = 0; res.state === 'waiting' && i < 5; i++) { again(db, run); res = await go(); }
  assert.equal(res.state, 'done');
  assert.equal(noteOf(opened[0].body).note, 'Search the loads list by city name and see each match.');
});

// A fix round whose result named no kind opened pull request 667 with no "Kind:" line, and the gate's kind check failed it.
test('a build that names no kind opens its pull request as a fix, so the kind check passes', async () => {
  const { db, run, opened, go } = board(() => ({ status: 'done', result: 'Fixed the failing log.' }));
  const res = await go();
  assert.equal(res.state, 'done', JSON.stringify(res));
  assert.match(opened[0].body, /\nKind: fix$/);
  assert.equal(kindFault(opened[0].body), null, 'the gate check passes the body');
  assert.equal(db.openQuestion('ABC-1'), null, 'no question to the owner');
});

test('a note is mended only to a sentence that passes every rule alone', () => {
  assert.equal(mendNote(NOTE, []), 'Search the loads list by city name.');
  assert.equal(mendNote('Improves things. Search the loads list by city name.', []), 'Search the loads list by city name.', 'a vague first sentence is skipped');
  assert.equal(mendNote('Search the loads list by city name.', []), null, 'one sentence needs no mend');
  assert.equal(mendNote('Things are made better. Improves things.', []), null, 'no sentence passes: no mend');
});

// Replay of the run that broke 4 times: a title of 7 words and one sentence of 28 words, kept after both send-backs.
test('a title of 7 words and a sentence of 28 words are cut after the send-backs, with no fault and no question', async () => {
  const long = { ...feature, title: 'Search the loads list by city name', note: 'Search the loads list by city name, and see each matching load at once, with its pickup date, its price, its weight and driver, in one clear table.' };
  const { db, run, given, opened, go } = board(() => long);
  let res = await go();
  for (let i = 0; res.state === 'waiting' && i < 5; i++) { again(db, run); res = await go(); }
  assert.equal(res.state, 'done', JSON.stringify(res));
  assert.match(given[1].join('\n'), /Rule 8, a title: the title has 7 words; it needs 2 to 6/);
  assert.match(given[1].join('\n'), /Rule 2, short sentences: the note has 28 words; the most is 25/);
  assert.equal(opened.length, 1);
  assert.equal(noteGap(opened[0].body), null, 'the gate check passes the body');
  assert.equal(noteOf(opened[0].body).title, 'Search the loads list by city');
  assert.equal(db.openQuestion('ABC-1'), null);
  assert.deepEqual(db.keyed(`unknown:${run}:`), []);
});

// A control outside the app window has no step to mark: the result says "none, <place>" and the engine writes it as the line.
test('a build whose steps say "none, in the menu bar" opens its pull request with that Steps line and the gate passes it', async () => {
  const note = 'Try again from the menu bar when a run stops.';
  const { db, run, opened, go } = board(() => ({ ...feature, note, steps: 'none, in the menu bar' }));
  const res = await go();
  assert.equal(res.state, 'done', JSON.stringify(res));
  assert.equal(noteOf(opened[0].body).steps, 'none, in the menu bar');
  assert.equal(noteGap(opened[0].body), null);
});

// OSS-5588: a walkthrough with a step on no control and a step that asks with no until failed the gate after two fix rounds.
const proof = { ...feature, title: 'See a proof\'s next check', note: 'A proof card now shows how often the proof runs.', steps: [
  { target: '.oc-card', text: 'Open a proof card from the board.' },
  { target: '.lc-pf', text: 'Read how often the proof is checked.' }] };

test('a walkthrough on no control, after both send-backs, opens the pull request with the steps that pass, and no fault or question', async () => {
  const { db, run, given, opened, go } = board(() => proof, checked);
  let res = await go();
  for (let i = 0; res.state === 'waiting' && i < 5; i++) { again(db, run); res = await go(); }
  assert.equal(res.state, 'done', JSON.stringify(res));
  assert.equal(given.length, 3);
  assert.match(given[1].join('\n'), /asks the user to do something but has no until/);
  assert.equal(opened.length, 1);
  const body = opened[0].body, steps = JSON.parse(noteOf(body).steps);
  assert.deepEqual(steps, [{ target: '.oc-card', text: 'Open a proof card from the board.', until: 'click' }]);
  assert.equal(noteGap(body), null);
  assert.equal(db.openQuestion('ABC-1'), null);
});

test('a walkthrough with no step left becomes a pull request with no note', async () => {
  const { db, run, opened, go } = board(() => ({ ...proof, steps: [{ target: '.lc-pf', text: 'Read the card.' }] }), checked);
  let res = await go();
  for (let i = 0; res.state === 'waiting' && i < 5; i++) { again(db, run); res = await go(); }
  assert.equal(res.state, 'done', JSON.stringify(res));
  assert.equal(noteOf(opened[0].body).none?.startsWith('its walkthrough'), true);
  assert.equal(noteGap(opened[0].body), null);
});

// A board whose runbook copy has no checkSteps line opened a pull request whose walkthrough the gate refused, twice, and filed an
// engine fix. The check now runs unless the runbook turns it off.
test('a walkthrough with no until and a control the app lacks is mended on a runbook with no checkSteps line, with no question', async () => {
  const note = { ...feature, note: 'A proof card shows when its next check runs.', title: 'See a proof\'s next check',
    steps: [{ target: '.oc-card', text: 'Open a proof card from the board.' }, { target: '.lc-pf', text: 'Read when the next check happens.' }] };
  const { db, run, opened, go } = board(() => note);
  let res = await go();
  for (let i = 0; res.state === 'waiting' && i < 5; i++) { again(db, run); res = await go(); }
  assert.equal(res.state, 'done', JSON.stringify(res));
  assert.equal(opened.length, 1);
  assert.equal(noteGap(opened[0].body, { checkSteps: true }), null, 'the gate passes the body');
  assert.equal(db.openQuestion('ABC-1'), null);
});

// OSS-5953 stopped on one sentence in the passive voice that no cut can mend.
test('a one-sentence passive note after both send-backs opens the pull request with no note, with no fault and no question', async () => {
  const { db, run, opened, go } = board(() => ({ ...feature, note: 'The old list can be cleared from its menu.' }));
  let res = await go();
  for (let i = 0; res.state === 'waiting' && i < 5; i++) { again(db, run); res = await go(); }
  assert.equal(res.state, 'done', JSON.stringify(res));
  assert.equal(opened.length, 1);
  assert.equal(noteGap(opened[0].body), null, 'the gate check passes the body');
  assert.equal(noteOf(opened[0].body).note, null);
  assert.equal(db.openQuestion('ABC-1'), null, 'no question to the owner');
  assert.deepEqual(db.keyed(`unknown:${run}:`), []);
});

// The run record of OSS-5588 (pull request 14), its note word for word: the gate refused the walkthrough after two fix rounds.
test('the recorded note of OSS-5588 opens its pull request with the one step that passes, with no fault and no question', async () => {
  const recorded = { ...feature, title: 'See a proof\'s next check',
    note: 'A proof card now shows how often the proof runs, when it runs next, how much is left and which tickets it waits for.',
    steps: [{ target: '.oc-card', text: 'Open a proof card from the board.' },
      { target: '.lc-pf', text: 'Read how often the proof is checked, when the next check happens, how much is left and which tickets it waits for.' }] };
  const { db, run, opened, go } = board(() => recorded, checked);
  let res = await go();
  for (let i = 0; res.state === 'waiting' && i < 5; i++) { again(db, run); res = await go(); }
  assert.equal(res.state, 'done', JSON.stringify(res));
  assert.equal(opened.length, 1);
  assert.deepEqual(JSON.parse(noteOf(opened[0].body).steps), [{ target: '.oc-card', text: 'Open a proof card from the board.', until: 'click' }]);
  assert.equal(noteGap(opened[0].body), null);
  assert.equal(db.openQuestion('ABC-1'), null);
});
