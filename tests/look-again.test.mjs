// A ticket never waits to look again (src/look-again.mjs): it closes when its work merges, and the line's proof reads what is left.
// Live, 2026-12-23: a merged fix waited 720 minutes for "over 12 hours", and the proof's count started again after it. Before that
// (2026-12-22), a build that watched a job of about 10 hours closed with the part open and filed a copy of itself, so the looks moved
// into the ticket; now the proof reads it, and no part that still runs is filed or waited for.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { runJob } from '../src/runner.mjs';
import { workingRuns } from '../src/router.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { parseResult, CONTRACT } from '../adapters/agent/result.mjs';
import { LOOK, namesOwner, ownerQuestion } from '../src/look-again.mjs';
import { builtins } from '../src/steps.mjs';
import { missingOf } from '../src/build-findings.mjs';
import { time } from '../src/until.mjs';
import { releaseOldLookHolds, releaseOldLandingHolds } from '../src/step-fails.mjs';

const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/b.md' }] };
const LANES = [{ id: 'main', catchAll: true, slots: 1 }];
const RUNS = { result: 'Started the archive export on the job service and checked its first hour of output. Tests: export 6/6.', leftOut: [{ line: 1, part: 'the job still runs, about 10 hours in all', state: 'running' }] };
const idle = async () => { for (let i = 0; i < 20; i++) await new Promise(ok => setTimeout(ok, 5)); };
const lookWait = (reason, watches = { type: 'process', pid: process.pid }) => () => { throw Object.assign(new Error('agent waiting'), { kind: 'fatal', waiting: { on: [], condition: LOOK, lookIn: 90, reason, watches } }); };

// One work stream with one slot. W-1 watches the long job.
function world(answers) {
  let t = 1_000_000_000;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'O', source: 'local', title: 'The archive moves to the new store', body: 'Goal\n\n## Done when\n- The archive is in the new store', job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'W-1', parent: 'O', source: 'local', title: 'Export the archive and watch the job to its end', body: 'Run it.\n\n## Done when\n- The export job ends and its output is in the new store', job: 'build', intent: 'open', line: 1 });
  const s = { db, told: [], starts: 0, add: ms => (t += ms) };
  s.adapters = {
    tracker: local({ db }),
    agent: { run: async ({ instructions }) => {
      s.told.push(instructions.join('\n'));
      const a = answers[Math.min(s.starts++, answers.length - 1)];
      return typeof a === 'function' ? a() : { status: 'done', ...(typeof a === 'string' ? { result: a, met: [{ line: 1, evidence: 'read back' }] } : a) };
    } },
  };
  s.ctl = createController(db, { lanes: LANES, slots: 1, runbooks: { build: BUILD }, code: {}, adapters: s.adapters, policy: {} });
  s.turn = async () => { await s.ctl.tick(); await idle(); };
  s.filed = () => db.children('O').filter(x => x.id !== 'W-1');
  s.run = () => db.runsOf('W-1')[0];
  s.out = () => db.step(s.run().id, 'build/make')?.output;
  return s;
}

test('a build whose only open part is "the job still runs" ends done at once: no send-back, no wait, nothing filed', async () => {
  const s = world([RUNS]), { db } = s;
  await s.turn();
  assert.equal(s.starts, 1, 'not sent back');
  assert.equal(s.run().state, 'done');
  assert.deepEqual(s.filed(), [], 'no ticket is filed');
  assert.deepEqual(missingOf(db, 'W-1')?.missing ?? [], [], 'a part that still runs is no missing work for the review');
  assert.match(s.out().result, /Left to the line's proof: the job still runs, about 10 hours in all\./);
  assert.ok(db.entries('W-1', 'note').some(e => e.key.startsWith('left-to-proof:') && /the job still runs/.test(e.body.text)));
  assert.deepEqual(workingRuns(db), []);
});

test('a build that ends waiting with "look-again" ends its step done with its reason, and nothing waits', async () => {
  const s = world([lookWait('the export job runs until about 22:00')]), { db } = s;
  await s.turn();
  assert.equal(s.starts, 1, 'nothing is sent back');
  assert.equal(s.run().state, 'done');
  assert.equal(s.out().result, 'the export job runs until about 22:00');
  assert.deepEqual(db.ticket('W-1').blockers ?? [], [], 'nothing is linked');
  assert.deepEqual(s.filed(), []);
});

test('a look-again with no typed thing, a past time or an ended process ends done the same way: nothing is read or sent back', async () => {
  for (const watches of ['the export job', { type: 'time', at: 1 }, { type: 'process', pid: 2147483000 }]) {
    const s = world([lookWait('the export job runs', watches)]);
    await s.turn();
    assert.equal(s.starts, 1, JSON.stringify(watches));
    assert.equal(s.run().state, 'done', JSON.stringify(watches));
  }
});

test('a part of state own ends done too: the ticket closes and the line\'s proof reads it', async () => {
  const s = world([{ result: 'Checked the first half.', leftOut: [{ line: 1, part: 'the export job ends and its output is in the new store', state: 'own' }] }]);
  await s.turn();
  assert.equal(s.starts, 1);
  assert.equal(s.run().state, 'done');
  assert.deepEqual(s.filed(), []);
});

test('a part that is other work is stored for the review beside a part that still runs, and the ticket ends done', async () => {
  const s = world([{ result: 'Started the export.', leftOut: [{ line: 1, part: 'the size report page for the archive', state: 'new', repo: 'desk' }, { line: 1, part: 'the job still runs', state: 'running' }] }]), { db } = s;
  await s.turn();
  assert.equal(s.starts, 2, 'the new part is sent back once');
  assert.doesNotMatch(s.told[1], /look-again|lookIn/, 'the send-back asks for no wait');
  assert.deepEqual(s.filed(), []);
  assert.deepEqual(missingOf(db, 'W-1').missing.map(m => m.part), ['the size report page for the archive']);
  assert.equal(s.run().state, 'done');
});

// A build with commits: the run lands the work and ends. No look comes after the merge.
const SHIPS = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/b.md' },
  { id: 'land', kind: 'agent', index: '/b.md', session: 'make', when: 'github.unlanded' },
  { id: 'landed', kind: 'wait', until: 'github.pr.merged', onConflict: 'land' }] };
function shipping(answers, { commits = true, runbook = SHIPS } = {}) {
  let t = 1_000_000_000;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'L-1', source: 'local', title: 'The nightly job runs on its new code', body: '## Done when\n- The nightly job runs on the new code', job: 'build', intent: 'open', repo: 'app' });
  const s = { db, told: [], prs: [], ahead: commits, starts: 0, add: ms => (t += ms) };
  const hub = {
    changed: async () => s.ahead, findPr: async () => null, localHead: async () => (s.ahead ? 'work' : `h${s.prs.length}`),
    branchFacts: async () => ({ tip: null, prs: s.prs.map(p => ({ number: p.n, state: 'MERGED', head: p.head })) }),
    pr: async n => ({ state: 'merged', checks: { pending: [], failing: [], cancelled: [] }, branch: null, head: s.prs.find(x => x.n === n).head }),
  };
  const land = () => { s.prs.push({ n: 10 + s.prs.length, merged: true, head: `h${s.prs.length + 1}` }); s.ahead = false; return { status: 'done', result: 'landed', met: [{ line: 1, evidence: 'read back' }] }; };
  const adapters = { tracker: local({ db }), githubFor: () => hub,
    agent: { run: async ({ step, instructions }) => {
      if (step.id === 'land') return land();
      s.told.push(instructions.join('\n'));
      const a = answers[Math.min(s.starts++, answers.length - 1)];
      return typeof a === 'function' ? a(s) : { status: 'done', ...(typeof a === 'string' ? { result: a, met: [{ line: 1, evidence: 'read back' }] } : a) };
    } } };
  const { code, waits } = builtins(adapters);
  db.startRun({ id: 'L-1#1', ticket: 'L-1', job: 'build' });
  s.go = () => runJob(db, { run: 'L-1#1', runbook, ticket: db.ticket('L-1'), code, waits, adapters });
  return s;
}

test('a build with commits that asks to look again is landed and the run ends done: no look after the merge', async () => {
  const s = shipping([lookWait('the job moves to its new code once this change is merged')]), { db } = s;
  const res = await s.go();
  assert.equal(res.state, 'done');
  assert.equal(s.prs.length, 1, 'the pull request opened');
  assert.ok(s.prs[0].merged);
  assert.equal(s.starts, 1, 'the build step ran once');
  assert.equal(db.meta('look-after:L-1#1'), null, 'no look is kept for after the merge');
});

test('a build with commits that names only a running part is landed and ends done', async () => {
  const s = shipping([RUNS]);
  assert.equal((await s.go()).state, 'done');
  assert.equal(s.prs.length, 1);
  assert.equal(s.starts, 1);
});

// The contract of the engine update (src/until.mjs endOldHolds): a step left waiting to look again ends done at its resume, with the
// reason it waited for, and its agent never runs for it.
test('a step left waiting to look again ends done at its resume, with its reason, and the agent does not run', async () => {
  const s = shipping(['never asked'], { commits: false, runbook: BUILD }), { db } = s;
  db.setStep('L-1#1', 'build/make', 'waiting', { look: { n: 2, reason: 'the job still runs' }, thing: { type: 'process', machine: 'mac', pid: 4242, started: 'Sun Dec 27 10:00:00 2026' }, until: time(db.now() + 3600_000) });
  assert.equal((await s.go()).state, 'done');
  assert.equal(s.starts, 0, 'no agent ran');
  assert.deepEqual(db.step('L-1#1', 'build/make').output, { status: 'done', result: 'the job still runs' });
});

// A look that waited for time alone ends done by rule when its words name a machine, a file or a count: no question, one choice or more.
test('an old look that waited for time alone ends done with its reason and asks nothing', async () => {
  const s = shipping(['never asked'], { commits: false, runbook: BUILD }), { db } = s;
  db.setStep('L-1#1', 'build/make', 'waiting', { look: { n: 3, reason: 'needs a file and a key that are missing here' }, thing: { type: 'time', at: db.now() + 3600_000 }, until: time(db.now() + 3600_000) });
  const res = await s.go();
  assert.equal(res.state, 'done');
  assert.equal(s.starts, 0, 'no agent ran');
  assert.equal(db.openQuestion('L-1'), null, 'no question is open');
  assert.equal(db.step('L-1#1', 'build/make').output.result, 'needs a file and a key that are missing here');
});

// Only a wait whose words name a hand step of his (his yes, approval, sign-in) asks him.
test('an old look that waited for time but named his yes ends as one question to the owner', async () => {
  const s = shipping(['never asked'], { commits: false, runbook: BUILD }), { db } = s;
  db.setStep('L-1#1', 'build/make', 'waiting', { look: { n: 3, reason: 'needs the owner approval of the pictures' }, thing: { type: 'time', at: db.now() + 3600_000 }, until: time(db.now() + 3600_000) });
  const res = await s.go();
  assert.equal(res.state, 'waiting');
  assert.equal(s.starts, 0, 'no agent ran');
  const q = db.openQuestion('L-1');
  assert.ok(q, 'a question is open');
  assert.match(JSON.stringify(q), /approval of the pictures/);
  assert.ok(q.body.choices.length >= 2, 'a call has more than one choice');
});

// Live, 2026-12-28: "try again" to the time-wait question ended the run done in 2 seconds, and the work never ran.
async function askedTimeWait(reason) {
  const s = shipping(['The work is done now.'], { commits: false, runbook: BUILD }), { db } = s;
  db.setStep('L-1#1', 'build/make', 'waiting', { look: { n: 3, reason }, thing: { type: 'time', at: db.now() + 3600_000 }, until: time(db.now() + 3600_000) });
  await s.go();
  const q = db.openQuestion('L-1');
  assert.ok(q, 'a question is open');
  s.answer = (choice, text = '') => { db.addEntry({ ticket: 'L-1', kind: 'answer', round: q.round, key: `a:L-1:${q.round}`, body: { choice, text } }); };
  s.q = q;
  return s;
}

test('a free answer to the time-wait question sends the step back to the agent with his words, never done', async () => {
  const s = await askedTimeWait('needs the owner approval of the pictures'), { db } = s;
  s.answer('', 'try again');
  assert.equal((await s.go()).redo, 'make', 'the step goes to redo');
  assert.equal(s.starts, 0);
  await s.go();
  assert.equal(s.starts, 1, 'the agent ran again');
  assert.match(s.told[0], /try again/);
  assert.match(s.told[0], /Do not wait for time again/);
  assert.equal(db.step('L-1#1', 'build/make').output.result, 'The work is done now.');
});

test('the "Yes, go on" choice runs the agent again', async () => {
  const s = await askedTimeWait('needs the owner approval of the file'), { db } = s;
  s.answer('Yes, go on', 'the file is in the shared folder');
  await s.go(); await s.go();
  assert.equal(s.starts, 1);
  assert.match(s.told[0], /shared folder/);
  assert.notEqual(db.step('L-1#1', 'build/make').output.result, 'needs the owner approval of the file');
});

test('an old look that waited for an open ticket keeps waiting for that ticket', async () => {
  const s = shipping(['never asked'], { commits: false, runbook: BUILD }), { db } = s;
  db.upsertTicket({ id: 'B-1', source: 'local', title: 'The blocker', job: 'build', intent: 'open' });
  db.setStep('L-1#1', 'build/make', 'waiting', { look: { n: 1, reason: 'waits for the blocker' }, thing: { type: 'ticket', id: 'B-1' }, until: time(db.now() + 3600_000) });
  const res = await s.go();
  assert.equal(res.state, 'waiting');
  assert.deepEqual(db.step('L-1#1', 'build/make').output.until, { kind: 'ticket', ticket: 'B-1' });
  assert.equal(db.openQuestion('L-1'), null);
});

test('a step whose wait the engine ended at start ends done with a plain reason', async () => {
  const s = shipping(['never asked'], { commits: false, runbook: BUILD }), { db } = s;
  db.setStep('L-1#1', 'build/make', 'waiting', { ended: true, until: time(db.now()) });
  assert.equal((await s.go()).state, 'done');
  assert.equal(s.starts, 0);
  assert.equal(db.step('L-1#1', 'build/make').output.result, 'its wait ended: a ticket no longer waits');
});

test('the prompt says to end done with a part that still runs, and the RESULT line still parses an older look', () => {
  assert.match(CONTRACT, /When the only part left is that something still runs .*end done with it in "leftOut" as \{"part","state":"running"\}: never wait to look again/);
  assert.doesNotMatch(CONTRACT, /"lookIn"/);
  const r = parseResult('RESULT: {"status":"waiting","result":"the job runs","waitsFor":"look-again","lookIn":120}');
  assert.equal(r.waitsFor, LOOK);
});

test('the typed thing a look watches, and the background mark, come through the RESULT line', () => {
  const r = parseResult('RESULT: {"status":"waiting","result":"needs the release","waitsFor":"look-again","lookIn":60,"background":true,"watches":{"type":"release","tool":"outcome-factory"}}');
  assert.deepEqual(r.watches, { type: 'release', tool: 'outcome-factory' });
  assert.equal(r.background, true);
});

test('every field the agent adapter reads from a result that is not done is in the schema, so none is dropped', () => {
  const src = readFileSync(new URL('../adapters/agent/cli.mjs', import.meta.url), 'utf8');
  const line = src.split('\n').find(l => l.includes('new Error(`agent ${r.status}: ${r.result}`)'));
  const read = new Set([...line.matchAll(/\br\.(\w+)/g)].map(m => m[1]));
  const known = JSON.parse(readFileSync(new URL('../schemas/result.json', import.meta.url), 'utf8')).properties;
  assert.ok(read.has('watches'));
  assert.deepEqual([...read].filter(k => !(k in known)), []);
});

// Live, 2026-12-24: a run waited "for owner approval of the 10 remaining pictures" with a look in hours and no question was open.
const ownerWait = lookWait('owner approval of the 10 remaining pictures', { type: 'time', at: 1_000_000_000 + 4 * 3600_000 });

test('a look-again whose reason names the owner is sent back once, then opens a question on its card', async () => {
  const s = world([ownerWait, ownerWait]), { db } = s;
  await s.turn();
  assert.equal(s.starts, 2, 'sent back once');
  assert.match(s.told[1], /your reason says the owner must answer/);
  const q = db.openQuestion('W-1');
  assert.ok(q, 'a question is open');
  assert.match(q.body.text, /owner approval of the 10 remaining pictures/);
  assert.equal(db.waitingStep(s.run().id).output.asked, q.round);
});

// Live, 2026-12-25 (AST-3794): a reason that only cites a past ruling opened "Do you approve", cut before "ruled".
const RULED = 'OF_BENCHMARK_TOKEN is not set here, so no run can start; looking again in 5 minutes as the owner ruled';

test('a look-again that cites an owner ruling asks nothing: no send-back and no question, and the step ends done', async () => {
  const s = world([lookWait(RULED)]), { db } = s;
  await s.turn();
  assert.equal(s.starts, 1, 'not sent back');
  assert.ok(!db.openQuestion('W-1'), 'no question');
  assert.equal(s.run().state, 'done');
});

test('a wait for his answer still opens his question', () => {
  for (const r of ["waits for the owner's yes", 'the owner must approve', 'owner approval of the 10 remaining pictures', 'needs his call', 'waiting for the owner to decide']) assert.ok(namesOwner(r), r);
});

test('the reasons of the timed waits in the record that name the owner each get the right result', () => {
  const table = [
    [RULED, false],
    ['no token here; looking again as the owner said', false],
    ["by the owner's ruling of 2026-12-20, look again in 10 minutes", false],
    ['the owner decided to wait for the release', false],
    ['I am the owner', false],
    ['owner approval of the 10 remaining pictures', true],
    ["waits for the owner's yes", true],
    ['the owner must approve the pictures', true],
    ['the owner has to sign in', true],
  ];
  for (const [r, want] of table) assert.equal(namesOwner(r), want, r);
});

test('the question the engine writes never cuts a reason in the middle of a clause', () => {
  const long = 'the owner must approve the ten pictures of the new board, which are listed in the report and drawn at three sizes for each page of the site';
  const q = ownerQuestion(long, 'T-1');
  assert.ok(q.text.length <= 120);
  assert.ok(q.text === 'Do you approve: the owner must approve the ten pictures of the new board?' || !/^Do you approve/.test(q.text), q.text);
  assert.match(q.body, /three sizes for each page of the site/);
  assert.doesNotMatch(ownerQuestion('the owner must decide which path', 'T-1').text, /^Do you approve/);
});

// OSS-5909 (step build/make) was stopped by "invalid result: $.watches: expected object, got array" after every resend: the schema took
// only an object. A list passes the shape check, so an older prompt's answer never stops a step.
test('a look that lists what it watches passes the result shape check', () => {
  const one = parseResult('RESULT: {"status":"waiting","result":"the job runs","waitsFor":"look-again","lookIn":30,"watches":[{"type":"process","pid":4242}]}');
  assert.deepEqual(one.watches, [{ type: 'process', pid: 4242 }]);
  const two = parseResult('RESULT: {"status":"waiting","result":"two jobs run","waitsFor":"look-again","lookIn":30,"watches":[{"type":"process","pid":4242},{"type":"ticket","id":"X-1"}]}');
  assert.equal(two.watches.length, 2);
});

// OSS-5590 (step build/make) was stopped by "invalid result: $.steps: expected array, got string" after every resend: the contract tells
// the agent to give the string "none, <where the control is>" for a control outside the app window, but the schema took only a list.
test('a feature result whose steps are the string for a control outside the app passes the shape check', () => {
  const line = steps => `RESULT: {"status":"done","result":"made","prKind":"feature","title":"Pause from menu","note":"Pause the engine from the menu bar","picture":".github/notes/x.svg","steps":${JSON.stringify(steps)},"leftOut":[]}`;
  assert.equal(parseResult(line('none, the menu bar'), { build: true }).steps, 'none, the menu bar');
  assert.deepEqual(parseResult(line([{ target: '.a', text: 'Click' }]), { build: true }).steps, [{ target: '.a', text: 'Click' }]);
  assert.throws(() => parseResult(line(5), { build: true }), /invalid result: \$\.steps/);
});

// A run held on one of its steps, as an older engine left it.
function heldRun() {
  let t = 1_000_000_000;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'W-1', source: 'local', title: 'Export the archive', job: 'build', intent: 'open' });
  db.startRun({ id: 'W-1#1', ticket: 'W-1', job: 'build', lane: 'main', ttl: 60_000, runbook: BUILD });
  db.setStep('W-1#1', 'build/make', 'waiting', { until: time(t + 60_000) });
  assert.ok(db.moveRun('W-1#1', ['running'], 'waiting'));
  return { db, run: 'W-1#1', sid: 'build/make' };
}

test('a hold from the old look-again shape fault ends now, and other holds stay', () => {
  const { db, run, sid } = heldRun(), later = db.now() + 3600_000;
  const old = msg => db.setStep(run, sid, 'waiting', { failure: { error: msg }, holds: 6, until: { kind: 'time', at: later } });
  old('disk image is malformed');
  assert.equal(releaseOldLookHolds(db), 0);
  old('the agent waits to look again and names no typed thing it watches: it names no thing');
  assert.equal(releaseOldLookHolds(db), 1);
  assert.equal(db.waitingStep(run).output.until.at, db.now());
});

test('a landing held for a green pull request that would not merge is freed once, and other holds stay', () => {
  const { db, run, sid } = heldRun(), later = db.now() + 3600_000;
  const hold = msg => db.setStep(run, sid, 'waiting', { failure: { error: msg }, holds: 8, until: { kind: 'time', at: later } });
  hold('disk image is malformed');
  assert.equal(releaseOldLandingHolds(db), 0);
  hold('pull request 49 is open and not merged');
  assert.equal(releaseOldLandingHolds(db), 1);
  assert.equal(db.waitingStep(run).output.until.at, db.now());
  hold('pull request 49 is open and not merged');
  assert.equal(releaseOldLandingHolds(db), 0, 'a second hold of the same ticket stays');
});
