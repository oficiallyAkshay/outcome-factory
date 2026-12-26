// A build that is running picks up an edit or an owner comment on its ticket (src/runner.mjs, newsOf): before an agent step may end
// done, the ticket is read as it stands then, and a changed text or an owner note that came while it ran sends the step back with the
// new text. On 2026-12-20 a Done-when line added during a run and a comment that asked for bigger dates both came back unbuilt.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';

const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'report', kind: 'code', run: 'report' }] };
const BODY = 'Fix the desk.\n\n## Done when\n- The calendar shows each post';
const ADDED = 'The findings page lists every fault';

function setup({ during = () => {}, tracker } = {}) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'B-1', source: 'test', title: 'Fix the desk', body: BODY, job: 'build', intent: 'open' });
  const calls = [];
  const agent = { run: async a => { calls.push(a); if (calls.length === 1) during(db); return { status: 'done', result: `Built it, call ${calls.length}.`, met: [1, 2].map(line => ({ line, evidence: 'read back' })) }; } };
  const go = () => { db.startRun({ id: 'B-1#1', ticket: 'B-1', job: 'build' }); return runJob(db, { run: 'B-1#1', runbook: BUILD, ticket: db.ticket('B-1'), adapters: { agent, ...(tracker && { tracker }) }, code: { report: () => 'reported' } }); };
  return { db, go, calls };
}

test('mid-run-done-when: a Done-when line added during the run sends the build back with it; the run does not close on the first done', async () => {
  const { db, go, calls } = setup({ during: db => db.upsertTicket({ id: 'B-1', source: 'test', body: `${BODY}\n- ${ADDED}` }) });
  const res = await go();
  assert.equal(res.state, 'done', res.error);
  assert.equal(calls.length, 2, 'the first done is refused');
  assert.ok(!calls[0].ticket.body.includes(ADDED), 'the first call had the old text');
  const told = calls[1].instructions.join('\n');
  assert.match(told, /ticket text changed while you worked/i);
  assert.ok(told.includes(ADDED), 'the send-back carries the added line');
  assert.match(db.runSteps('B-1#1').find(s => s.id.endsWith('/make')).output.result, /call 2/, 'the step ends with the second answer');
});

test('mid-run-comment: an owner comment that came during the run reaches the build before it ends, once', async () => {
  const { go, calls } = setup({ during: db => db.addEntry({ ticket: 'B-1', kind: 'instruction', key: 'n:B-1:c1', body: { text: 'Make the dates bigger.', note: 'make the dates in the calendar cells bigger' } }) });
  assert.equal((await go()).state, 'done');
  assert.equal(calls.length, 2);
  assert.match(calls[1].instructions.join('\n'), /make the dates in the calendar cells bigger/);
});

test('mid-run-note: an owner note kept as a note (no open question) reaches the build too', async () => {
  const { go, calls } = setup({ during: db => db.addEntry({ ticket: 'B-1', kind: 'note', key: 'n:B-1:c2', body: { text: 'also show the reel', read: { kind: 'answer', text: 'also show the reel' } } }) });
  assert.equal((await go()).state, 'done');
  assert.equal(calls.length, 2);
  assert.match(calls[1].instructions.join('\n'), /also show the reel/);
});

test('mid-run-tracker: the done check reads the tracker at the end, so an edit the board has not pulled yet counts', async () => {
  let reads = 0;
  const tracker = { name: 'test', read: async id => { reads++; return { id, title: 'Fix the desk', body: `${BODY}\n- ${ADDED}` }; } };
  const { go, calls } = setup({ tracker });
  assert.equal((await go()).state, 'done');
  assert.ok(reads >= 1);
  assert.equal(calls.length, 2, 'sent back once, not again for the same text');
  assert.ok(calls[1].instructions.join('\n').includes(ADDED));
});

test('mid-run-none: a ticket nobody touched, or only re-keyed by the engine, ends on its first done', async () => {
  const { go, calls } = setup({ during: db => db.upsertTicket({ id: 'B-1', source: 'test', body: `${BODY} [calendar-shows-each]` }) });
  assert.equal((await go()).state, 'done');
  assert.equal(calls.length, 1);
});

// Live 2026-12-22: an outcome review was sent back with "the ticket text changed while you worked" when the only change was the
// engine's own tick of the lines it had judged met. A checkbox the engine ticks or unticks is no change; a new line still is.
test('mid-run-ticked: a line the engine ticks during the run is no news; the run ends on its first done', async () => {
  const boxed = BODY.replace('- The calendar', '- [ ] The calendar');
  for (const [from, to] of [[BODY, BODY.replace('- The calendar', '- [x] The calendar')], [boxed, boxed.replace('[ ]', '[x]')]]) {
    const { db, go, calls } = setup({ during: db => db.upsertTicket({ id: 'B-1', source: 'test', body: to }) });
    db.upsertTicket({ id: 'B-1', source: 'test', body: from });
    assert.equal((await go()).state, 'done');
    assert.equal(calls.length, 1, `ticked from ${JSON.stringify(from.split('\n').at(-1))}`);
  }
});
