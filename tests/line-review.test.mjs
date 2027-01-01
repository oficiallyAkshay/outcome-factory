// A Done-when line whose own tickets are all finished is reviewed while other lines still have open tickets. That run judges
// only the finished lines: a met line is ticked, a line not met gets new tickets tied to it, and the outcome never closes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { holdReason } from '../src/router.mjs';
import { withKey } from '../src/stage.mjs';

const bare = t => withKey(t); // a filed title carries its line's key

const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: '/review.md' },
  { id: 'apply', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 1 }] };
const LANES = [{ id: 'l', catchAll: true, slots: 4 }];
const BODY = '## Done when\n- first\n- second';

// G has two lines: A (line 1) is done, B (line 2) is open and never runs (it has no job).
function world(answer) {
  const db = open(':memory:');
  const ticks = [], seen = [];
  const tracker = { ...local({ db }), tick: async (id, line) => { ticks.push(line); } };
  const agent = { run: async a => { seen.push(a.outputs.children?.find(c => c.kind === 'lines')?.judge); return answer(a); } };
  const adapters = { tracker, agent };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: LANES, slots: 4, runbooks: { review: REVIEW }, code, waits, adapters });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', created: 0 /* old data: lines with no proof (src/line-proof.mjs) */, intent: 'open', body: BODY });
  db.upsertTicket({ id: 'A', source: 's', parent: 'G', job: 'review', intent: 'closed', line: 1 });
  db.upsertTicket({ id: 'B', source: 's', parent: 'G', intent: 'open', line: 2 });
  return { db, c, ticks, seen };
}
const runsOf = (db, id) => db.raw.prepare('SELECT COUNT(*) n FROM runs WHERE ticket=?').get(id).n;

test('a finished line makes the outcome review ready while another line still has an open ticket', () => {
  const { db } = world(() => ({}));
  assert.equal(db.ticket('A').stage, 'done');
  assert.equal(holdReason(db, db.ticket('G')), null);
  // With no ticket finished for any line, the open child still holds the review.
  db.upsertTicket({ id: 'A', source: 's', intent: 'open' });
  assert.equal(holdReason(db, db.ticket('G'))?.code, 'kids');
});

test('a met finished line is ticked, the other line is not judged, and the outcome stays open', async () => {
  const { db, c, ticks, seen } = world(() => ({ status: 'done', result: 'line 1 holds', verdict: 'met', lines: [{ line: 1, result: 'met', value: 'yes', evidence: 'merged' }] }));
  await c.tick(); await c.settle();
  assert.deepEqual(seen, [[1]], 'the run is told to judge line 1 only');
  assert.deepEqual(db.lines('G').map(l => l.state), ['met', 'open']);
  assert.deepEqual(ticks, [1]);
  assert.notEqual(db.ticket('G').stage, 'done', 'a line review never closes the outcome');
  // The line was judged since its ticket finished: no second review starts while B is open.
  const before = runsOf(db, 'G');
  for (let i = 0; i < 4; i++) { await c.tick(); await c.settle(); }
  assert.equal(runsOf(db, 'G'), before);
  assert.equal(holdReason(db, db.ticket('G'))?.code, 'kids');
});

test('a finished line not met gets a new ticket tied to that line only', async () => {
  const { db, c } = world(() => ({ status: 'done', result: 'line 1 is short', verdict: 'more', lines: [{ line: 1, result: 'not met', value: 'no', evidence: 'none' }] }));
  for (let i = 0; i < 4; i++) { await c.tick(); await c.settle(); } // the review is asked once for its tickets first (OSS-4236)
  const fresh = db.children('G').filter(k => !['A', 'B'].includes(k.id));
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0].line, 1);
  assert.deepEqual(db.lines('G').map(l => l.state), ['not met', 'open']);
});

test('the review round cap counts per line', async () => {
  let n = 0;
  const { db, c } = world(() => ({ status: 'done', result: `try ${++n}`, verdict: 'more', lines: [{ line: 1, result: 'not met', value: 'no', evidence: 'none' }], tickets: [{ title: `Try ${n}`, line: 1 }] }));
  // Three earlier rounds wrote work for line 2 only: they do not count toward line 1.
  for (const r of ['r1', 'r2', 'r3']) {
    db.upsertTicket({ id: `W-${r}`, source: 's', parent: 'G', intent: 'closed', line: 2 });
    db.addEntry({ ticket: 'G', kind: 'made', key: `made:${r}:0`, body: { id: `W-${r}` } });
  }
  await c.tick(); await c.settle();
  assert.equal(db.entries('G', 'question').length, 0, 'line 1 has had no round yet');
  assert.ok(db.children('G').some(k => bare(k.title) === 'Try 1' && k.line === 1));
});

// Only the whole review closes the outcome: it runs once no child ticket is open, judges every line again and the tickets tied to no
// line, and has its own round cap. An outcome with one line gets that one review only.
test('an outcome closes only after a review of it as a whole: all lines met by line reviews leave it open', async () => {
  const { db, c, seen } = world(a => {
    const judge = a.outputs.children?.find(k => k.kind === 'lines')?.judge;
    const lines = (judge ?? [1, 2]).map(line => ({ line, result: 'met', value: 'yes', evidence: 'merged' }));
    return { status: 'done', result: judge ? 'the line holds' : 'the goal is met', verdict: 'met', lines };
  });
  db.upsertTicket({ id: 'C', source: 's', parent: 'G', intent: 'open' }); // tied to no line
  await c.tick(); await c.settle();
  db.upsertTicket({ id: 'B', source: 's', intent: 'closed' });
  await c.tick(); await c.settle();
  assert.deepEqual(seen, [[1], [2]], 'two line reviews, one per line');
  assert.deepEqual(db.lines('G').map(l => l.state), ['met', 'met']);
  assert.notEqual(db.ticket('G').stage, 'done', 'every line met by line reviews: the outcome stays open');
  assert.equal(holdReason(db, db.ticket('G'))?.code, 'kids', 'the ticket tied to no line holds the whole review');
  db.upsertTicket({ id: 'C', source: 's', intent: 'closed' });
  await c.tick(); await c.settle();
  assert.deepEqual(seen, [[1], [2], undefined], 'the third run is the whole review');
  assert.equal(db.ticket('G').stage, 'done', 'the whole review closes it');
});

test('the whole review may reopen a line a line review ticked', async () => {
  const { db, c, seen } = world(a => (a.outputs.children?.find(k => k.kind === 'lines')?.judge
    ? { status: 'done', result: 'holds', verdict: 'met', lines: [{ line: 1, result: 'met', value: 'yes', evidence: 'merged' }] }
    : { status: 'done', result: 'line 1 breaks line 2', verdict: 'more', lines: [{ line: 1, result: 'not met', value: 'no', evidence: 'clash' }, { line: 2, result: 'met', value: 'yes', evidence: 'merged' }], tickets: [{ title: 'Fix the clash', line: 1 }] }));
  await c.tick(); await c.settle();
  assert.equal(db.lines('G')[0].state, 'met');
  db.upsertTicket({ id: 'B', source: 's', intent: 'closed' });
  await c.tick(); await c.settle();
  assert.deepEqual(seen, [[1], undefined]);
  assert.deepEqual(db.lines('G').map(l => l.state), ['not met', 'met']);
  assert.ok(db.children('G').some(k => bare(k.title) === 'Fix the clash' && k.line === 1));
  assert.notEqual(db.ticket('G').stage, 'done');
});

test('the whole review has its own round cap, apart from the line reviews', async () => {
  const { db, c } = world(() => ({ status: 'done', result: 'not yet', verdict: 'more', lines: [{ line: 1, result: 'not met', value: 'no', evidence: 'none' }, { line: 2, result: 'met', value: 'yes', evidence: 'ok' }], tickets: [{ title: 'Whole fix', line: 1 }] }));
  db.upsertTicket({ id: 'B', source: 's', intent: 'closed' });
  // Three line reviews wrote work for line 1: they do not count toward the whole review.
  for (const r of ['r1', 'r2', 'r3']) {
    db.upsertTicket({ id: `W-${r}`, source: 's', parent: 'G', intent: 'closed', line: 1 });
    db.addEntry({ ticket: 'G', kind: 'made', key: `made:${r}:0`, body: { id: `W-${r}` } });
    db.addEntry({ ticket: 'G', kind: 'note', key: `linereview:${r}`, body: { text: 'Line review of line 1.' } });
  }
  await c.tick(); await c.settle();
  assert.equal(db.entries('G', 'question').length, 0, 'the whole review has had no round yet');
  assert.ok(db.children('G').some(k => bare(k.title) === 'Whole fix'));
});

test('an outcome with one line gets one review, not a line review and then the same one again', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', created: 0 /* old data: lines with no proof (src/line-proof.mjs) */, intent: 'open', body: '## Done when\n- only' });
  db.upsertTicket({ id: 'A', source: 's', parent: 'G', job: 'review', intent: 'closed', line: 1 });
  db.upsertTicket({ id: 'C', source: 's', parent: 'G', intent: 'open' }); // tied to no line
  assert.equal(holdReason(db, db.ticket('G'))?.code, 'kids', 'the open ticket holds the one review');
});

test('a line review that says more about other lines, with its own line met and no ticket, ticks its line and asks nothing', async () => {
  const { db, c, ticks } = world(() => ({ status: 'done', result: 'line 1 met; line 2 waits on its open ticket', verdict: 'more',
    lines: [{ line: 1, result: 'met', value: 'yes', evidence: 'merged' }, { line: 2, result: 'not met', value: 'no', evidence: 'B is open' }] }));
  await c.tick(); await c.settle();
  assert.equal(db.entries('G', 'question').length, 0, 'no question for the owner');
  assert.deepEqual(db.lines('G').map(l => l.state), ['met', 'open']);
  assert.deepEqual(ticks, [1]);
  assert.equal(db.children('G').length, 2, 'no ticket filed');
  assert.notEqual(db.ticket('G').stage, 'done');
});

test('a review that says more with no ticket while its line waits holds the line at wait and asks nothing', async () => {
  const { db, c } = world(() => ({ status: 'done', result: 'line 1 waits', verdict: 'more',
    lines: [{ line: 1, result: 'wait', value: '3', method: 'count', evidence: 'growing', next: 60 }] }));
  await c.tick(); await c.settle();
  assert.equal(db.entries('G', 'question').length, 0);
  assert.deepEqual(db.lines('G').map(l => l.state), ['wait', 'open']);
});

// OSS-2261 was sent back 6 times in 12 hours for a ticket on a line its line review did not judge (2026-12-12).
test('a line review keeps a ticket filed for another line of the outcome, and sends back only a line the outcome lacks', async () => {
  let round = 0;
  const { db, c } = world(() => (++round === 1
    ? { status: 'done', result: 'line 1 holds; line 2 needs a fix', verdict: 'more', lines: [{ line: 1, result: 'met', value: 'yes', evidence: 'merged' }],
      tickets: [{ title: 'Fix the second thing', body: 'Done when\n- it holds', line: 2 }] }
    : { status: 'done', result: 'x', verdict: 'met', lines: [{ line: 1, result: 'met', value: 'yes', evidence: 'merged' }] }));
  await c.tick(); await c.settle();
  assert.equal(db.entries('G', 'instruction').filter(e => /Send the whole RESULT line again/.test(e.body.text ?? '')).length, 0, 'not sent back');
  assert.ok(db.children('G').some(k => k.title.startsWith('Fix the second thing') && [k.line].flat().includes(2)), 'the ticket is filed on line 2');
});

test('a line review ticket on a line the outcome does not have is sent back', async () => {
  const { db, c } = world(() => ({ status: 'done', result: 'x', verdict: 'more', lines: [{ line: 1, result: 'met', value: 'yes', evidence: 'merged' }],
    tickets: [{ title: 'Fix a third thing', body: 'Done when\n- it holds', line: 7 }] }));
  await c.tick(); await c.settle();
  assert.match(db.entries('G', 'instruction').map(e => e.body.text ?? '').join('\n'), /Done-when lines: 1, 2/);
});
