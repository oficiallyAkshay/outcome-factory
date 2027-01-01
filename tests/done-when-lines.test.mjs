// An outcome's Done-when lines are kernel records: the tracker owns their text, the review owns their results.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { v030 } from './fixtures/v030-db.mjs';
import { builtins } from '../src/steps.mjs';
import { createApi } from '../src/api.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { linear } from '../adapters/tracker/linear.mjs';

const BODY = 'Ship the thing.\n\n## Done when\n- [ ] The page loads\n- [x] Ten people sign up (now 3)\n* The log is clean\n\n## Notes\n- not a line';

test('done-when lines are read from the ticket text as open records', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', body: BODY });
  assert.deepEqual(db.lines('G').map(l => [l.line, l.text, l.state]),
    [[1, 'The page loads', 'open'], [2, 'Ten people sign up (now 3)', 'open'], [3, 'The log is clean', 'open']]);
  // A tick on the tracker is not a result: the line stays open.
  assert.equal(db.lines('G')[1].state, 'open');
});

test('a changed line text reopens only that line, and a dropped line is gone', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', body: BODY });
  db.judgeLines('G', 'r1', [{ line: 1, state: 'met', value: 'loads', evidence: 'opened it' }, { line: 3, state: 'met' }]);
  db.upsertTicket({ id: 'G', source: 's', body: '## Done when\n- [x] The page loads\n- [ ] Twenty people sign up' });
  assert.deepEqual(db.lines('G').map(l => [l.line, l.text, l.state]), [[1, 'The page loads', 'met'], [2, 'Twenty people sign up', 'open']]);
});

// An outcome with three lines, two judged, and a ticket on each line (the third serves two).
function served(db = open(':memory:')) {
  db.upsertTicket({ id: 'G', source: 's', job: 'review', body: '## Done when\n- [ ] Alpha\n- [ ] Beta\n- [ ] Gamma' });
  db.upsertTicket({ id: 'A', source: 's', parent: 'G', line: 1 });
  db.upsertTicket({ id: 'B', source: 's', parent: 'G', line: 2 });
  db.upsertTicket({ id: 'C', source: 's', parent: 'G' });
  db.setLine('C', [1, 3]);
  // Judged after its tickets joined: a ticket that joins a met line opens it again.
  db.judgeLines('G', 'r1', [{ line: 1, state: 'met', value: 'a', evidence: 'ea' }, { line: 3, state: 'not met', value: 'c' }]);
  return db;
}
const byText = db => Object.fromEntries(db.lines('G').map(l => [l.text, [l.line, l.state, l.value, l.evidence]]));
const served_ = db => Object.fromEntries(['A', 'B', 'C'].map(id => [id, db.ticket(id).line]));

test('reordering lines keeps every state and every ticket on its line', () => {
  const db = served();
  db.upsertTicket({ id: 'G', source: 's', body: '## Done when\n- [ ] Gamma\n- [ ] Alpha\n- [ ] Beta' });
  assert.deepEqual(byText(db), { Gamma: [1, 'not met', 'c', null], Alpha: [2, 'met', 'a', 'ea'], Beta: [3, 'open', null, null] });
  assert.deepEqual(served_(db), { A: 2, B: 3, C: [1, 2] });
});

test('inserting a line above others moves nothing onto the wrong line', () => {
  const db = served();
  db.upsertTicket({ id: 'G', source: 's', body: '## Done when\n- [ ] New first\n- [ ] Alpha\n- [ ] Beta\n- [ ] Gamma' });
  assert.deepEqual(byText(db), { 'New first': [1, 'open', null, null], Alpha: [2, 'met', 'a', 'ea'], Beta: [3, 'open', null, null], Gamma: [4, 'not met', 'c', null] });
  assert.deepEqual(served_(db), { A: 2, B: 3, C: [2, 4] });
});

test('a removed line drops its references and a reworded line is a new open line; the rest follow their text', () => {
  const db = served();
  db.upsertTicket({ id: 'G', source: 's', body: '## Done when\n- [ ] Gamma\n- [ ] Alpha reworded' });
  assert.deepEqual(byText(db), { Gamma: [1, 'not met', 'c', null], 'Alpha reworded': [2, 'open', null, null] });
  assert.deepEqual(served_(db), { A: null, B: null, C: 1 });
  // Two lines that read alike each keep their own state, paired in order.
  db.upsertTicket({ id: 'G', source: 's', body: '## Done when\n- [ ] Same\n- [ ] Same' });
  db.judgeLines('G', 'r2', [{ line: 2, state: 'met' }]);
  db.upsertTicket({ id: 'G', source: 's', body: '## Done when\n- [ ] Top\n- [ ] Same\n- [ ] Same' });
  assert.deepEqual(db.lines('G').map(l => l.state), ['open', 'open', 'met']);
});

test('a read that changes nothing writes nothing', () => {
  const db = served();
  const before = db.topChange('lines');
  db.readLines('G', ['Alpha', 'Beta', 'Gamma']);
  assert.equal(db.topChange('lines'), before);
});

test('a line set before its outcome has lines stays while the outcome has that many', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'K', source: 's', parent: 'H', line: 2 });
  db.upsertTicket({ id: 'L', source: 's', parent: 'H', line: 5 });
  db.upsertTicket({ id: 'H', source: 's', job: 'review', body: '## Done when\n- [ ] One\n- [ ] Two' });
  assert.deepEqual([db.ticket('K').line, db.ticket('L').line], [2, null]);
});

test('an existing database keeps its line state and moves it on the next read', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'of-lines-')), 'work.db');
  served(open(path)).close();
  const db = open(path);
  db.upsertTicket({ id: 'G', source: 's', body: '## Done when\n- [ ] Beta\n- [ ] Gamma\n- [ ] Alpha' });
  assert.deepEqual(byText(db), { Beta: [1, 'open', null, null], Gamma: [2, 'not met', 'c', null], Alpha: [3, 'met', 'a', 'ea'] });
  assert.deepEqual(served_(db), { A: 3, B: 1, C: [2, 3] });
  db.close();
});

const apply = (adapters = {}) => builtins(adapters).code['outcome.apply'];

test('the review records a verdict for each line with its value, evidence and run', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', created: 0 /* old data: lines with no proof (src/line-proof.mjs) */, body: BODY });
  const review = { verdict: 'more', tickets: [{ title: 'Find more people', line: 2 }],
    lines: [{ line: 1, result: 'met', value: 'loads in 1s', evidence: 'opened the page' }, { line: 2, result: 'not met', value: '3' }, { line: 3, result: 'met' }] };
  await apply({ tracker: local({ db }) })({ db, run: 'r1', ticket: db.ticket('G'), outputs: { review }, step: {} });
  assert.deepEqual(db.lines('G').map(l => [l.state, l.value, l.evidence, l.run]),
    [['met', 'loads in 1s', 'opened the page', 'r1'], ['not met', '3', null, 'r1'], ['met', null, null, 'r1']]);
});

test('an outcome is met only when every line is met', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', created: 0 /* old data: lines with no proof (src/line-proof.mjs) */, body: BODY });
  const half = { verdict: 'met', lines: [{ line: 1, result: 'met' }, { line: 2, result: 'not met' }] };
  await assert.rejects(apply()({ db, run: 'r1', ticket: db.ticket('G'), outputs: { review: half }, step: {} }), /lines 2, 3 are not met/);
  assert.equal(db.lines('G')[0].state, 'open'); // a refused review writes no line
  const all = { verdict: 'met', lines: [1, 2, 3].map(line => ({ line, result: 'met' })) };
  assert.equal((await apply()({ db, run: 'r2', ticket: db.ticket('G'), outputs: { review: all }, step: {} })).verdict, 'met');
  assert.ok(db.lines('G').every(l => l.state === 'met' && l.run === 'r2'));
});

test('a met line is ticked on the tracker once, and no other text changes', async () => {
  const db = open(':memory:');
  const tracker = local({ db });
  const ticks = [];
  const tick = tracker.tick;
  tracker.tick = async (...a) => { ticks.push(a); return tick(...a); };
  db.upsertTicket({ id: 'G', source: 'local', job: 'review', created: 0 /* old data: lines with no proof (src/line-proof.mjs) */, body: BODY });
  const review = { verdict: 'more', tickets: [{ title: 'More', line: 2 }], lines: [{ line: 1, result: 'met' }, { line: 2, result: 'not met' }, { line: 3, result: 'met' }] };
  const ctx = { db, run: 'r1', ticket: db.ticket('G'), outputs: { review }, step: {} };
  await apply({ tracker })(ctx);
  await apply({ tracker })(ctx); // a retry of the same run ticks nothing twice
  assert.equal(db.ticket('G').body, BODY.replace('- [ ] The page loads', '- [x] The page loads').replace('* The log is clean', '* [x] The log is clean'));
  assert.deepEqual(ticks, [['G', 1, 'The page loads'], ['G', 3, 'The log is clean']]);
  assert.equal(db.lines('G')[0].state, 'met');
});

test('the Linear tracker ticks a met line in the issue description', async () => {
  const sent = [];
  const fetchImpl = async (url, init) => {
    const { query, variables } = JSON.parse(init.body);
    sent.push({ query, variables });
    const data = /issueUpdate/.test(query) ? { issueUpdate: { success: true } } : { issue: { description: '## Done when\n- [ ] One\n- [ ] Two' } };
    return { ok: true, status: 200, headers: new Map(), json: async () => ({ data }) };
  };
  await linear({ apiKey: 'k', team: 'T', fetchImpl }).tick('T-1', 2, 'Two');
  assert.equal(sent.at(-1).variables.d, '## Done when\n- [ ] One\n- [x] Two');
  await linear({ apiKey: 'k', team: 'T', fetchImpl }).tick('T-1', 2, 'Changed since');
  assert.equal(sent.filter(s => /issueUpdate/.test(s.query)).length, 1); // a line whose text changed is not ticked
});

test('the ticket routes return the line records', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', created: 0 /* old data: lines with no proof (src/line-proof.mjs) */, body: BODY });
  db.judgeLines('G', 'r1', [{ line: 2, state: 'met', value: '12', evidence: 'the sign-up count' }]);
  const srv = createApi(db).listen(0);
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const one = await (await fetch(`${base}/api/tickets/G`)).json();
    assert.deepEqual(one.lines.map(l => [l.line, l.state, l.value, l.evidence, l.run]),
      [[1, 'open', null, null, null], [2, 'met', '12', 'the sign-up count', 'r1'], [3, 'open', null, null, null]]);
    // An outcome with no session ticket: each line carries why nothing of it runs.
    assert.deepEqual(one.lines.map(l => l.reason?.code), ['not-filed', 'not-filed', 'not-filed']);
    // An open line with no proof is held until it gets one (src/legacy-hold.mjs); the met line is not.
    assert.deepEqual(one.lines.map(l => l.held ?? null), ['needs refiling: line 1 has no proof', null, 'needs refiling: line 3 has no proof']);
    const all = await (await fetch(`${base}/api/tickets`)).json();
    // A line with no proof: the list gives the plain line record; only the one-ticket route adds the proof fields, reason and hold.
    const plain = one.lines.map(({ samples, proofState, nextCheck, parents, locked, waitsFor, reason, typedProof, pick, held, ...l }) => l);
    assert.deepEqual(one.lines.map(l => l.pick), [null, null, null], 'no line here was settled by a pick');
    assert.deepEqual(all.find(t => t.id === 'G').lines, plain);
  } finally { srv.close(); }
});

test('a database from before the line records reads the lines of the tickets it holds, once, at the climb', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'of-lines-')), 'work.db');
  v030(path, `INSERT INTO tickets (id, source, job, updated, body) VALUES ('G', 's', 'review', 1, '${BODY.replaceAll("'", "''")}');`);
  const db = open(path);
  assert.deepEqual(db.lines('G').map(l => l.text), ['The page loads', 'Ten people sign up (now 3)', 'The log is clean']);
  db.close();
});

const DESCRIBED = 'Goal.\n\n## Done when\n\n* Plan folders are on main.\n  The plan folders are on the default branch\n  under `docs/`.\n* [ ] Next title\n1. numbered\n  2. indented numbered\n\n## Notes\n  not a description';

test('an indented row under an item is its description, and never an item', async () => {
  const { doneWhenDetail, tickLine } = await import('../src/stage.mjs');
  assert.deepEqual(doneWhenDetail(DESCRIBED).map(l => l.text), ['Plan folders are on main.', 'Next title']);
  assert.deepEqual(doneWhenDetail(DESCRIBED), [
    { text: 'Plan folders are on main.', detail: 'The plan folders are on the default branch under `docs/`.', key: null },
    { text: 'Next title', detail: null, key: null }]);
  assert.deepEqual(doneWhenDetail(BODY).map(l => l.detail), [null, null, null]);
  const ticked = tickLine(DESCRIBED, 2, 'Next title');
  assert.match(ticked, /\* \[x\] Next title/);
  // A line typed with no checkbox (a goal typed in the app, an issue written by hand) gets one when it is met: before, it never showed met
  // on the tracker (live 2026-12-22, a GitHub issue). Unticking a line with no checkbox changes nothing.
  assert.match(tickLine(DESCRIBED, 1, 'Plan folders are on main.'), /\* \[x\] Plan folders are on main\.\n  The plan folders/);
  assert.equal(tickLine(DESCRIBED, 1, 'Plan folders are on main.', false), null);
  const box = '## Done when\n- [ ] Title\n  Long words\n';
  assert.match(tickLine(box, 1, 'Title'), /- \[x\] Title\n  Long words/);
});

test('a changed description keeps the line state; a changed title reopens it', () => {
  const db = open(':memory:');
  const text = d => `## Done when\n* Title one\n  ${d}\n* Title two`;
  db.upsertTicket({ id: 'G', source: 's', job: 'review', body: text('first wording') });
  assert.deepEqual(db.lines('G').map(l => l.detail), ['first wording', null]);
  db.judgeLines('G', 'r1', [{ line: 1, state: 'met', value: 'v', evidence: 'e' }]);
  db.upsertTicket({ id: 'G', source: 's', body: text('second wording') });
  let l = db.lines('G')[0];
  assert.deepEqual([l.detail, l.state, l.value, l.run], ['second wording', 'met', 'v', 'r1']);
  db.upsertTicket({ id: 'G', source: 's', body: '## Done when\n* Title one\n* Title two' });
  l = db.lines('G')[0];
  assert.deepEqual([l.detail, l.state], [null, 'met']);
  db.upsertTicket({ id: 'G', source: 's', body: '## Done when\n* Title uno\n  wording\n* Title two' });
  l = db.lines('G')[0];
  assert.deepEqual([l.text, l.detail, l.state, l.value], ['Title uno', 'wording', 'open', null]);
});

test('the API returns detail on every line, null when none', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', body: '## Done when\n* Title\n  Longer words\n* Plain' });
  const srv = createApi(db).listen(0);
  await new Promise(r => srv.once('listening', r));
  try {
    const base = `http://127.0.0.1:${srv.address().port}`;
    const want = [['Title', 'Longer words'], ['Plain', null]];
    const t = await (await fetch(`${base}/api/tickets/G`)).json();
    assert.deepEqual(t.lines.map(l => [l.text, l.detail]), want);
    const list = await (await fetch(`${base}/api/tickets`)).json();
    assert.deepEqual((list.tickets ?? list).find(x => x.id === 'G').lines.map(l => [l.text, l.detail]), want);
  } finally { srv.close(); }
});

test('a ticket added to a ticked line makes the line read open, and the tick comes off the outcome text', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', body: '## Done when\n- [x] Alpha\n- [x] Beta' });
  db.judgeLines('G', 'r1', [{ line: 1, state: 'met', value: 'a', evidence: 'ea' }, { line: 2, state: 'met' }]);
  db.upsertTicket({ id: 'OLD', source: 's', parent: 'G', line: 2, intent: 'closed' });
  assert.equal(db.lines('G')[1].state, 'met', 'a closed ticket read on a met line does not reopen it');
  db.upsertTicket({ id: 'A', source: 's', parent: 'G', job: 'build', intent: 'open', line: 1 });
  assert.deepEqual(db.lines('G').map(l => [l.line, l.state, l.evidence]), [[1, 'open', null], [2, 'met', null]]);
  assert.equal(db.ticket('G').body, '## Done when\n- [ ] Alpha\n- [x] Beta');
  assert.ok(db.kv('send:body:G'), 'the new text is owed to the tracker');
  db.upsertTicket({ id: 'B', source: 's', parent: 'G', job: 'build', intent: 'open' });
  db.setLine('B', 2);
  assert.equal(db.lines('G')[1].state, 'open', 'a ticket moved onto a met line reopens it too');
  assert.equal(db.ticket('G').body, '## Done when\n- [ ] Alpha\n- [ ] Beta');
});
