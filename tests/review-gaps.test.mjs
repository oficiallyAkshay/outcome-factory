// The reviews file (src/steps.mjs, src/gap-lines.mjs gapLines): 10 minutes after the last ticket of a proof line closed, a line that is not
// met starts a gaps look that only files for it, the review reads what each finished child left behind, and a plan holds the fewest tickets that cover the gap.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { holdReason, plan } from '../src/router.mjs';
import { gapLines, nextReview, lineLooks, lineNextLooks, GAP_WAIT } from '../src/gap-lines.mjs';
import { recordMissing, missingOf } from '../src/build-findings.mjs';
import { shapeFaults } from '../src/watch.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { parseResult } from '../adapters/agent/result.mjs';
import { walkEndChecks, END_CHECKS } from '../src/end-checks.mjs';
import { withKey } from '../src/stage.mjs';
import { typedProof } from './fixtures/proof.mjs';

const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: '/review.md' },
  { id: 'apply', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 1 }] };
// Line 2 needs no proof: the owner took it off (src/proof-remove.mjs), so the line is not held (src/legacy-hold.mjs) and the whole review judges it.
const noProof = (db, line) => { db.setTypedProof('G', line, typedProof()); db.removeProof('G', line, { by: 'owner', reason: 'the review judges it', pick: false }); };
const LEFT = { missing: [{ part: 'the export button', state: 'new', repo: 'desk' }], findings: [{ key: 'slow', title: 'The list is slow', text: 'It takes 4 s.', repo: 'desk' }] };

// G has two lines: line 1 has a proof and its ticket A is done; line 2 has no proof and its ticket B is open and never runs (no job).
function world(answers, { left = LEFT, proof = true } = {}) {
  let n = 0, late = 0;
  const db = open(':memory:', { now: () => Date.now() + late }), seen = [];
  const agent = { run: async a => { seen.push(a.outputs.children); return { status: 'done', result: 'looked', ...answers[Math.min(n++, answers.length - 1)] }; } };
  const adapters = { tracker: local({ db }), agent };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 4 }], slots: 4, runbooks: { review: REVIEW }, code, waits, adapters, minFreeGb: 0, disk: () => 1e12 });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', repo: 'desk', body: '## Done when\n- The export works\n- The list loads' });
  if (proof) db.setTypedProof('G', 1, typedProof());
  noProof(db, 2);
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
  late = GAP_WAIT + 1000; // the look at a finished line is due
  return { db, turn, seen, filed, backs, runs: () => db.runsOf('G').length };
}
const TICKET = { title: 'Add the export button', body: 'Add it.\n\n## Done when\n- The button is on the page', line: 1, repo: 'desk' };

test('a proof line whose finished ticket left a part open starts a review that files for it and never judges it', async () => {
  const s = world([{ verdict: 'more', lines: [{ line: 1, result: 'met', value: 'yes', evidence: 'x' }], tickets: [TICKET] }]), { db } = s;
  assert.equal(holdReason(db, db.ticket('G')), null, 'the open child of the other line does not hold it');
  await s.turn();
  const item = s.seen[0].find(c => c.kind === 'lines');
  assert.equal(item.gapsOnly, true, 'a gaps look: no line to judge');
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
  // A later ticket of the line is a new finish: it gets a look of its own, 10 minutes after.
  db.upsertTicket({ id: 'A2', source: 's', parent: 'G', job: 'build', intent: 'closed', line: 1 });
  assert.deepEqual(gapLines(db, db.ticket('G')), []);
  assert.deepEqual(gapLines(db, db.ticket('G'), undefined, undefined, db.now() + GAP_WAIT).map(g => [g.line, g.finished.length]), [[1, 2]]);
});

test('a finished proof line with no part left is looked at too; an open ticket under the line serves it', () => {
  const none = world([{}], { left: null }).db;
  assert.deepEqual(gapLines(none, none.ticket('G')).map(g => g.why), ['no number']);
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
  db.addEntry({ ticket: 'G', kind: 'note', key: 'gaps:G#1', body: { text: 'Looked.', looked: [{ name: g.name, why: g.why, block: true, finished: g.finished }] } });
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
  noProof(db, 1);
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
  let late = 0;
  const db = open(':memory:', { now: () => Date.now() + late });
  const agent = { run: async () => ({ status: 'done', result: 'looked', verdict: 'more', lines: [{ line: 1, result: 'met', value: 'yes', evidence: 'x' }], tickets: [TICKET] }) };
  const adapters = { tracker: local({ db }), agent };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 4 }], slots: 4, runbooks: { review: REVIEW }, code, waits, adapters });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', repo: 'desk', body: '## Done when\n- The export works\n- The list loads' });
  db.setTypedProof('G', 1, typedProof());
  noProof(db, 2);
  db.upsertTicket({ id: 'A', source: 's', parent: 'G', job: 'build', intent: 'open', line: 1, repo: 'desk', title: 'Build the export', body: '## Done when\n- The export writes a file' });
  db.startRun({ id: 'A#2', ticket: 'A', job: 'build' });
  db.setStep('A#2', 'build/make', 'done', { status: 'done', result: 'Built.' });
  db.moveRun('A#2', ['running'], 'done');
  recordMissing(db, 'A', { run: 'A#2', step: 'build/make' }, LEFT);
  db.upsertTicket({ id: 'A', source: 's', intent: 'closed' });
  db.upsertTicket({ id: 'B', source: 's', parent: 'G', job: 'build', intent: 'closed', line: 2, repo: 'desk' });
  late = GAP_WAIT + 1000;
  for (let i = 0; i < 3; i++) { await c.tick(); await c.settle(); }
  assert.deepEqual(db.children('G').filter(t => !['A', 'B'].includes(t.id)).map(t => withKey(t.title)), ['Add the export button']);
});

// A line whose tickets are all closed and whose proof gives no number. The clock is the test's own.
const MIN = 60_000, PENDING = 'only 0 of 10 jobs have run yet', EMPTY = [];
const proofOf = (every, unit) => typedProof({ trigger: { type: 'clock', every, unit } });
// answers: what the review says, in turn. wait: line 1 waits (the outcome only watches) and no other ticket is open.
function silent(answers, { proof = typedProof(), read = true, wait = false } = {}) {
  let now = 1_800_000_000_000, n = 0;
  const db = open(':memory:', { now: () => now }), seen = [];
  const agent = { run: async a => { seen.push(a.outputs.children); return { status: 'done', result: 'looked', verdict: 'met', ...answers[Math.min(n++, answers.length - 1)] }; } };
  const adapters = { tracker: local({ db }), agent };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 4 }], slots: 4, runbooks: { review: REVIEW }, code, waits, adapters, minFreeGb: 0, disk: () => 1e12 });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', repo: 'desk', body: `## Done when\n- The jobs run [jobs-run]${wait ? '' : '\n- The list loads [list-loads]'}` });
  db.setTypedProof('G', 1, proof);
  if (!wait) noProof(db, 2);
  const child = (id, line, intent) => db.upsertTicket({ id, source: 's', parent: 'G', ...(line === 1 && { job: 'build' }), intent, line, repo: 'desk', title: `Ticket ${id}`, body: '## Done when\n- It is merged' });
  child('A', 1, 'open'); child('A', 1, 'closed');
  if (!wait) child('B', 2, 'open');
  else db.judgeLines('G', 'r', [{ line: 1, state: 'wait', value: null, method: null, next: null }]);
  const pending = () => db.addCheckIns('G', 1, [{ unread: true, code: 'source-pending', reason: PENDING, made: now }]);
  if (read) pending();
  const pass = async (k = 3) => { for (let i = 0; i < k; i++) { await c.tick(); await c.settle(); } };
  return { db, seen, child, pending, pass, after: async min => { now += min * MIN; await pass(); }, move: min => { now += min * MIN; }, gaps: () => gapLines(db, db.ticket('G')), runs: () => db.runsOf('G').length, now: () => now,
    looks: () => db.entries('G', 'note').filter(e => e.key.startsWith('gaps:')).flatMap(e => e.body.looked) };
}
const NEXT = { gapNext: [{ line: 1, next: 60, why: 'the job is loaded and runs in an hour' }] };

test('a finished line with no number starts a gaps look 10 minutes after its last ticket closed, not at 9', async () => {
  const s = silent([{}]);
  await s.pass();
  await s.after(9);
  assert.equal(s.runs(), 0);
  await s.after(1);
  assert.equal(s.runs(), 1, 'only the clock moved');
  const item = s.seen[0].find(c => c.kind === 'lines');
  assert.equal(item.gapsOnly, true, 'a gaps look, never the whole one');
  assert.deepEqual(item.gaps.map(g => [g.line, g.why, g.reason]), [[1, 'no number', `no number yet: ${PENDING}`]]);
  await s.after(600);
  assert.equal(s.runs(), 1, 'the same finishes start no second one');
});

test('the 10 minutes are the same for each interval of the proof, and with no check-in at all', () => {
  for (const [every, unit] of [[5, 'minutes'], [6, 'hours'], [1, 'days']]) for (const read of [true, false]) {
    const s = silent([{}], { proof: proofOf(every, unit), read });
    s.move(10 - 1 / MIN);
    assert.deepEqual(s.gaps(), EMPTY, `${every} ${unit}`);
    s.move(1 / MIN);
    assert.deepEqual(s.gaps().map(g => g.why), ['no number'], `${every} ${unit}`);
  }
});

test('an outcome that only watches its proof gets the gaps look too', async () => {
  const s = silent([{}], { wait: true });
  await s.after(9);
  assert.equal(s.runs(), 0);
  assert.equal(holdReason(s.db, s.db.ticket('G')).code, 'watch');
  await s.after(1);
  assert.equal(s.runs(), 1);
  assert.deepEqual(s.seen[0].find(c => c.kind === 'lines').gapsOnly, true);
  await s.after(600);
  assert.equal(s.runs(), 1);
});

test('an open ticket of the line, a manual or skipped check-in, and a value', () => {
  const s = silent([{}]), { db } = s;
  s.child('A2', 1, 'open');
  s.move(60);
  assert.deepEqual(s.gaps(), EMPTY, 'an open ticket may still bring the number');
  s.child('A2', 1, 'closed');
  assert.deepEqual(s.gaps(), EMPTY, 'the time counts from the last close');
  s.move(10);
  db.addCheckIns('G', 1, [{ value: 4, manual: true, made: s.now() }, { skipped: 'nothing to read', made: s.now() + 1 }]);
  assert.equal(s.gaps().length, 1, 'neither is a number');
  s.move(1);
  db.addCheckIns('G', 1, [{ value: 0, made: s.now() }]);
  assert.deepEqual(s.gaps().map(g => g.why), ['short'], 'a number that misses is looked at too');
});

test('a time to look again starts one look at that time, and three looks are the most for the same finishes', async () => {
  const s = silent([NEXT]);
  await s.after(10);
  assert.equal(s.runs(), 1);
  assert.equal(s.looks()[0].again, s.now() + 60 * MIN + GAP_WAIT);
  await s.after(69);
  assert.equal(s.runs(), 1);
  await s.after(1);
  assert.equal(s.runs(), 2, 'nothing but the clock moved since the last run');
  assert.equal(s.db.runsOf('G')[1].allowed, 'g');
  assert.deepEqual(s.seen[1].find(c => c.kind === 'lines').gapsOnly, true);
  await s.after(70);
  assert.equal(s.runs(), 3);
  await s.after(6000);
  assert.equal(s.runs(), 3, 'the cap');
  s.child('A2', 1, 'open'); s.child('A2', 1, 'closed');
  await s.after(9);
  assert.equal(s.runs(), 3);
  await s.after(1);
  assert.equal(s.runs(), 4, 'a new finish starts one again');
});

test('a number that arrives before the time to look again ends the looks', async () => {
  const s = silent([NEXT]);
  await s.after(10);
  s.db.addCheckIns('G', 1, [{ value: 0, made: s.now() + 1 }]);
  await s.after(600);
  assert.equal(s.runs(), 1);
});

test('with every ticket closed and nothing changed, the clock alone still starts a gaps look, not a whole one', async () => {
  const s = silent([{ lines: [{ line: 2, result: 'met', value: 'yes', evidence: 'x' }] }, NEXT]), { db } = s;
  s.child('B', 2, 'closed');
  await s.after(1);
  const whole = s.runs();
  assert.equal(s.seen[0].find(c => c.kind === 'lines').gapsOnly, undefined, 'the whole review runs at the close');
  await s.after(10);
  assert.equal(s.runs(), whole + 1);
  assert.deepEqual(s.seen.at(-1).find(c => c.kind === 'lines').gapsOnly, true);
  await s.after(70);
  assert.equal(s.runs(), whole + 2, 'and the look after it');
  assert.notEqual(db.ticket('G').stage, 'done');
});

test('the start plan itself picks the outcome when only the clock moved', () => {
  const s = silent([{}]), L = layoutOf([{ id: 'l', catchAll: true, slots: 4 }], 4, []), picked = () => plan(s.db.shared, L).map(p => p.ticket.id);
  s.move(9);
  assert.ok(!picked().includes('G'));
  const writes = s.db.writes();
  s.move(1);
  assert.ok(picked().includes('G'));
  assert.equal(s.db.writes(), writes, 'nothing was written between the two plans');
});

test('gapNext reaches the review step, a bad one is refused, and one for another line is left out', async () => {
  assert.deepEqual(parseResult(`RESULT: ${JSON.stringify({ status: 'done', result: 'x', verdict: 'met', ...NEXT })}`).gapNext, NEXT.gapNext);
  for (const bad of ['soon', [{ line: 1, next: 0, why: 'x' }], [{ line: 1, next: 5, why: ' ' }], [{ next: 5, why: 'x' }], [null]]) assert.equal(shapeFaults({ verdict: 'met', gapNext: bad }).length, 1, JSON.stringify(bad));
  assert.deepEqual(shapeFaults({ verdict: 'met', ...NEXT }), []);
  const s = silent([{ gapNext: [{ line: 2, next: 5, why: 'another line' }] }]);
  await s.after(10);
  assert.deepEqual(s.looks().map(l => [l.why, l.again]), [['no number', undefined]]);
});

test('a live part is shown to the review and starts none by itself', async () => {
  const live = { part: 'Is the job loaded?', state: 'live', repo: 'desk' };
  const s = silent([{}]), { db } = s;
  recordMissing(db, 'A', { run: 'A#1', step: 'build/make' }, { missing: [live] });
  db.upsertTicket({ id: 'N', source: 's', parent: 'G', job: 'build', intent: 'closed', title: 'On no line' });
  recordMissing(db, 'N', { run: 'N#1', step: 'build/make' }, { missing: [live] });
  await s.after(9);
  assert.equal(s.runs(), 0);
  await s.after(1);
  assert.deepEqual(s.seen[0].find(c => c.id === 'A').missing, [live]);
  // The same on an outcome that only watches: a finished ticket on no line with a live part brings no look.
  const w = silent([{}], { wait: true });
  w.db.upsertTicket({ id: 'N', source: 's', parent: 'G', job: 'build', intent: 'closed', title: 'On no line' });
  recordMissing(w.db, 'N', { run: 'N#1', step: 'build/make' }, { missing: [live] });
  assert.equal(holdReason(w.db, w.db.ticket('G')).code, 'watch');
});

test('a build that hands over a live part ends done with no send-back, and its ticket keeps the part', async () => {
  const { db } = silent([{}]);
  const out = { status: 'done', result: 'Built.', leftOut: [{ part: 'Is the job loaded?', state: 'live' }] };
  const c = { db, run: 'A#1', ticket: db.ticket('A'), step: { id: 'make', kind: 'agent' }, sid: 'build/make', at: 'A#1:build/make', out, outputs: {}, runbook: { id: 'other', steps: [{ id: 'make', kind: 'agent' }] }, adapters: {}, rules: {}, found: [], refuse: () => false };
  assert.deepEqual(await walkEndChecks(c, END_CHECKS.filter(x => ['undoneBack', 'undoneKeep'].includes(x.name))), { done: true });
  assert.deepEqual(missingOf(db, 'A').missing, [{ part: 'Is the job loaded?', state: 'live', repo: 'desk' }]);
});

test('the next review time is the look for a number, then the time to look again, then none', async () => {
  const s = silent([NEXT, {}]), next = () => nextReview(s.db, s.db.ticket('G')), start = s.now();
  assert.deepEqual(next(), { at: start + GAP_WAIT, why: 'finished' });
  await s.after(10);
  assert.deepEqual(next(), { at: s.now() + 60 * MIN + GAP_WAIT, why: 'finished' });
  await s.after(70);
  assert.equal(s.runs(), 2);
  assert.equal(next(), null, 'that look gave no time to look again');
  s.child('A2', 1, 'open');
  assert.equal(next(), null, 'an open ticket may still bring the number');
  s.child('A2', 1, 'closed');
  assert.equal(next().at, s.now() + GAP_WAIT);
  s.db.addCheckIns('G', 1, [{ value: 3, made: s.now() }]);
  assert.equal(next().at, s.now() + GAP_WAIT, 'a number that misses is looked at too');
  assert.equal(nextReview(s.db, s.db.ticket('A')), null, 'not an outcome');
});

test('the next review time of a watched outcome is its next look, or the look for a number when that comes first', () => {
  const s = silent([{}], { read: false }), { db } = s, at = s.now() + 60 * MIN;
  db.upsertTicket({ id: 'W', source: 's', job: 'review', intent: 'open', repo: 'desk', body: '## Done when\n- The jobs run\n- The list loads' });
  db.judgeLines('W', 'r', [1, 2].map(line => ({ line, state: 'wait', value: '1', method: 'm', next: at, due: s.now() + 30 * 864e5 })));
  const next = () => nextReview(db, db.ticket('W')), watch = next();
  assert.equal(watch.why, 'watch');
  assert.ok(watch.at > s.now() && watch.at <= at);
  db.upsertTicket({ id: 'K', source: 's', parent: 'W', job: 'build', intent: 'open', line: 2 });
  assert.equal(next(), null, 'an open ticket holds the review');
});

test('a part left open waits the same 10 minutes, and one look is enough', async () => {
  const s = silent([{}]);
  recordMissing(s.db, 'A', { run: 'A#1', step: 'build/make' }, LEFT);
  await s.after(9);
  assert.equal(s.runs(), 0);
  await s.after(1);
  assert.deepEqual(s.looks().map(l => l.why), ['missing']);
  await s.after(600);
  assert.equal(s.runs(), 1);
});

test('one look takes in every finished line that is not met; a line that closed later gets its own', async () => {
  const s = silent([{}]), { db } = s;
  db.upsertTicket({ id: 'G', source: 's', body: '## Done when\n- The jobs run [jobs-run]\n- The list loads [list-loads]\n- The page opens [page-opens]\n- The mail goes out [mail-goes]' });
  for (const n of [3, 4]) db.setTypedProof('G', n, typedProof());
  s.child('C', 3, 'open'); s.child('C', 3, 'closed'); s.child('D', 4, 'open');
  db.addCheckIns('G', 3, [{ value: 0, made: s.now() }]);
  s.move(5);
  s.child('D', 4, 'closed');
  await s.after(5);
  assert.equal(s.runs(), 1);
  assert.deepEqual(s.seen[0].find(c => c.kind === 'lines').gaps.map(g => [g.line, g.why, g.due]), [[1, 'no number', true], [3, 'short', true]]);
  await s.after(5);
  assert.equal(s.runs(), 2);
  assert.deepEqual(s.seen[1].find(c => c.kind === 'lines').gaps.map(g => [g.line, g.due]), [[1, false], [3, false], [4, true]], 'the others are shown beside it');
  assert.deepEqual(s.looks().map(l => l.name), ['jobs-run', 'page-opens', 'mail-goes'], 'and that is no look at them');
  await s.after(600);
  assert.equal(s.runs(), 2);
});

test('a proof line with an open ticket is left to its proof check, however it reads', () => {
  const s = silent([{}]), { db } = s;
  s.child('A2', 1, 'open');
  s.move(600);
  const red = { ...db, lines: id => db.lines(id).map(l => (l.line === 1 ? { ...l, state: 'not met' } : l)) };
  assert.deepEqual(gapLines(red, db.ticket('G')), EMPTY);
});

test('the whole review still comes after a look during which the proof was met or the last ticket closed', async () => {
  const lineReview = (s, id) => s.db.entries('G', 'note').some(e => e.key === `linereview:${id}`);
  // The last open ticket of another line closes while the look runs.
  const b = silent([{}, { lines: [{ line: 2, result: 'met', value: 'yes', evidence: 'x' }] }]);
  const close = b.seen.push.bind(b.seen);
  b.seen.push = x => { if (!b.seen.length) { b.move(1); b.child('B', 2, 'closed'); } return close(x); };
  await b.after(10);
  await b.after(1);
  assert.equal(b.runs(), 2);
  assert.ok(lineReview(b, b.db.runsOf('G')[0].id) && !lineReview(b, b.db.runsOf('G')[1].id));
  await b.after(600);
  assert.equal(b.runs(), 2, 'one whole review, not one again and again');
  // The proof is met while the look runs, with every ticket closed.
  const a = silent([{ lines: [{ line: 2, result: 'met', value: 'yes', evidence: 'x' }] }, {}, {}]), push = a.seen.push.bind(a.seen);
  a.child('B', 2, 'closed');
  await a.after(1);
  const before = a.runs();
  a.seen.push = x => { if (a.runs() === before + 1) a.db.judgeLines('G', 'r', [{ line: 1, state: 'met', value: '9', method: 'm' }]); return push(x); };
  await a.after(10);
  await a.after(1);
  assert.equal(a.runs(), before + 2);
  assert.ok(!lineReview(a, a.db.runsOf('G').at(-1).id));
});

test('the engine files no ticket of its own for a line that only waits for its number, or whose look is over', async () => {
  const s = silent([{ verdict: 'more' }]);
  await s.after(10);
  await s.pass(6);
  assert.deepEqual(s.db.children('G').map(t => t.id).filter(id => !['A', 'B'].includes(id)), []);
});

test('a later look says its number and when the number was due, and a watch that is due keeps its time', async () => {
  const s = silent([NEXT]);
  await s.after(10);
  const due = s.now() + 60 * MIN;
  await s.after(70);
  assert.deepEqual(s.seen.map(x => x.find(c => c.kind === 'lines').gaps.map(g => [g.look, g.expected])), [[[1, undefined]], [[2, new Date(due).toISOString()]]]);
  const { db } = s, at = s.now() + 60 * MIN;
  db.upsertTicket({ id: 'W', source: 's', job: 'review', intent: 'open', repo: 'desk', body: '## Done when\n- The jobs run' });
  db.judgeLines('W', 'r', [{ line: 1, state: 'wait', value: '1', method: 'm', next: at, due: s.now() + 30 * 864e5 }]);
  s.move(120);
  assert.deepEqual(nextReview(db, db.ticket('W')), { at, why: 'watch' });
});

test('each finished line that is not met carries the time of its own look; others carry none', () => {
  const s = silent([{}]), { db } = s, t0 = s.now();
  db.upsertTicket({ id: 'G', source: 's', body: '## Done when\n- The jobs run [jobs-run]\n- The list loads [list-loads]\n- The page opens [page-opens]\n- The mail goes out [mail-goes]' });
  for (const n of [3, 4]) db.setTypedProof('G', n, typedProof());
  s.child('C', 3, 'open'); s.move(4); s.child('C', 3, 'closed'); // line 3 closed 4 minutes later than line 1
  s.child('D', 4, 'open'); // line 4 has an open ticket; line 2 has one too
  const looks = lineLooks(db, db.ticket('G'));
  assert.equal(looks.get(1), t0 + GAP_WAIT);
  assert.equal(looks.get(3), t0 + 4 * MIN + GAP_WAIT, 'never earlier than 10 minutes after its own last close');
  assert.deepEqual([...looks.keys()], [1, 3], 'a line with an open ticket has no time');
  assert.equal(nextReview(db, db.ticket('G')).at, Math.min(...looks.values()), 'the outcome time is the earliest line time');
});

test('a met line, and a line with no look planned, carry no time', async () => {
  const s = silent([{}, {}]), { db } = s;
  assert.equal(lineLooks(db, db.ticket('G')).get(1), s.now() + GAP_WAIT);
  db.judgeLines('G', 'r', [{ line: 1, state: 'met', value: '1', method: 'm' }]);
  assert.equal(lineLooks(db, db.ticket('G')).size, 0, 'met');
  db.judgeLines('G', 'r', [{ line: 1, state: 'open', value: null, method: null }]);
  await s.after(10);
  await s.after(600);
  assert.equal(lineLooks(db, db.ticket('G')).size, 0, 'looked at, and the look gave no time to look again');
});

test('a line with a planned later look carries its time and the review reason; a look that will not fire carries neither', async () => {
  const s = silent([NEXT]), { db } = s, g = db.ticket('G');
  assert.deepEqual(lineNextLooks(db, g).get(1), { at: s.now() + GAP_WAIT, reason: null }, 'the first look has no reason yet');
  await s.after(10);
  assert.deepEqual(lineNextLooks(db, g).get(1), { at: s.looks()[0].again, reason: 'the job is loaded and runs in an hour' });
  assert.equal(s.looks()[0].reason, 'the job is loaded and runs in an hour');
  await s.after(70);
  await s.after(70);
  await s.after(70);
  assert.equal(lineNextLooks(db, g).has(1), false, 'three looks are the most: no time and no reason');
});
