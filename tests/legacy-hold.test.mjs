// One loop: every Done-when line is its tickets and one proof, and the proof check alone judges a line. A line with no proof (old
// data) holds its outcome's review and every ticket that serves it, and the hold lifts by itself once the line gets a proof. No
// review judges one line while other work is open; the whole review runs once no child is open and closes only when every line is met.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { holdReason, HOLD_CODES } from '../src/router.mjs';
import { legacyHold, lineHeldText, heldText } from '../src/legacy-hold.mjs';
import { typedProof } from './fixtures/proof.mjs';

const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: '/review.md' },
  { id: 'apply', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 1 }] };
const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/build.md' }] };
const LANES = [{ id: 'l', catchAll: true, slots: 4 }];
const BODY = '## Done when\n- first\n- second';

// G has two lines; A serves line 1 and is done, B serves line 2 and is open.
function board() {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', created: 0, body: BODY });
  db.upsertTicket({ id: 'A', source: 's', parent: 'G', job: 'build', intent: 'closed', line: 1 });
  db.upsertTicket({ id: 'B', source: 's', parent: 'G', job: 'build', intent: 'open', line: 2 });
  return db;
}

test('a line with no proof holds its review and the tickets that serve it, in plain words', () => {
  const db = board();
  assert.ok(HOLD_CODES.includes('refile'));
  assert.deepEqual(holdReason(db, db.ticket('G')), { code: 'refile', text: 'needs refiling: lines 1, 2 have no proof', lines: [1, 2] });
  assert.deepEqual(holdReason(db, db.ticket('B')), { code: 'refile', text: 'needs refiling: line 2 has no proof', lines: [2] });
  db.setTypedProof('G', 1, typedProof());
  assert.equal(holdReason(db, db.ticket('G')).text, 'needs refiling: line 2 has no proof');
  assert.equal(holdReason(db, db.ticket('B')).code, 'refile', 'B serves line 2, which still has no proof');
});

test('the hold lifts by itself once the line gets a proof', () => {
  const db = board();
  db.setTypedProof('G', 1, typedProof());
  db.setTypedProof('G', 2, typedProof());
  assert.equal(holdReason(db, db.ticket('B')), null, 'B may start');
  assert.equal(holdReason(db, db.ticket('G'))?.code, 'kids', 'the review waits only for the open child, not for a line review');
});

test('a met, settled or removed line, a closed outcome and a ticket on no line are not held', () => {
  const db = board();
  db.judgeLines('G', 'r', [{ line: 1, state: 'met', value: 'yes', evidence: 'seen' }]);
  assert.equal(holdReason(db, db.ticket('G')).text, 'needs refiling: line 2 has no proof', 'a met line is not held');
  db.setTypedProof('G', 2, typedProof());
  db.removeProof('G', 2, { by: 'owner', reason: 'needs none' });
  assert.ok(db.lines('G')[1].removed && !db.lines('G')[1].proof);
  assert.equal(lineHeldText(db.ticket('G'), db.lines('G')[1]), null, 'a removed line is not held');
  assert.equal(legacyHold(db, db.ticket('G')), null, 'nor its outcome');
  assert.equal(lineHeldText(db.ticket('G'), { line: 3, state: 'met', proof: null }), null);
  assert.equal(lineHeldText(db.ticket('G'), { line: 3, state: 'open', proof: null, settled: { kind: 'waived' } }), null);
  assert.equal(lineHeldText({ id: 'G', stage: 'done' }, { line: 3, state: 'open', proof: null }), null, 'a closed outcome holds nothing');
  assert.equal(lineHeldText(db.ticket('G'), { line: 3, state: 'open', proof: null }), heldText([3]));
  db.upsertTicket({ id: 'L', source: 's', parent: 'G', job: 'build', intent: 'open' });
  assert.equal(legacyHold(db, db.ticket('L')), null, 'a ticket on no line is not held by a line');
});

test('a ticket whose own run is open is never held: the hold stops starts only', () => {
  const db = board();
  assert.equal(legacyHold(db, db.ticket('B')).code, 'refile');
  db.startRun({ id: 'B#1', ticket: 'B', job: 'build', lane: 'l' });
  assert.equal(legacyHold(db, db.ticket('B')), null);
});

test('nothing starts for a held line, nothing errors or closes, and the work goes on once the line has a proof', async () => {
  const db = board();
  const ran = [];
  const agent = { run: async ({ ticket, step }) => { ran.push(`${ticket.id}:${step.id}`); return step.id === 'make' ? { status: 'done', result: 'built' } : { status: 'done', result: 'r', verdict: 'met', lines: [] }; } };
  const adapters = { tracker: local({ db }), agent };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: LANES, slots: 4, runbooks: { review: REVIEW, build: BUILD }, code, waits, adapters });
  for (let i = 0; i < 3; i++) { await c.tick(); await c.settle(); }
  assert.deepEqual(ran, [], 'no build and no review ran');
  assert.deepEqual(db.lines('G').map(l => l.state), ['open', 'open'], 'no line was judged');
  assert.equal(db.openQuestion('G'), null);
  assert.equal(db.ticket('B').stage, 'ready');
  assert.notEqual(db.ticket('G').stage, 'done');
  db.setTypedProof('G', 1, typedProof());
  db.setTypedProof('G', 2, typedProof());
  for (let i = 0; i < 3; i++) { await c.tick(); await c.settle(); }
  assert.ok(ran.includes('B:make'), 'B built once its line had a proof');
});

test('an outcome of proof lines runs its whole review once no child is open, and closes only when every line is met', async () => {
  const db = board();
  db.setTypedProof('G', 1, typedProof());
  db.setTypedProof('G', 2, typedProof());
  db.upsertTicket({ id: 'B', source: 's', intent: 'closed' });
  const seen = [];
  const agent = { run: async a => { seen.push(a.outputs.children?.find(c => c.kind === 'lines')); return { status: 'done', result: 'the goal is met', verdict: 'met', lines: [] }; } };
  const adapters = { tracker: local({ db }), agent };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: LANES, slots: 4, runbooks: { review: REVIEW }, code, waits, adapters });
  assert.equal(holdReason(db, db.ticket('G')), null, 'no child is open: the whole review may start');
  await c.tick(); await c.settle();
  assert.ok(seen.length >= 1, 'the whole review ran');
  assert.equal(seen[0].gapsOnly, undefined, 'it is the whole review, not a gaps look');
  assert.equal(seen[0].judge, undefined, 'no review carries a judge list');
  assert.notEqual(db.ticket('G').stage, 'done', 'its proof lines are not met: it stays open');
  // The proof check meets both lines: the next whole review closes the outcome.
  db.judgeLines('G', 'p', [1, 2].map(line => ({ line, state: 'met', value: '1', evidence: 'proof met' })));
  for (let i = 0; i < 4 && db.ticket('G').stage !== 'done'; i++) { await c.tick(); await c.settle(); }
  assert.equal(db.ticket('G').stage, 'done', 'every line met: the whole review closes it');
});

test('the line view of the API shows why a held line waits, and drops it once the line has a proof', async () => {
  const { createApi } = await import('../src/api.mjs');
  const db = board();
  db.setTypedProof('G', 1, typedProof());
  const srv = createApi(db).listen(0);
  await new Promise(r => srv.once('listening', r));
  try {
    const lines = (await (await fetch(`http://127.0.0.1:${srv.address().port}/api/tickets/G`)).json()).lines;
    assert.equal(lines[0].held, undefined, 'a proof line is not held');
    assert.equal(lines[1].held, 'needs refiling: line 2 has no proof');
  } finally { srv.close(); }
});

test('the whole review has its own round cap, apart from the gaps looks', async () => {
  const db = board();
  db.setTypedProof('G', 1, typedProof());
  db.setTypedProof('G', 2, typedProof());
  db.upsertTicket({ id: 'B', source: 's', intent: 'closed' });
  // Three gaps looks wrote work for line 1: they do not count toward the whole review.
  for (const r of ['r1', 'r2', 'r3']) {
    db.upsertTicket({ id: `W-${r}`, source: 's', parent: 'G', intent: 'closed', line: 1 });
    db.addEntry({ ticket: 'G', kind: 'made', key: `made:${r}:0`, body: { id: `W-${r}` } });
    db.addEntry({ ticket: 'G', kind: 'note', key: `linereview:${r}`, body: { text: 'Files for line 1, which the proof check reads.' } });
  }
  const agent = { run: async () => ({ status: 'done', result: 'not yet', verdict: 'more', lines: [], tickets: [{ title: 'Whole fix', line: 1 }] }) };
  const adapters = { tracker: local({ db }), agent };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: LANES, slots: 4, runbooks: { review: REVIEW }, code, waits, adapters });
  await c.tick(); await c.settle();
  assert.equal(db.entries('G', 'question').length, 0, 'the whole review has had no round yet');
  assert.ok(db.children('G').some(k => k.title.includes('Whole fix')));
});

test("a build ticket's own lines are never called held", () => {
  const line = { line: 1, state: 'open', proof: null };
  assert.equal(lineHeldText({ stage: 'ready', parent: 'O-1', job: 'build' }, line), null);
  assert.match(lineHeldText({ stage: 'ready', parent: null, job: 'review' }, line), /needs refiling/);
});
