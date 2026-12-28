// The reviews file (src/steps.mjs, src/router.mjs gapLines): a proof line whose finished tickets left work open starts a line review that
// only files for it, the review reads what each finished child left behind, and a plan holds the fewest tickets that cover the gap.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { holdReason, gapLines } from '../src/router.mjs';
import { recordMissing } from '../src/build-findings.mjs';
import { withKey } from '../src/stage.mjs';
import { typedProof } from './fixtures/proof.mjs';

const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: '/review.md' },
  { id: 'apply', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 1 }] };
const LEFT = { missing: [{ part: 'the export button', state: 'new', repo: 'desk' }], findings: [{ key: 'slow', title: 'The list is slow', text: 'It takes 4 s.', repo: 'desk' }] };

// G has two lines: line 1 has a proof and its ticket A is done; line 2 has no proof and its ticket B is open and never runs (no job).
function world(answers, { left = LEFT, proof = true } = {}) {
  const db = open(':memory:'), seen = [];
  let n = 0;
  const agent = { run: async a => { seen.push(a.outputs.children); return { status: 'done', result: 'looked', ...answers[Math.min(n++, answers.length - 1)] }; } };
  const adapters = { tracker: local({ db }), agent };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 4 }], slots: 4, runbooks: { review: REVIEW }, code, waits, adapters });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', repo: 'desk', body: '## Done when\n- The export works\n- The list loads' });
  if (proof) db.setTypedProof('G', 1, typedProof());
  db.upsertTicket({ id: 'A', source: 's', parent: 'G', job: 'build', intent: 'open', line: 1, repo: 'desk', title: 'Build the export', body: '## Done when\n- The export writes a file' });
  db.startRun({ id: 'A#1', ticket: 'A', job: 'build' });
  db.setStep('A#1', 'build/make', 'failed', { error: 'the disk was full' });
  db.moveRun('A#1', ['running'], 'failed');
  db.startRun({ id: 'A#2', ticket: 'A', job: 'build' });
  db.setStep('A#2', 'build/make', 'done', { status: 'done', result: 'Built the writer.' });
  db.moveRun('A#2', ['running'], 'done');
  if (left) recordMissing(db, 'A', { run: 'A#2', step: 'build/make' }, left);
  db.upsertTicket({ id: 'A', source: 's', intent: 'closed' });
  db.upsertTicket({ id: 'B', source: 's', parent: 'G', intent: 'open', line: 2 });
  const turn = async (k = 3) => { for (let i = 0; i < k; i++) { await c.tick(); await c.settle(); } };
  const filed = () => db.children('G').filter(t => !['A', 'B'].includes(t.id));
  const backs = () => db.entries('G', 'instruction').filter(e => e.key.startsWith('redo:')).map(e => e.body.text);
  return { db, turn, seen, filed, backs, runs: () => db.runsOf('G').length };
}
const TICKET = { title: 'Add the export button', body: 'Add it.\n\n## Done when\n- The button is on the page', line: 1, repo: 'desk' };

test('a proof line whose finished ticket left a part open starts a review that files for it and never judges it', async () => {
  const s = world([{ verdict: 'more', lines: [{ line: 1, result: 'met', value: 'yes', evidence: 'x' }], tickets: [TICKET] }]), { db } = s;
  assert.equal(holdReason(db, db.ticket('G')), null, 'the open child of the other line does not hold it');
  await s.turn();
  const item = s.seen[0].find(c => c.kind === 'lines');
  assert.deepEqual(item.judge, [], 'no line to judge');
  assert.deepEqual(item.gaps.map(g => [g.line, g.why]), [[1, 'missing']]);
  assert.deepEqual(s.filed().map(t => [withKey(t.title), t.line]), [['Add the export button', 1]]);
  assert.equal(db.lines('G')[0].state, 'open', 'its proof check decides the line');
  assert.notEqual(db.ticket('G').stage, 'done');
  assert.equal(s.runs(), 1, 'one finish starts one look');
});

test('the review reads what each finished child left, its result and how its earlier attempts ended', async () => {
  const s = world([{ verdict: 'met' }]);
  await s.turn();
  const a = s.seen[0].find(c => c.id === 'A');
  assert.deepEqual(a.missing, LEFT.missing);
  assert.deepEqual(a.findings, [{ title: 'The list is slow', text: 'It takes 4 s.', repo: 'desk' }]);
  assert.equal(a.result, 'Built the writer.');
  assert.deepEqual(a.attempts, [{ run: 'A#1', reason: 'the disk was full' }]);
  assert.equal(s.seen[0].find(c => c.id === 'B').result, undefined, 'an open child has none');
});

test('a review that finds nothing to file ends, closes nothing and is not started again for the same finish', async () => {
  const s = world([{ verdict: 'met' }]), { db } = s;
  await s.turn();
  assert.equal(s.runs(), 1);
  assert.deepEqual(s.filed(), []);
  assert.deepEqual(gapLines(db, db.ticket('G')), []);
  assert.equal(holdReason(db, db.ticket('G')).code, 'kids');
  // A later ticket of the line that leaves a part open is a new gap; one that leaves nothing is none.
  db.upsertTicket({ id: 'A2', source: 's', parent: 'G', job: 'build', intent: 'closed', line: 1 });
  assert.deepEqual(gapLines(db, db.ticket('G')), []);
  recordMissing(db, 'A2', { run: 'A2#1', step: 'build/make' }, LEFT);
  assert.deepEqual(gapLines(db, db.ticket('G')).map(g => g.line), [1]);
});

test('a finished proof line with no part left waits for its proof; an open ticket under the line serves it', () => {
  const none = world([{}], { left: null }).db;
  assert.deepEqual(gapLines(none, none.ticket('G')), []);
  const { db } = world([{}]);
  db.upsertTicket({ id: 'A2', source: 's', parent: 'G', job: 'build', intent: 'open', line: 1 });
  assert.deepEqual(gapLines(db, db.ticket('G')), []);
});

test('two tickets for one line in one repository go back once, and a reason files both with the reason in the text', async () => {
  const two = { ...TICKET, title: 'Style the export button', body: 'Style it.\n\n## Done when\n- The button has its colour' };
  const s = world([{ verdict: 'more', tickets: [TICKET, two] }, { verdict: 'more', tickets: [TICKET, { ...two, separate: 'The colour needs a design first.' }] }]);
  await s.turn();
  assert.equal(s.backs().length, 1);
  assert.match(s.backs()[0], /Tickets 1 and 2 .* serve line 1 in one repository/);
  assert.equal(s.filed().length, 2);
  assert.match(s.filed().find(t => /Style/.test(t.title)).body, /^Why this is a ticket of its own: The colour needs a design first\./);
  // Another repository needs no reason.
  const other = world([{ verdict: 'more', tickets: [TICKET, { ...two, repo: 'phone' }] }]);
  await other.turn();
  assert.deepEqual([other.backs().length, other.filed().length], [0, 2]);
});

test('a ticket that repeats closed work goes back once, and `again` files it with what differs', async () => {
  for (const same of [{ ...TICKET, title: 'Build the export' }, { ...TICKET, body: 'Again.\n\n## Done when\n- The export writes a file.' }]) {
    const s = world([{ verdict: 'more', tickets: [same] }, { verdict: 'more', tickets: [{ ...same, again: 'The disk is larger now.' }] }]);
    await s.turn();
    assert.match(s.backs()[0], /the title or the Done when of A, which is already closed/);
    assert.equal(s.backs().length, 1);
    assert.match(s.filed()[0].body, /^What is different this time: The disk is larger now\./);
  }
});

test('a proof line that reads not met with every ticket of its line done is a gap, once', async () => {
  const s = world([{ verdict: 'met' }], { left: null }), { db } = s;
  const red = { ...db, lines: id => db.lines(id).map(l => (l.line === 1 ? { ...l, state: 'not met', mark: { state: 'waiting', reason: 'no check-in has met the target yet' } } : l)) };
  assert.deepEqual(gapLines(red, db.ticket('G')).map(g => [g.why, g.reason]), [['red', 'no check-in has met the target yet']]);
  const [g] = gapLines(red, db.ticket('G'));
  db.addEntry({ ticket: 'G', kind: 'note', key: 'gaps:G#1', body: { text: 'Looked.', looked: [{ name: g.name, why: g.why, finished: g.finished }] } });
  assert.deepEqual(gapLines(red, db.ticket('G')), []);
});

test('an answer that would mark a gap as looked at with nothing filed goes back once, and the next answer decides', async () => {
  for (const [bad, says] of [[{ verdict: 'more' }, /"more" and you named no ticket/], [{ verdict: 'wait' }, /"wait" and you named no ticket/], [{ verdict: 'wait', tickets: [TICKET] }, /only "more" files tickets/], [{ verdict: 'met', tickets: [TICKET] }, /only "more" files tickets/]]) {
    const good = world([bad, { verdict: 'more', tickets: [TICKET] }]);
    await good.turn();
    assert.equal(good.backs().length, 1);
    assert.match(good.backs()[0], says);
    assert.deepEqual(good.filed().map(t => withKey(t.title)), ['Add the export button']);
    const met = world([bad, { verdict: 'met' }]);
    await met.turn();
    assert.deepEqual([met.filed().length, gapLines(met.db, met.db.ticket('G')).length, met.runs()], [0, 0, 1]);
  }
});

test('the second miss still files: the ticket the review gave, or one for the line with its open parts', async () => {
  const gave = world([{ verdict: 'wait', tickets: [TICKET] }]);
  await gave.turn(4);
  assert.deepEqual(gave.filed().map(t => withKey(t.title)), ['Add the export button']);
  const none = world([{ verdict: 'more' }]);
  await none.turn(4);
  assert.equal(none.filed().length, 1);
  assert.match(none.filed()[0].body, /Left open: the export button; The list is slow/);
  assert.equal(none.filed()[0].line, 1);
});

test('the open parts of the gap are read before those of newer tickets, however long these are', async () => {
  const s = world([{ verdict: 'met' }]), { db } = s;
  await new Promise(ok => setTimeout(ok, 5)); // the next tickets are newer
  for (let i = 0; i < 12; i++) {
    db.upsertTicket({ id: `K${i}`, source: 's', parent: 'G', job: 'build', intent: 'closed', line: 2 });
    recordMissing(db, `K${i}`, { run: `K${i}#1`, step: 'build/make' }, { missing: Array.from({ length: 6 }, (_, j) => ({ part: `${i}.${j} ${'some long part text '.repeat(40)}`, state: 'new', repo: 'desk' })), findings: [] });
  }
  await s.turn();
  assert.deepEqual(s.seen[0].find(c => c.id === 'A').missing, LEFT.missing);
});

test('a finished ticket on no line that left a part open starts the look of a watched outcome at once, and one time', () => {
  const db = open(':memory:'), now = db.now(), later = now + 3 * 864e5;
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', repo: 'desk', body: '## Done when\n- The export works' });
  db.upsertTicket({ id: 'K', source: 's', parent: 'G', job: 'build', intent: 'closed', line: 1 });
  db.judgeLines('G', 'r', [{ line: 1, state: 'wait', value: '1', method: 'm', next: later, due: now + 30 * 864e5 }]);
  db.upsertTicket({ id: 'N', source: 's', parent: 'G', job: 'build', intent: 'closed' });
  assert.equal(holdReason(db, db.ticket('G')).code, 'watch', 'nothing was left open');
  recordMissing(db, 'N', { run: 'N#1', step: 'build/make' }, LEFT);
  assert.equal(holdReason(db, db.ticket('G')), null);
  db.startRun({ id: 'G#1', ticket: 'G', job: 'review' });
  db.moveRun('G#1', ['running'], 'done', { reason: 'keep_open' });
  db.refreshStage('G');
  assert.equal(holdReason(db, db.ticket('G')).code, 'watch', 'that look read it');
});

test('a gap on a whole review (no open child, so no line list to judge) still files for the gap', async () => {
  const db = open(':memory:');
  const agent = { run: async () => ({ status: 'done', result: 'looked', verdict: 'more', lines: [{ line: 1, result: 'met', value: 'yes', evidence: 'x' }], tickets: [TICKET] }) };
  const adapters = { tracker: local({ db }), agent };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 4 }], slots: 4, runbooks: { review: REVIEW }, code, waits, adapters });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', repo: 'desk', body: '## Done when\n- The export works\n- The list loads' });
  db.setTypedProof('G', 1, typedProof());
  db.upsertTicket({ id: 'A', source: 's', parent: 'G', job: 'build', intent: 'open', line: 1, repo: 'desk', title: 'Build the export', body: '## Done when\n- The export writes a file' });
  db.startRun({ id: 'A#2', ticket: 'A', job: 'build' });
  db.setStep('A#2', 'build/make', 'done', { status: 'done', result: 'Built.' });
  db.moveRun('A#2', ['running'], 'done');
  recordMissing(db, 'A', { run: 'A#2', step: 'build/make' }, LEFT);
  db.upsertTicket({ id: 'A', source: 's', intent: 'closed' });
  db.upsertTicket({ id: 'B', source: 's', parent: 'G', job: 'build', intent: 'closed', line: 2, repo: 'desk' });
  for (let i = 0; i < 3; i++) { await c.tick(); await c.settle(); }
  assert.deepEqual(db.children('G').filter(t => !['A', 'B'].includes(t.id)).map(t => withKey(t.title)), ['Add the export button']);
});
