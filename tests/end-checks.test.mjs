// The checks at the end of a build step are one ordered list (src/end-checks.mjs). Each entry gets the same input and gives one of
// three answers: go on, send back with these words, or fail with this reason. One test for each entry, and one for the walk.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { END_CHECKS, GO, walkChecks, mergeTargets } from '../src/end-checks.mjs';

const AGENT = { id: 'make', kind: 'agent', index: 'i.md' };
const PUSH = { id: 'push', kind: 'code', run: 'github.push' };

function input(out, { steps = [AGENT], ticket = {}, adapters = {}, runbook = {}, ...more } = {}) {
  const db = open(':memory:');
  const t = { id: 'ABC-1', source: 'test', title: 'Show the count', body: 'Make the page show the count.', job: 'build', intent: 'open', repo: 'app', ...ticket };
  db.upsertTicket(t);
  db.startRun({ id: 'ABC-1#1', ticket: 'ABC-1', job: 'build' });
  const c = { db, run: 'ABC-1#1', sid: 'build/make', at: 'ABC-1#1:build/make', step: AGENT, runbook: { id: 'build', steps, ...runbook }, ticket: t, live: t, since: db.entrySeq(),
    adapters, rules: {}, cap: 65536, out, dirOf: async () => null, held: () => null, askPicks: async () => ({ state: 'waiting', asked: 1 }), capOutput: o => o, heldKey: 'pick-pictures:x', hold: async () => null, found: [], cut: [], withdrawn: new Set(), shots: [], ...more };
  return c;
}
const entry = id => END_CHECKS.find(e => e.id === id).run;
const DONE = { status: 'done', result: 'Built it.' };
const ONE = [{ key: 'a', title: 'A fault', problem: 'It breaks.', detail: 'Seen twice.' }];

test('the list holds every end check once, each with a function', () => {
  const ids = END_CHECKS.map(e => e.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(ids, ['news', 'proof', 'not-merged', 'seen-build', 'read-findings', 'cut-findings', 'no-change', 'held-list', 'gate-fail-back', 'required', 'gate-fail-findings', 'no-findings-note', 'undone', 'file-undone']);
  for (const e of END_CHECKS) assert.equal(typeof e.run, 'function');
});

test('news: an edit of the ticket while the step ran sends it back; no edit goes on', async () => {
  const c = input(DONE);
  assert.equal(await entry('news')(c), GO);
  c.db.upsertTicket({ id: 'ABC-1', source: 'test', body: 'Make the page show the count and the date.' });
  const a = await entry('news')(c);
  assert.match(a.back.key, /^news:/);
  assert.match(a.back.text, /changed while you worked/);
});

test('proof: the proof the step gave is recorded, and the answer is go on', async () => {
  const c = input({ ...DONE, proof: { sessionId: 's1' } });
  assert.equal(await entry('proof')(c), GO);
  assert.equal(c.db.entries('ABC-1', 'proof').length, 1);
});

test('not-merged: a ticket that must reach a merge goes back while its pull request is open, and fails after', async () => {
  const hub = merged => ({ merged: async () => merged });
  const t = { title: 'Take it to merge', body: 'See o/r#5' };
  const open = input(DONE, { ticket: t, adapters: { github: hub(false) } });
  const a = await entry('not-merged')(open);
  assert.equal(a.back.key, 'not-merged:ABC-1#1:build/make');
  assert.equal(a.back.otherwise.kind, 'fatal');
  assert.equal(await entry('not-merged')(input(DONE, { ticket: t, adapters: { github: hub(true) } })), GO);
  assert.equal(await entry('not-merged')(input(DONE, { adapters: { github: hub(false) } })), GO, 'a ticket with no merge to take is not held');
  assert.deepEqual(mergeTargets({ title: 'Take it to merge', body: 'o/r#5' }), ['o/r#5']);
});

test('seen-build: a build of something seen with no screenshots goes back; one with nothing seen goes on', async () => {
  const seen = input({ ...DONE, seen: true }, { steps: [AGENT, PUSH] });
  const a = await entry('seen-build')(seen);
  assert.equal(a.back.key, 'seen-build:ABC-1#1:build/make');
  assert.equal(a.back.otherwise.shape, true);
  assert.equal(await entry('seen-build')(input(DONE, { steps: [AGENT, PUSH], adapters: { github: { changedFiles: async () => ['src/a.mjs'] } } })), GO);
  assert.equal(await entry('seen-build')(input({ ...DONE, seen: true })), GO, 'no push step follows');
});

test('read-findings: the findings of the answer are read into the input', async () => {
  const c = input({ ...DONE, findings: ONE });
  assert.equal(await entry('read-findings')(c), GO);
  assert.equal(c.found.length, 1);
  assert.equal(c.found[0].key, 'a');
  assert.equal(c.cut.length, 0);
  assert.equal(typeof c.hold, 'function');
});

test('cut-findings: a finding cut mid sentence goes back; none cut goes on', async () => {
  const cut = input(DONE, { cut: [{ key: 'a', title: 'A fault' }], found: [{ key: 'a', title: 'A fault' }] });
  assert.match((await entry('cut-findings')(cut)).back.key, /^cut-findings:/);
  assert.equal(await entry('cut-findings')(input(DONE)), GO);
});

test('no-change: a "noChange" answer whose branch holds commits goes back, then fails; an untouched branch goes on', async () => {
  const claim = { ...DONE, noChange: true };
  const hub = changed => ({ adapters: { github: { changed: async () => changed } }, steps: [AGENT, PUSH] });
  const moved = await entry('no-change')(input(claim, hub(true)));
  assert.match(moved.back.key, /^no-change:/);
  assert.equal(moved.back.otherwise.shape, true);
  const c = input(claim, hub(false));
  assert.equal(await entry('no-change')(c), GO);
  assert.equal(c.untouched, true);
  assert.equal('noChange' in c.out, false);
  assert.equal(await entry('no-change')(input(DONE, hub(true))), GO);
});

test('held-list: a list held through a send-back that the result leaves out is asked; else the walk goes on', async () => {
  const before = { found: [{ key: 'x', title: 'X' }], out: DONE, shots: [] };
  const a = await entry('held-list')(input(DONE, { before, found: [] }));
  assert.deepEqual((await a.stop), { state: 'waiting', asked: 1 });
  const c = input(DONE, { before: { ...before, goesOn: true }, found: [] });
  assert.equal(await entry('held-list')(c), GO);
  assert.equal(c.carry, true);
});

test('gate-fail-back: a report whose gate failed and gives no findings list goes back once', async () => {
  const failed = { status: 'done', result: 'Gate: fail. The suite is red.' };
  assert.match((await entry('gate-fail-back')(input(failed, { found: [] }))).back.key, /^gate-fail:/);
  assert.equal(await entry('gate-fail-back')(input(failed, { found: ONE })), GO);
  assert.equal(await entry('gate-fail-back')(input(DONE, { found: [] })), GO);
});

test('required: an audit that ends with no readable findings and no "no findings" fails; one that says so goes on', async () => {
  const audit = { runbook: { id: 'audit', steps: [AGENT] } };
  const bad = await entry('required')(input({ status: 'done', result: 'I looked at it.' }, audit));
  assert.match(bad.fail.message, /no question for the owner/);
  const ok = input({ status: 'done', result: 'No findings.' }, audit);
  assert.equal(await entry('required')(ok), GO);
  assert.equal(ok.required, 'must');
  assert.equal(await entry('required')(input(DONE)), GO);
});

test('gate-fail-findings: a failed gate with no finding named fails the step', async () => {
  const failed = { status: 'done', result: 'Gate: fail. The suite is red.' };
  assert.match((await entry('gate-fail-findings')(input(failed, { found: [] }))).fail.message, /gate failed/);
  assert.equal(await entry('gate-fail-findings')(input(failed, { found: ONE })), GO);
});

test('no-findings-note: a plain "no findings" of a required audit is recorded as a note', async () => {
  const c = input({ status: 'done', result: 'No findings at all.' }, { required: 'must' });
  assert.equal(await entry('no-findings-note')(c), GO);
  assert.equal(c.db.entries('ABC-1', 'note').length, 1);
  const none = input(DONE);
  await entry('no-findings-note')(none);
  assert.equal(none.db.entries('ABC-1', 'note').length, 0);
});

test('undone: a build that names a part of its Done when as not done goes back; one with none goes on', async () => {
  const c = input({ status: 'done', result: 'Not done: the page shows no date.' }, { required: false });
  assert.match((await entry('undone')(c)).back.key, /^undone:/);
  assert.equal(c.undone.length, 1);
  const clean = input(DONE, { required: false });
  assert.equal(await entry('undone')(clean), GO);
  assert.deepEqual(clean.undone, []);
});

test('file-undone: with no part left undone, nothing is filed and the answer is go on', async () => {
  const c = input(DONE, { undone: [] });
  assert.equal(await entry('file-undone')(c), GO);
  assert.equal(c.out, DONE);
});

test('the walk: a send-back is sent once and ends the walk; a send-back already made, or the fail, goes by its own rule', async () => {
  const c = {};
  const sent = [];
  const list = [{ id: 'a', run: async () => GO }, { id: 'b', run: async () => ({ back: { key: 'k', text: 't', sent: () => sent.push('sent') } }) }, { id: 'c', run: async () => { sent.push('c ran'); return GO; } }];
  assert.deepEqual(await walkChecks(c, () => true, list), { again: true });
  assert.deepEqual(sent, ['sent']);
  sent.length = 0;
  assert.equal(await walkChecks(c, () => false, list), null, 'already sent: the walk goes on to the end');
  assert.deepEqual(sent, ['c ran']);
  const boom = new Error('x');
  assert.deepEqual(await walkChecks(c, () => false, [{ id: 'b', run: async () => ({ back: { key: 'k', text: 't', otherwise: boom } }) }]), { fail: boom });
  assert.deepEqual(await walkChecks(c, () => true, [{ id: 'f', run: async () => ({ fail: boom }) }]), { fail: boom });
});
