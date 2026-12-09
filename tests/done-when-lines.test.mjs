// An outcome's Done-when lines are kernel records: the tracker owns their text, the review owns their results.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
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
  db.judgeLines('G', 'r1', [{ line: 1, met: true, value: 'loads', evidence: 'opened it' }, { line: 3, met: true }]);
  db.upsertTicket({ id: 'G', source: 's', body: '## Done when\n- [x] The page loads\n- [ ] Twenty people sign up' });
  assert.deepEqual(db.lines('G').map(l => [l.line, l.text, l.state]), [[1, 'The page loads', 'met'], [2, 'Twenty people sign up', 'open']]);
});

const apply = (adapters = {}) => builtins(adapters).code['outcome.apply'];

test('the review records a verdict for each line with its value, evidence and run', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', body: BODY });
  const review = { verdict: 'more', tickets: [{ title: 'Find more people' }],
    lines: [{ line: 1, met: true, value: 'loads in 1s', evidence: 'opened the page' }, { line: 2, met: false, value: '3' }, { line: 3, met: true }] };
  await apply({ tracker: local({ db }) })({ db, run: 'r1', ticket: db.ticket('G'), outputs: { review }, step: {} });
  assert.deepEqual(db.lines('G').map(l => [l.state, l.value, l.evidence, l.run]),
    [['met', 'loads in 1s', 'opened the page', 'r1'], ['not met', '3', null, 'r1'], ['met', null, null, 'r1']]);
});

test('one review files at most startFails x reviewRounds tickets, and files none when it asks for more', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', body: BODY });
  const many = n => ({ verdict: 'more', tickets: Array.from({ length: n }, (_, i) => ({ title: `Piece ${i}` })), lines: [{ line: 1, met: false }] });
  const run = n => builtins({ tracker: local({ db }) }, { policy: { startFails: 2, reviewRounds: 2 } }).code['outcome.apply']({ db, run: 'r1', ticket: db.ticket('G'), outputs: { review: many(n) }, step: {} });
  await assert.rejects(run(5), /5 tickets; one review files at most 4/);
  assert.equal(db.children('G').length, 0);
  assert.equal((await run(4)).made.length, 4);
});

test('an outcome is met only when every line is met', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', body: BODY });
  const half = { verdict: 'met', lines: [{ line: 1, met: true }, { line: 2, met: false }] };
  await assert.rejects(apply()({ db, run: 'r1', ticket: db.ticket('G'), outputs: { review: half }, step: {} }), /lines 2, 3 are not met/);
  assert.equal(db.lines('G')[0].state, 'open'); // a refused review writes no line
  const all = { verdict: 'met', lines: [1, 2, 3].map(line => ({ line, met: true })) };
  assert.equal((await apply()({ db, run: 'r2', ticket: db.ticket('G'), outputs: { review: all }, step: {} })).verdict, 'met');
  assert.ok(db.lines('G').every(l => l.state === 'met' && l.run === 'r2'));
});

test('a met line is ticked on the tracker once, and no other text changes', async () => {
  const db = open(':memory:');
  const tracker = local({ db });
  const ticks = [];
  const tick = tracker.tick;
  tracker.tick = async (...a) => { ticks.push(a); return tick(...a); };
  db.upsertTicket({ id: 'G', source: 'local', job: 'review', body: BODY });
  const review = { verdict: 'more', tickets: [{ title: 'More' }], lines: [{ line: 1, met: true }, { line: 2, met: false }, { line: 3, met: true }] };
  const ctx = { db, run: 'r1', ticket: db.ticket('G'), outputs: { review }, step: {} };
  await apply({ tracker })(ctx);
  await apply({ tracker })(ctx); // a retry of the same run ticks nothing twice
  assert.equal(db.ticket('G').body, BODY.replace('- [ ] The page loads', '- [x] The page loads'));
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
  db.upsertTicket({ id: 'G', source: 's', job: 'review', body: BODY });
  db.judgeLines('G', 'r1', [{ line: 2, met: true, value: '12', evidence: 'the sign-up count' }]);
  const srv = createApi(db).listen(0);
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const one = await (await fetch(`${base}/api/tickets/G`)).json();
    assert.deepEqual(one.lines.map(l => [l.line, l.state, l.value, l.evidence, l.run]),
      [[1, 'open', null, null, null], [2, 'met', '12', 'the sign-up count', 'r1'], [3, 'open', null, null, null]]);
    const all = await (await fetch(`${base}/api/tickets`)).json();
    assert.deepEqual(all.find(t => t.id === 'G').lines, one.lines);
  } finally { srv.close(); }
});

test('a database from before the line records reads the lines of the tickets it holds', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'of-lines-')), 'work.db');
  const db = open(path);
  db.upsertTicket({ id: 'G', source: 's', job: 'review', body: BODY });
  db.raw.exec('DELETE FROM lines'); // as a live database stands right after the migration
  db.close();
  const again = open(path);
  assert.deepEqual(again.lines('G').map(l => l.text), ['The page loads', 'Ten people sign up (now 3)', 'The log is clean']);
  again.close();
});
