// Failed, late and unreadable proof is loud (src/proof-watch.mjs): a failed reading files a fix ticket under its line and restarts
// the count; a late line files one heal ticket for each line and source (shared across outcomes only by source or one failing look),
// opens it again while its gap stays open, and asks the owner once only after that; a Proof row or readings the engine cannot read go back once, then raise one
// alarm, and the line's mark stays as it was.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { proveLines, proofLooks, proofDue, proofFaults } from '../src/proof-watch.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { lookLine } from '../src/proof-look.mjs';
import { filed } from './fixtures/filed.mjs';

const DAY = 86_400_000, MIN = 60_000, T0 = Date.UTC(2026, 11, 1, 9);
const PROOF = 'Proof: Hold = 0; 3 days; Sambandh daily report; Clock daily 09:00; Why: the report is made once a day';
const body = (proof = PROOF) => `## Done when\n- Card cache matches Google [cache-matches]\n  ${proof}\n- Ship the parser`;

function world(proof) {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Cache goal', body: body(proof) });
  filed(db, 'G');
  const adapters = { tracker: local({ db }) };
  return { db, clock, adapters };
}
const fixes = db => db.children('G').filter(c => /^Fix:/.test(c.title));

test('a failed reading files one fix ticket under its line and restarts the count', async () => {
  const { db, clock, adapters } = world();
  db.addCheckIns('G', 1, [{ value: 0, made: T0 }, { value: 2, made: T0 + DAY }]);
  clock.now = T0 + DAY + 5 * MIN;
  await proveLines(db, 'G', adapters);
  const [fix] = fixes(db);
  assert.ok(fix, 'a fix ticket is filed');
  assert.equal(fix.line, 1, 'under the line that failed');
  assert.match(fix.title, /\[cache-matches\]/, 'its title carries the line key');
  assert.match(fix.body, /gave 2, not = 0/);
  assert.deepEqual(db.lines('G')[0].mark, { state: 'needs proof', count: 0, needed: 3, reason: '0 of 3 readings in a row', since: T0 + DAY + 5 * MIN, from: T0 + DAY });
  await proveLines(db, 'G', adapters);
  assert.equal(fixes(db).length, 1, 'the same failure files nothing more');
  assert.equal(db.lines('G')[0].mark.lock, 1, 'the fix ticket under the line locks its proof until it is done');
  closeFix(db, fix.id);
  db.addCheckIns('G', 1, [{ value: 0, made: T0 + 2 * DAY }]);
  clock.now = T0 + 2 * DAY + 5 * MIN;
  await proveLines(db, 'G', adapters);
  assert.equal(db.lines('G')[0].mark.count, 1, 'the count starts again after the reading that failed');
  assert.equal(db.lines('G')[0].mark.state, 'needs proof');
  db.addCheckIns('G', 1, [{ value: 3, made: T0 + 3 * DAY }]);
  clock.now = T0 + 3 * DAY + 5 * MIN;
  await proveLines(db, 'G', adapters);
  assert.equal(fixes(db).length, 2, 'a new failure files a new fix ticket');
});

const closeFix = (db, id) => db.upsertTicket({ id, source: db.ticket(id).source, intent: 'closed' });

test('a late line files one fix ticket for its gap and asks nothing', async () => {
  const { db, clock, adapters } = world();
  db.judgeLines('G', 'r1', [{ line: 1, state: 'wait', next: T0 + DAY + 30 * MIN, value: '0', method: 'daily report' }]);
  await proofLooks(db, adapters);
  clock.now = T0 + DAY + 31 * MIN;
  await proofLooks(db, adapters);
  assert.equal(db.lines('G')[0].mark.state, 'late', 'the line is marked late');
  const [fix, ...more] = fixes(db);
  assert.ok(fix, 'a fix ticket is filed');
  assert.equal(more.length, 0);
  assert.equal(fix.line, 1);
  assert.match(fix.body, /Find why no reading came and fix that/);
  assert.equal(db.entries('G', 'question').length, 0, 'the owner is asked nothing');
  for (const t of [T0 + 2 * DAY, T0 + 5 * DAY]) { clock.now = t; await proofLooks(db, adapters); }
  assert.equal(fixes(db).length, 1, 'the same gap files one ticket');
  assert.equal(db.entries('G', 'question').length, 0);
});

// Live, 2026-12-19: a line met by a review before its Proof row was written is never looked at again, so it cannot turn late.
test('a line already met never turns late, and files nothing', async () => {
  const { db, clock, adapters } = world();
  db.judgeLines('G', 'r1', [{ line: 1, state: 'met', value: 'matches' }, { line: 2, state: 'wait', next: T0 + 5 * DAY, value: 'no', method: 'read it' }]);
  for (const t of [T0 + DAY + 31 * MIN, T0 + 3 * DAY]) { clock.now = t; await proofLooks(db, adapters); }
  assert.notEqual(db.lines('G')[0].mark?.state, 'late');
  assert.equal(fixes(db).length, 0, 'no fix ticket is filed');
});

test('late lines that share a source file one fix ticket', async () => {
  const two = `## Done when\n- Card cache matches Google [cache-matches]\n  ${PROOF}\n- Cards stay fresh [fresh]\n  Proof: Hold < 2; 3 days; Sambandh daily report; Clock daily 09:00\n- Other report [other]\n  Proof: Hold = 0; 3 days; Other report; Clock daily 09:00`;
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Cache goal', body: two });
  const adapters = { tracker: local({ db }) };
  db.judgeLines('G', 'r1', [1, 2, 3].map(line => ({ line, state: 'wait', next: T0 + DAY + 30 * MIN, value: '0', method: 'daily report' })));
  await proofLooks(db, adapters);
  // The other source read once more at noon, so its gap begins 12 hours later: another cause.
  clock.now = T0 + DAY / 2;
  db.addCheckIns('G', 3, [{ value: 0, made: T0 + DAY / 2 }]);
  clock.now = T0 + DAY + 31 * MIN;
  await proofLooks(db, adapters);
  assert.equal(fixes(db).length, 1, 'the two lines of one source share one ticket');
  clock.now = T0 + DAY * 1.5 + 31 * MIN;
  await proofLooks(db, adapters);
  const filed = fixes(db);
  assert.equal(filed.length, 2, 'a source whose gap began hours later files its own ticket');
  const shared = filed.find(f => /Sambandh daily report/.test(f.title));
  assert.match(shared.body, /lines 1, 2 are late/);
  assert.equal(db.entries('G', 'question').length, 0);
});

test('twelve outcomes late together because their proof looks fail the same way file one fix ticket, and each line names it', async () => {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  const adapters = { tracker: local({ db }) };
  const ids = Array.from({ length: 12 }, (_, i) => `A${i + 1}`);
  for (const id of ids) {
    db.upsertTicket({ id, source: 's', job: 'review', intent: 'open', title: `Audit ${id}`, body: `## Done when\n- Round runs [round]\n  Proof: Happen = 1; 1 day; board list of ${id} round tickets; Clock daily 09:00` });
    db.judgeLines(id, 'r1', [{ line: 1, state: 'wait', next: T0 + DAY + 30 * MIN, value: '0', method: 'board list' }]);
  }
  await proofLooks(db, adapters);
  clock.now = T0 + DAY + 31 * MIN;
  // One failing step: every line's own proof look fails on the same fault.
  const agent = { look: async () => { throw new Error('agent stopped: the model is overloaded'); } };
  for (const id of ids) await lookLine(db, agent, id, db.lines(id)[0]);
  await proofLooks(db, adapters);
  const filed = ids.flatMap(id => db.children(id).filter(c => /^Fix:/.test(c.title)));
  assert.equal(filed.length, 1, 'one fix ticket for the one failing step');
  const [fix] = filed;
  for (const id of ids) {
    assert.equal(db.lines(id)[0].mark.state, 'late');
    assert.ok(db.entries(id, 'note').some(e => e.body.text.includes(`Line 1 is late`) && e.body.text.includes(`waits on ${fix.id}`)), `${id}'s line names the ticket it waits on`);
  }
  const told = db.entries(fix.id, 'finding').map(e => e.body.text).join('\n');
  for (const id of ids.slice(1)) assert.match(told, new RegExp(`${id} line 1 `), `the fix ticket lists ${id}`);
  assert.match(told, /failing proof look/);
  for (const t of [T0 + 2 * DAY, T0 + 3 * DAY]) { clock.now = t; await proofLooks(db, adapters); }
  assert.equal(ids.flatMap(id => db.children(id).filter(c => /^Fix:/.test(c.title))).length, 1, 'later ticks file nothing more');
});

test('a heal ticket that ended, then a look with still no reading, opens again twice, then asks the owner once', async () => {
  const { db, clock, adapters } = world();
  db.judgeLines('G', 'r1', [{ line: 1, state: 'wait', next: T0 + DAY + 30 * MIN, value: '0', method: 'daily report' }]);
  const questions = () => db.entries('G', 'question');
  await proofLooks(db, adapters);
  assert.equal(db.lines('G')[0].mark.since, T0, 'counting begins at the first look');
  assert.equal(proofDue(db), T0 + DAY + 30 * MIN + 1, 'the timer wakes when the line turns late');
  clock.now = T0 + DAY + 30 * MIN;
  await proofLooks(db, adapters);
  assert.equal(fixes(db).length, 0, 'within the grace time nothing is late');
  clock.now = T0 + DAY + 31 * MIN;
  await proofLooks(db, adapters);
  const [fix] = fixes(db);
  closeFix(db, fix.id);
  clock.now = T0 + DAY + 40 * MIN;
  await proofLooks(db, adapters);
  assert.equal(db.ticket(fix.id).stage, 'done', 'the heal ticket ended, but no look ran since: it stays done');
  for (const [i, t] of [50, 60].entries()) {
    clock.now = T0 + DAY + t * MIN;
    db.addEntry({ ticket: 'G', kind: 'note', key: `look:G:r${i + 2}`, body: { text: 'Watching line 1: next look at a later time.' } });
    await proofLooks(db, adapters);
    assert.notEqual(db.ticket(fix.id).stage, 'done', `a look after it brought no reading: the heal ticket opens again (${i + 1})`);
    assert.equal(questions().length, 0, 'and the owner is asked nothing');
    closeFix(db, fix.id);
    clock.now += 2 * MIN;
    await proofLooks(db, adapters);
  }
  clock.now = T0 + DAY + 80 * MIN;
  db.addEntry({ ticket: 'G', kind: 'note', key: 'look:G:r4', body: { text: 'Watching line 1: next look at a later time.' } });
  await proofLooks(db, adapters);
  assert.equal(questions().length, 1, 'opened twice and still no reading: the owner is asked');
  assert.match(questions()[0].body.text, /Line 1 of G is late/);
  assert.deepEqual(questions()[0].body.watch, [1]);
  for (const t of [T0 + 2 * DAY, T0 + 5 * DAY]) { clock.now = t; await proofLooks(db, adapters); }
  assert.equal(questions().length, 1, 'the same gap is asked once');
  assert.equal(fixes(db).length, 1, 'and files no second ticket');
  assert.equal(db.ticket('G').stage, 'ready', 'the late question holds no look');
  // A reading ends the gap: the question closes by itself, and the next gap opens the same heal ticket again.
  db.addCheckIns('G', 1, [{ value: 0, made: T0 + 5 * DAY }]);
  await proofLooks(db, adapters);
  assert.equal(db.openQuestion('G'), null, 'the reading closed the question');
  assert.equal(db.lines('G')[0].mark.state, 'needs proof');
  clock.now = T0 + 6 * DAY + 31 * MIN;
  await proofLooks(db, adapters);
  assert.equal(fixes(db).length, 1, 'a new gap files no new ticket');
  assert.notEqual(db.ticket(fix.id).stage, 'done', 'it opens the heal ticket again');
  assert.match(db.entries(fix.id, 'finding').map(e => e.body.text).join('\n'), /no reading since 2026-12-06 09:00/);
  assert.equal(questions().length, 1, 'and asks nothing yet');
});

test('a paused engine counts nothing late until one period after it resumed', async () => {
  const { db, clock, adapters } = world();
  db.judgeLines('G', 'r1', [{ line: 1, state: 'wait', next: T0 + DAY, value: '0', method: 'daily report' }]);
  await proofLooks(db, adapters);
  clock.now = T0 + 3 * DAY;
  await proofLooks(db, adapters, {}, T0 + 3 * DAY);
  assert.equal(db.entries('G', 'question').length, 0);
  assert.equal(proofDue(db, clock.now, T0 + 3 * DAY), T0 + 4 * DAY + 30 * MIN + 1);
});

const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: '/review.md' },
  { id: 'apply', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 1 }] };
const answer = readings => ({ status: 'done', result: 'line 1 holds so far', verdict: 'wait',
  lines: [{ line: 1, result: 'wait', next: 60, value: '0', method: 'daily report', ...(readings ? { readings } : {}) }, { line: 2, result: 'met', value: 'merged', evidence: 'e' }] });

function engine(proof, readings) {
  const w = world(proof);
  const said = [];
  w.adapters.agent = { run: () => { said.push(1); return answer(readings); } };
  const { code, waits } = builtins(w.adapters);
  const c = createController(w.db, { lanes: [{ id: 'l', catchAll: true, slots: 2 }], slots: 2, runbooks: { review: REVIEW }, code, waits, adapters: w.adapters });
  const pass = async () => { for (let i = 0; i < 6; i++) { await c.tick(); await c.settle(); } };
  return { ...w, said, pass, c };
}

test('an unreadable Proof row goes back once, then raises one fault, and leaves the line state unchanged', async () => {
  const { db, clock, said, pass, c } = engine('Proof: Keep = 0; 3 days; report; Clock daily 09:00');
  await pass();
  assert.equal(said.length, 2, 'the review ran, was sent back once, and ran again');
  const faults = db.alarms('G');
  assert.equal(faults.length, 1, 'one fault');
  assert.match(faults[0].text, /line 1's Proof row cannot be read: the kind "Keep"/);
  assert.equal(db.lines('G')[0].mark, null, 'the line is never marked');
  assert.equal(db.lines('G')[0].state, 'wait', 'the review still judged the line');
  clock.now += 2 * 60 * MIN;
  await pass();
  assert.equal(said.length, 3, 'the next look is not sent back again');
  assert.equal(db.alarms('G').length, 1);
  assert.equal(db.alarms('G')[0].count, 1, 'the fault is raised once');
  // The owner fixes the row: the fault clears and the line is marked.
  db.upsertTicket({ id: 'G', source: 's', body: body() });
  clock.now += 2 * 60 * MIN;
  await pass();
  assert.equal(db.alarms('G').filter(a => /Proof row cannot be read/.test(a.text)).length, 0, 'the row fault clears (the fake review still gives no readings, its own fault)');
  assert.equal(db.lines('G')[0].mark.state, 'needs proof');
  assert.ok(proofDue(db) != null && c.nextDue() <= proofDue(db) - db.now(), 'the engine timer wakes by the time the line turns late');
});

test('readings the engine cannot read go back once, then raise one fault; no sample is kept and the mark stays', async () => {
  const { db, said, pass } = engine(undefined, [{ value: 'zero', made: T0 }]);
  db.addCheckIns('G', 1, [{ value: 0, made: T0 - 60 * MIN }]);
  await proveLines(db, 'G', {});
  const mark = db.lines('G')[0].mark;
  assert.equal(mark.count, 1);
  await pass();
  assert.equal(said.length, 2);
  assert.equal(db.alarms('G').length, 1);
  assert.match(db.alarms('G')[0].text, /reading 1 is not \{"value":<a number>/);
  assert.equal(db.checkIns('G', 1).length, 1, 'no reading of the answer is kept');
  assert.deepEqual(db.lines('G')[0].mark, mark, 'the line state is unchanged');
});

test('a proof line answered with a result and no readings goes back once, then raises one fault', async () => {
  const { db, said, pass } = engine();
  await pass();
  assert.equal(said.length, 2, 'the review ran, was sent back once, and ran again');
  assert.equal(db.alarms('G').length, 1);
  assert.match(db.alarms('G')[0].text, /line 1 has a Proof row but gives no "readings"/);
  assert.equal(db.checkIns('G', 1).length, 0);
});

test('the shape faults of readings', () => {
  const lines = [{ line: 1, key: 'a', proof: { kind: 'Hold' } }, { line: 2, key: null, proof: null }, { line: 3, key: 'c', proof: { reason: 'the source is empty' } }];
  const of = (line, readings) => proofFaults({ lines: [{ line, result: 'met', readings }] }, lines, 'G').map(f => f.text);
  assert.deepEqual(of(1, [{ value: 0, made: T0 }, { value: 1, made: '2026-12-01T09:00:00Z' }, { unread: true }]), ["line 3's Proof row cannot be read: the source is empty"]);
  assert.match(of(1, '0')[1], /not a list/);
  assert.match(of(1, [{ value: 0 }])[1], /reading 1 is not/);
  assert.match(of(1, [{ value: 0, made: T0 }, { value: '0', made: T0 }])[1], /reading 2 is not/);
  assert.match(of(2, [{ value: 0, made: T0 }])[1], /line 2 has "readings", but it has no Proof row/);
  assert.match(of(1, undefined)[1], /line 1 has a Proof row but gives no "readings"/);
  assert.match(of(1, [])[1], /line 1 has a Proof row but gives no "readings"/);
  assert.equal(of(3, undefined).length, 1, 'a row that cannot be read asks for no readings');
  assert.match(proofFaults({}, lines, 'G')[0].key, /^prooffault:G:c:row:/);
});

test('a line waits for its After lines: no fix ticket and no late until they are done, then readings count from there', async () => {
  const { db, clock, adapters } = world();
  const two = '## Done when\n- Site and app shown [site-and-app]\n  Proof: Happen >= 1 mockup set; 14 days; board ticket; Event shown\n'
    + '- Site and app ship [site-and-app-2]\n  Proof: Hold = 1 new brand live; 3 days; live home page; Clock daily 09:00\n  After: site-and-app';
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Brand goal', body: two });
  db.addCheckIns('G', 2, [{ value: 0, made: T0 }, { value: 1, made: T0 + DAY }, { value: 0, made: T0 + 2 * DAY }]);
  clock.now = T0 + 5 * DAY;
  await proveLines(db, 'G', adapters);
  assert.equal(fixes(db).length, 0, 'a line that waits files no fix ticket');
  const m = db.lines('G')[1].mark;
  assert.equal(m.state, 'needs proof');
  assert.deepEqual(m.waits, [1]);
  assert.match(m.reason, /waits for line 1 to be done/);
  assert.equal(proofDue(db), null, 'a waiting line sets no late timer');
  db.addCheckIns('G', 1, [{ value: 1, made: T0 + 5 * DAY }]);
  await proveLines(db, 'G', adapters);
  assert.equal(db.lines('G')[0].mark.state, 'met');
  const after = db.lines('G')[1].mark;
  assert.equal(after.waits, undefined, 'it waits no more');
  assert.equal(after.from, T0 + 2 * DAY, 'readings made while it waited never count');
  assert.equal(after.since, T0 + 5 * DAY, 'its count begins when it stops waiting');
  assert.equal(fixes(db).length, 0);
});
