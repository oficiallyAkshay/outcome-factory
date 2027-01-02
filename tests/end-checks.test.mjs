// The end checks of a step (src/end-checks.mjs): each entry of the one ordered list, on its own, and the walk of the list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.mjs';
import { END_CHECKS, walkEndChecks, GO, back, fail, end } from '../src/end-checks.mjs';
import { parseResult } from '../adapters/agent/result.mjs';

const entry = name => { const f = END_CHECKS.find(x => x.name === name); assert.ok(f, `no end check ${name}`); return f; };
const PUSH = { id: 'push', kind: 'code', run: 'github.push' };

function mk(over = {}) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'test', title: 'Make the page load', body: 'Goal\n\n## Done when\n- The page loads', job: 'build', intent: 'open', repo: 'app' });
  db.startRun({ id: 'r1', ticket: 'T-1', job: 'build' });
  const step = { id: 'make', kind: 'agent', index: 'i.md' };
  const sent = [], asked = [];
  const c = {
    db, run: 'r1', sid: 'build/make', at: 'r1:build/make', step, runbook: { id: 'build', steps: [step, PUSH] }, ticket: db.ticket('T-1'),
    adapters: {}, rules: {}, cap: 100_000, out: { status: 'done', result: 'built' }, live: db.ticket('T-1'), since: db.entrySeq(), heldKey: 'pick-pictures:r1:build/make',
    refuse: (key, text) => (sent.includes(key) ? false : (sent.push(key), true)), dirOf: async () => null, held: () => null,
    askPicks: async (found, out, shots) => (asked.push({ found, out, shots }), { state: 'waiting', asked: 1 }),
    capOutput: o => o,
    found: [], shots: [], cut: [], before: null, withdrawn: new Set(), carry: false, required: false, untouched: false,
    ...over,
  };
  return { c, db, sent, asked };
}

test('the list holds each end check once, in its order', () => {
  assert.deepEqual(END_CHECKS.map(f => f.name), ['news', 'proof', 'notMerged', 'noChangeCommits', 'noPictureFiles', 'noRunFolderFiles', 'drawnKept', 'drawnStale', 'drawnTaken', 'reviewedAll', 'drawnReal', 'drawnOnly', 'briefWhole', 'areaKept', 'requirementsKept', 'liveDoing', 'seenRead', 'seenBuild', 'readFindings', 'cutFinding', 'designFinding', 'noChange', 'heldList', 'auditOpen',
    'gateFailBack', 'gateAgree', 'gateOwner', 'requiredAsk', 'requiredEnd', 'gateNoFindings', 'noFindingsNote', 'undoneBack', 'undoneKeep',
    'filePlan', 'filingOwed', 'capOut', 'noPickFindings', 'pickedOnce', 'auditWhole', 'auditPosthog', 'auditRanked', 'questionShape', 'pickPictures', 'askPick', 'findingsBack', 'buildFindings']);
});

test('the walk: a send-back made runs the agent again, one already made goes on or fails, and fail and end stop the walk', async () => {
  const { c } = mk();
  const seen = [];
  const at = name => c2 => (seen.push(name), GO);
  assert.deepEqual(await walkEndChecks(c, [at('a'), () => back('k', 'words'), at('b')]), { again: true });
  assert.deepEqual(seen, ['a']);
  assert.deepEqual(await walkEndChecks(c, [() => back('k', 'words'), at('b')]), { done: true });
  const err = new Error('no');
  assert.deepEqual(await walkEndChecks(c, [() => back('k', 'words', { otherwise: err }), at('c')]), { fail: err });
  assert.deepEqual(await walkEndChecks(c, [() => fail(err), at('d')]), { fail: err });
  assert.deepEqual(await walkEndChecks(c, [() => end({ state: 'waiting' }), at('e')]), { end: { state: 'waiting' } });
  let ran = 0;
  assert.deepEqual(await walkEndChecks(c, [() => back('new', 'words', { sent: () => ran++ })]), { again: true });
  assert.equal(ran, 1);
  assert.deepEqual(seen, ['a', 'b']);
});

test('news: a ticket text that changed while the step ran sends it back with the new text', async () => {
  const { c, db } = mk();
  db.upsertTicket({ id: 'T-1', source: 'test', title: 'Make the page load fast' });
  const a = await entry('news')(c);
  assert.match(a.back.key, /^news:r1:build\/make:/);
  assert.match(a.back.text, /The ticket text changed while you worked/);
  assert.deepEqual(await entry('news')(mk().c), GO);
});

test('news: a send-back for pictures made earlier is carried in the text-change instruction', async () => {
  const { c, db } = mk();
  db.upsertTicket({ id: 'T-1', source: 'test', title: 'Make the page load fast' });
  db.addEntry({ ticket: 'T-1', kind: 'instruction', key: 'seen-build:r1:build/make', body: { text: 'Send the whole RESULT line again with "images": [...]' } });
  const a = await entry('news')(c);
  assert.match(a.back.text, /The ticket text changed while you worked/);
  assert.match(a.back.text, /still stands: Send the whole RESULT line again with "images"/);
});

test('proof: a proof the step gave is kept on the ticket', () => {
  const { c, db } = mk({ out: { status: 'done', proof: { sessionId: 's1', ok: true } } });
  assert.deepEqual(entry('proof')(c), GO);
  assert.equal(db.entries('T-1', 'proof').length, 1);
});

test('notMerged: a ticket whose job is a merge goes back while its pull request is open, then fails', async () => {
  const { c, db } = mk({ adapters: { github: { merged: async () => false } } });
  db.upsertTicket({ id: 'T-1', source: 'test', title: 'Take the fix to merge', body: 'See acme/app#7' });
  const a = await entry('notMerged')(c);
  assert.equal(a.back.key, 'not-merged:r1:build/make');
  assert.match(a.back.otherwise.message, /acme\/app#7 is not merged/);
  assert.deepEqual(await entry('notMerged')(mk().c), GO);
});

test('seenRead: a build whose changed files draw nothing is not asked for screenshots', async () => {
  const { c } = mk({ adapters: { github: { changedFiles: async () => ['README.md'] } } });
  assert.deepEqual(await entry('seenRead')(c), GO);
  assert.equal(c.seen, null);
});

test('seenRead: a design run is asked for screenshots of the built app from its build, never before', async () => {
  const design = JSON.parse(readFileSync(new URL('../template/runbooks/design.json', import.meta.url), 'utf8'));
  const seenAt = async id => {
    const { c } = mk({ runbook: design, step: design.steps.find(s => s.id === id), adapters: { github: { changedFiles: async () => ['web/page.html'] } } });
    await entry('seenRead')(c);
    return c.seen;
  };
  for (const id of ['brief', 'draw', 'review', 'final', 'ask']) assert.equal(await seenAt(id), null, id);
  assert.ok((await seenAt('build'))?.lacks.length, 'the build still owes them');
});

test('seenBuild: a seen change without its screenshots is sent back each time, the last a fresh try, then fails', () => {
  const { c, db } = mk({ seen: { lacks: ['screenshots'], gave: false, ask: { ask: true, files: ['page.html'] } } });
  const a = entry('seenBuild')(c);
  assert.equal(a.back.key, 'seen-build:r1:build/make');
  assert.equal(a.back.extra, undefined);
  assert.match(a.back.otherwise.message, /without its pictures/);
  assert.equal(a.back.otherwise.shape, undefined);
  db.addEntry({ ticket: 'T-1', kind: 'instruction', key: a.back.key, body: { text: a.back.text } });
  assert.equal(entry('seenBuild')(c).back.key, 'seen-build:r1:build/make:2');
  db.addEntry({ ticket: 'T-1', kind: 'instruction', key: 'seen-build:r1:build/make:2', body: { text: 'x' } });
  const last = entry('seenBuild')(c).back;
  assert.equal(last.key, 'seen-build:r1:build/make:3');
  assert.deepEqual(last.extra, { session: '' });
  assert.match(last.text, /change no code/);
  assert.deepEqual(entry('seenBuild')(mk({ seen: { lacks: ['screenshots'], gave: true, ask: {} } }).c), GO);
});

test('readFindings: the findings are read from the answer, with nothing held before', async () => {
  const { c } = mk({ out: { status: 'done', result: 'r', findings: [{ key: 'slow-page', title: 'The page is slow', problem: 'It takes 9 seconds.' }] } });
  assert.deepEqual(await entry('readFindings')(c), GO);
  assert.equal(c.found.length, 1);
  assert.deepEqual(c.cut, []);
  assert.equal(c.before, null);
});

test('cutFinding: a finding cut mid sentence goes back', async () => {
  const cut = { key: 'cut', title: 'A cut one', text: 'It stops' };
  const a = await entry('cutFinding')(mk({ found: [cut], cut: [cut] }).c);
  assert.equal(a.back.key, 'cut-findings:r1:build/make');
  assert.deepEqual(await entry('cutFinding')(mk().c), GO);
});

test('noChange: an answer of no change on a branch with its own commits goes on to the push with the newest commit', async () => {
  const github = { changed: async () => true, tip: async ({ branch }) => (branch ? 'abc1234def' : null) };
  const { c } = mk({ out: { status: 'done', noChange: true, result: 'r' }, adapters: { github } });
  assert.deepEqual(await entry('noChangeCommits')(c), GO);
  assert.equal('noChange' in c.out, false);
  assert.equal(c.out.commit, 'abc1234def');
  assert.equal(c.untouched, false);
  assert.equal(c.out.result, 'r');
});

test('noChange: an answer of no change on a branch with no commit of its own ends with no push, as before', async () => {
  const still = mk({ out: { status: 'done', noChange: true, result: 'r' }, adapters: { github: { changed: async () => false } } }).c;
  assert.deepEqual(await entry('noChange')(still), GO);
  assert.equal(still.untouched, true);
  assert.equal('noChange' in still.out, false);
  assert.equal('commit' in still.out, false);
});

test('noChange: the checks after it judge the commits of the earlier try (a drawn file asks for its pictures)', async () => {
  const github = { changed: async () => true, tip: async () => 'abc1234def', changedFiles: async () => ['page.html'] };
  const { c } = mk({ out: { status: 'done', noChange: true, result: 'r' }, adapters: { github } });
  await entry('noChangeCommits')(c);
  await entry('seenRead')(c);
  assert.deepEqual(c.seen.ask.files, ['page.html']);
});

test('heldList: a held list the new answer does not stand for is asked as it was held', async () => {
  const held = { found: [{ key: 'k', title: 'K' }], out: { status: 'done', result: 'r' }, shots: [], goesOn: false };
  const { c, asked } = mk({ before: held });
  const a = await entry('heldList')(c);
  assert.deepEqual(a, { end: { state: 'waiting', asked: 1 } });
  assert.equal(asked[0].found[0].key, 'k');
  const goes = mk({ before: { ...held, goesOn: true } }).c;
  assert.deepEqual(await entry('heldList')(goes), GO);
  assert.equal(goes.carry, true);
});

test('gateFailBack: a failed gate with no findings list goes back for the list', () => {
  assert.equal(entry('gateFailBack')(mk({ out: { status: 'done', gate: 'fail' } }).c).back.key, 'gate-fail:r1:build/make');
  assert.deepEqual(entry('gateFailBack')(mk({ out: { status: 'done', gate: 'pass' } }).c), GO);
});

test('gateFailBack: a redo of the run opens the gate-fail send-back again, so the redo is sent back, not stopped', async () => {
  const { c, db } = mk({ out: { status: 'done', gate: 'fail' } });
  assert.deepEqual(await walkEndChecks(c, [entry('gateFailBack')]), { again: true });
  db.addEntry({ ticket: 'T-1', kind: 'instruction', key: 'redo:r1:build/merged:1', body: { text: 'The checks failed' } });
  assert.equal(entry('gateFailBack')(c).back.key, 'gate-fail:r1:build/make:redo1');
  assert.deepEqual(await walkEndChecks(c, [entry('gateFailBack')]), { again: true });
});

test('gateAgree: a failed gate with an empty findings list goes back', () => {
  assert.equal(entry('gateAgree')(mk({ out: { status: 'done', gate: 'fail', findings: [] } }).c).back.key, 'gate-agree:r1:build/make');
  assert.deepEqual(entry('gateAgree')(mk({ out: { status: 'done', gate: 'fail', findings: [], leftOut: ['x'] } }).c), GO);
});

test('gateOwner: findings of a failed gate that do not say whose call each is go back', () => {
  const a = entry('gateOwner')(mk({ out: { status: 'done', gate: 'fail' }, found: [{ key: 'k' }, { key: 'j', needsOwner: false }] }).c);
  assert.equal(a.back.key, 'gate-owner:r1:build/make');
  assert.match(a.back.text, /k/);
});

test('requiredAsk: an audit that gives no findings field goes back for it', async () => {
  const { c } = mk();
  c.runbook = { id: 'audit', steps: [c.step] };
  c.adapters = { tracker: { roles: async () => ['audit-pick'] } };
  const a = await entry('requiredAsk')(c);
  assert.equal(c.required, 'must');
  assert.equal(a.back.key, 'findings-field:r1:build/make');
});

test('requiredEnd: an audit with nothing to ask and no plain "no findings" fails', () => {
  const a = entry('requiredEnd')(mk({ required: 'must' }).c);
  assert.match(a.fail.message, /no question for the owner/);
  assert.equal(a.fail.faultCause, 'audit-no-findings');
  assert.deepEqual(entry('requiredEnd')(mk({ required: 'must', out: { status: 'done', findings: [] } }).c), GO);
  const should = mk({ required: 'should' });
  assert.deepEqual(entry('requiredEnd')(should.c), GO);
  assert.equal(should.c.required, false);
  assert.equal(should.db.entries('T-1', 'note').length, 1);
});

test('gateNoFindings: a failed gate that names no finding fails the step', () => {
  assert.equal(entry('gateNoFindings')(mk({ out: { status: 'done', gate: 'fail' } }).c).fail.shape, true);
  assert.deepEqual(entry('gateNoFindings')(mk({ out: { status: 'done', gate: 'fail', findings: [] } }).c), GO);
});

test('gateNoFindings: a failed gate whose open work is in leftOut goes on to the undone check, in a redo too', () => {
  const out = { status: 'done', gate: 'fail', leftOut: [{ part: 'carry on with the merge', state: 'own' }] };
  assert.deepEqual(entry('gateNoFindings')(mk({ out }).c), GO);
  assert.equal(entry('gateNoFindings')(mk({ out: { status: 'done', gate: 'fail', leftOut: [] } }).c).fail.shape, true);
});

test('noFindingsNote: a plain "no findings" is noted', () => {
  const { c, db } = mk({ required: 'must', out: { status: 'done', findings: [], result: 'Nothing wrong.' } });
  assert.deepEqual(entry('noFindingsNote')(c), GO);
  assert.match(db.entries('T-1', 'note')[0].body.text, /^No findings\. Nothing wrong\./);
});

const underOutcome = db => { db.upsertTicket({ id: 'O-1', source: 'test', title: 'Outcome', body: '## Done when\n- It works', job: 'review', intent: 'open' }); db.upsertTicket({ id: 'T-1', source: 'test', parent: 'O-1' }); };
test('undoneBack: a design run is asked to finish the open parts of its ticket from its build, never before', async () => {
  const design = JSON.parse(readFileSync(new URL('../template/runbooks/design.json', import.meta.url), 'utf8'));
  const got = async id => {
    const { c, db } = mk({ runbook: design, step: design.steps.find(s => s.id === id), out: { status: 'done', result: 'ok', leftOut: [{ part: 'The load test', state: 'new' }] } });
    db.upsertTicket({ id: 'T-1', source: 'test', title: 'T' });
    return entry('undoneBack')(c);
  };
  for (const id of ['brief', 'draw', 'review', 'final']) assert.deepEqual(await got(id), GO, id);
  assert.match((await got('build')).back.key, /^undone:/);
});

test('undoneBack: a new part of the Done when goes back once to finish it', async () => {
  const { c, db } = mk({ out: { status: 'done', result: 'r', leftOut: [{ part: 'the second settings page', line: 1, state: 'new', repo: 'app' }] } });
  underOutcome(db);
  const a = await entry('undoneBack')(c);
  assert.equal(a.back.key, 'undone:r1:build/make');
  assert.deepEqual(c.undone.parts.map(e => e.part), ['the second settings page']);
});

test('undoneBack: a redo of the run opens the send-back again, so the redo\'s own undone part is sent back, not stopped', async () => {
  const out = { status: 'done', result: 'r', leftOut: [{ part: 'the second settings page', line: 1, state: 'new', repo: 'app' }] };
  const { c, db } = mk({ out });
  const walk = x => walkEndChecks(x, [entry('undoneBack')]);
  assert.deepEqual(await walk(c), { again: true });
  assert.deepEqual(await walk(c), { done: true }, 'the same round is sent back once');
  db.addEntry({ ticket: 'T-1', kind: 'instruction', key: 'redo:r1:build/merged:1', body: { text: 'The pull request conflicts with main' } });
  assert.deepEqual(await walk(c), { again: true }, 'after a redo the send-back is given again');
  assert.equal((await entry('undoneBack')(c)).back.key, 'undone:r1:build/make:redo1');
});

test('undoneBack: a part that still runs, or that is the ticket\'s own, is never sent back', async () => {
  const { c, db } = mk({ out: { status: 'done', result: 'r', leftOut: [{ part: 'the deploy still runs', line: 1, state: 'running' }, { part: 'the page loads live', line: 1, state: 'own' }] } });
  underOutcome(db);
  assert.deepEqual(await entry('undoneBack')(c), GO);
  assert.deepEqual(c.undone.runs, ['the deploy still runs']);
  assert.deepEqual(c.undone.own, ['the page loads live']);
});

test('undoneKeep: a part that only says something still runs ends the step done, left to the line\'s proof', async () => {
  const { c, db } = mk();
  c.undone = { self: c.ticket, runs: ['the deploy still runs'], own: [], parts: [] };
  assert.deepEqual(await entry('undoneKeep')(c), GO);
  assert.match(c.out.result, /Left to the line's proof: the deploy still runs\./);
  assert.match(db.entries('T-1', 'note').find(e => e.key.startsWith('left-to-proof:')).body.text, /the deploy still runs/);
  assert.equal(c.out.lookAfter, undefined, 'no look is kept for after the merge');
});

test('capOut: the answer is cut to its cap, and an untouched branch is marked no change', async () => {
  let capped = 0;
  const { c } = mk({ untouched: true, capOutput: o => (capped++, o) });
  assert.deepEqual(await entry('capOut')(c), GO);
  assert.equal(capped, 1);
  assert.equal(c.out.noChange, true);
});

test('pickedOnce: a ticket that is no owner review has no earlier pick', () => {
  const { c } = mk({ found: [{ key: 'k', title: 'K' }] });
  assert.deepEqual(entry('pickedOnce')(c), GO);
  assert.equal(c.had, null);
});

test('pickPictures: an audit\'s findings are the owner\'s to pick', async () => {
  const { c } = mk({ found: [{ key: 'slow-page', title: 'The page is slow', text: 'It takes 9 seconds.' }] });
  c.runbook = { id: 'audit', steps: [c.step] };
  c.adapters = { tracker: { roles: async () => ['audit-pick'] } };
  const a = await entry('pickPictures')(c);
  assert.equal(c.pick, true);
  assert.ok(a === GO || a.back?.key === c.heldKey);
  const none = mk().c;
  assert.deepEqual(await entry('pickPictures')(none), GO);
  assert.equal(none.pick, false);
});

test('askPick: a pick asks the owner and the step waits', async () => {
  const { c, asked } = mk({ pick: true, found: [{ key: 'k' }] });
  assert.deepEqual(await entry('askPick')(c), { end: { state: 'waiting', asked: 1 } });
  assert.equal(asked.length, 1);
  assert.deepEqual(await entry('askPick')(mk({ pick: false }).c), GO);
});

test('buildFindings: findings of a passed gate that are nobody\'s call stay in the answer and file nothing', async () => {
  const { c } = mk({ found: [{ key: 'k', title: 'K', needsOwner: false }], out: { status: 'done', gate: 'pass' } });
  assert.deepEqual(await entry('buildFindings')(c), GO);
  assert.deepEqual(c.out, { status: 'done', gate: 'pass' });
});

// A ticket that owes tickets after the owner's yes cannot close before they are filed (replays the case: the owner approved, the
// build ended done saying the tickets come later, and gave no plan).
function owing(out) {
  const m = mk({ out: { status: 'done', result: 'Build tickets for lines 2 to 4 are filed after his ruling', noChange: true, ...out } });
  m.db.upsertTicket({ id: 'G-1', source: 'test', title: 'The goal', body: '## Done when\n- Line one\n- Line two\n- Line three', job: 'review', intent: 'open' });
  m.db.upsertTicket({ id: 'T-1', source: 'test', title: 'Rule on the design', body: 'Goal\n\n## Done when\n- The owner rules on the design\n- After his ruling it files the build tickets for the next lines', job: 'build', intent: 'open', parent: 'G-1', line: 1 });
  m.c.ticket = m.db.ticket('T-1');
  return m;
}

test('filingOwed: a done result that says the tickets come later, with no plan, goes back once', async () => {
  const { c } = owing({});
  const a = await entry('filingOwed')(c);
  assert.equal(a.back.key, 'filing-owed:r1:build/make');
  assert.match(a.back.text, /owes tickets/);
});

test('filingOwed: the same result a second time raises one alarm naming the goal and its lines, and the step fails', async () => {
  const { c, db } = owing({});
  db.addEntry({ ticket: 'T-1', kind: 'instruction', key: 'filing-owed:r1:build/make', body: { text: 'x' } });
  const a = await entry('filingOwed')(c);
  assert.ok(a.fail);
  const al = db.alarms().filter(x => x.key === 'filing-owed:T-1');
  assert.equal(al.length, 1);
  assert.match(al[0].text, /goal G-1/);
});

test('filingOwed: a redo of the run opens the send-back once more and raises no alarm', async () => {
  const { c, db } = owing({});
  db.addEntry({ ticket: 'T-1', kind: 'instruction', key: 'filing-owed:r1:build/make', body: { text: 'x' } });
  db.addEntry({ ticket: 'T-1', kind: 'instruction', key: 'redo:r1:1', body: { text: 'y' } });
  const a = await entry('filingOwed')(c);
  assert.equal(a.back.key, 'filing-owed:r1:build/make:redo1');
  assert.equal(db.alarms().filter(x => x.key === 'filing-owed:T-1').length, 0);
});

test('filingOwed: a result with a filing receipt closes as before', async () => {
  const { c } = owing({ filingReceipt: ['G-2'] });
  assert.deepEqual(await entry('filingOwed')(c), GO);
});

test('filingOwed: a ticket whose Done when owes no filing is left alone', async () => {
  const { c } = mk({ out: { status: 'done', result: 'built' } });
  assert.deepEqual(await entry('filingOwed')(c), GO);
});

test('filingOwed: an alarm-fix ticket whose text says the engine files no other ticket owes no filing', async () => {
  const { c } = mk({ out: { status: 'done', result: 'fixed' } });
  c.db.upsertTicket({ id: 'T-9', source: 'test', title: 'Fix the recurring alarm x', body: 'Goal\n\n## Done when\n- The engine files no other ticket for filing-owed while this one is open\n- The alarm stops being raised', job: 'build', intent: 'open' });
  c.ticket = c.db.ticket('T-9');
  assert.deepEqual(await entry('filingOwed')(c), GO);
});

test('filingOwed: a goal with no line left without a ticket owes nothing, whatever the ticket says', async () => {
  const { c, db } = owing({});
  db.upsertTicket({ id: 'T-2', source: 'test', title: 'Line two', body: 'x', job: 'build', intent: 'open', parent: 'G-1', line: 2 });
  db.upsertTicket({ id: 'T-3', source: 'test', title: 'Line three', body: 'x', job: 'build', intent: 'open', parent: 'G-1', line: 3 });
  assert.deepEqual(await entry('filingOwed')(c), GO);
});

test('filingOwed: a line that asks for a test of the filing code is no promise to file (the lines of OSS-5714 and OSS-5862)', async () => {
  const { owesFiling } = await import('../src/filing-check.mjs');
  for (const line of ['An answer the engine decides still files the ticket after its ruling, with a test', 'A test shows that the ruling still files the build tickets']) {
    assert.equal(owesFiling({ body: `Goal\n\n## Done when\n- ${line}` }), false, line);
  }
  assert.equal(owesFiling({ body: 'Goal\n\n## Done when\n- After his ruling it files the build tickets for the next lines' }), true);
});

test('unservedGoals: an open goal with a line no ticket serves is named once with its line; a line no ticket builds is left out', async () => {
  const { unservedGoals, unservedPass } = await import('../src/filing-check.mjs');
  const { db } = owing({});
  db.upsertTicket({ id: 'G-1', source: 'test', title: 'The goal', body: '## Done when\n- Line one\n- Line two\n- Line three\n  No ticket builds this line', job: 'review', intent: 'open' });
  const opts = { open: t => t.id === 'G-1', asked: () => false };
  const got = unservedGoals(db, opts);
  assert.equal(got.length, 1);
  assert.deepEqual(got[0].lines.map(l => l.line), [2]);
  assert.ok(!got[0].lines.some(l => /three/i.test(l.text)));
  unservedPass(db, opts); unservedPass(db, opts);
  assert.equal(db.alarms().filter(a => a.key === 'unserved:G-1').length, 1);
});

test('unservedPass: a filing-owed alarm stands while its ticket owes filing, and clears once the ticket owes none', async () => {
  const { unservedPass } = await import('../src/filing-check.mjs');
  const { db } = owing({});
  const opts = { open: () => false, asked: () => false };
  db.alarm({ key: 'filing-owed:T-1', ticket: 'T-1', text: 'T-1 ended done with tickets owed and none filed.' });
  unservedPass(db, opts);
  assert.ok(db.alarms().some(a => a.key === 'filing-owed:T-1'));
  db.upsertTicket({ id: 'T-1', source: 'test', title: 'Rule on the design', body: 'Goal\n\n## Done when\n- The engine files no other ticket while this one is open', job: 'build', intent: 'open', parent: 'G-1', line: 1 });
  unservedPass(db, opts);
  assert.ok(!db.alarms().some(a => a.key === 'filing-owed:T-1'));
  db.alarm({ key: 'filing-owed:GONE-1', ticket: 'GONE-1', text: 'x' });
  unservedPass(db, opts);
  assert.ok(!db.alarms().some(a => a.key === 'filing-owed:GONE-1'));
});

// A read-only build of a ticket ruled no pick files its findings itself (src/end-checks.mjs noPickFindings).
const RULED_AUDIT = 'Run the audit of the sample repository.\n\nThe owner gets no pick for this audit: fix every finding.';
const ruledRun = (over = {}, body = RULED_AUDIT) => {
  const m = mk({ readOnly: true, found: [{ key: 'a', title: 'A' }, { key: 'b', title: 'B' }, { key: 'c', title: 'C' }], out: { status: 'done', result: 'Three things.' }, ...over });
  m.db.upsertTicket({ id: 'T-1', source: 'test', title: 'Sample Audit (round)', body, job: 'build', intent: 'open', repo: 'app' });
  m.c.ticket = m.db.ticket('T-1');
  return m;
};
const walkPick = c => walkEndChecks(c, [entry('noPickFindings'), entry('pickPictures'), entry('askPick'), entry('buildFindings')]);

test('noPickFindings: three ordinary findings of a ruled read-only build ask nothing and go back to be filed, then fail', async () => {
  const { c, asked } = ruledRun();
  assert.deepEqual(await walkPick(c), { again: true });
  const second = await walkPick(c);
  assert.match(second.fail.message, /unfiled: a, b, c/);
  assert.equal(asked.length, 0);
});

test('noPickFindings: a filed plan lets the run end with no question', async () => {
  const { c, asked } = ruledRun({ out: { status: 'done', result: 'Filed.', filingReceipt: ['T-9'] } });
  assert.deepEqual(await walkPick(c), { done: true });
  assert.equal(asked.length, 0);
  assert.equal(c.out.noChange, true);
});

test('noPickFindings: only a finding that needs the owner is kept to be asked on its own', async () => {
  const { c, asked } = ruledRun({ found: [{ key: 'a', title: 'A', needsOwner: false }, { key: 'b', title: 'B', needsOwner: true }], out: { status: 'done', result: 'Filed.', filingReceipt: ['T-9'] } });
  assert.deepEqual(await entry('noPickFindings')(c), GO);
  assert.deepEqual(c.found.map(f => f.key), ['b']);
  assert.deepEqual(await entry('pickPictures')(c), GO);
  assert.equal(c.pick, false);
  assert.equal(asked.length, 0);
});

test('noPickFindings: a read-only build with no such ruling still asks its pick', async () => {
  const { c } = ruledRun({}, 'Run the audit of the sample repository.');
  assert.deepEqual(await entry('noPickFindings')(c), GO);
  assert.equal(c.found.length, 3);
  await entry('pickPictures')(c);
  assert.equal(c.pick, true);
});

test('noPickFindings: a ruled ticket with the role audit-pick asks as before', async () => {
  const { c } = ruledRun();
  c.adapters = { tracker: { roles: async () => ['audit-pick'] } };
  assert.deepEqual(await entry('noPickFindings')(c), GO);
  assert.equal(c.found.length, 3);
  await entry('pickPictures')(c);
  assert.equal(c.pick, true);
});

test('undoneKeep: an entry that names a filed ticket files nothing', async () => {
  const { c } = mk({ out: { status: 'done', result: 'r', leftOut: [{ part: 'the peak footprint of the tool as root', line: 1, state: 'new', repo: 'app', ticket: 'T-9' }] } });
  await entry('undoneBack')(c);
  assert.deepEqual(c.undone.parts, []);
  assert.deepEqual(await entry('undoneKeep')(c), GO);
});

const WHOLE = { skill: 'skills/site-audit@pinned', parts: [{ part: 'live site', ran: 'loaded 12 pages' }, { part: 'printed pages', ran: 'printed 4' }] };
const auditRun = out => { const m = mk({ out: { status: 'done', ...out } }); m.c.runbook = { id: 'audit', steps: [m.c.step] }; return m; };

test('auditWhole: an audit result with a part not run and no machine reason is sent back', async () => {
  const { c } = auditRun({ ...WHOLE, parts: [...WHOLE.parts, { part: 'native screens', notRun: true }] });
  const a = await entry('auditWhole')(c);
  assert.match(a.back.text, /part "native screens" was not run/);
  assert.match((await entry('auditWhole')(auditRun({ skill: WHOLE.skill }).c)).back.text, /"parts"/);
});

test('auditWhole: an audit result that names no copy of its skill is sent back', async () => {
  const a = await entry('auditWhole')(auditRun({ parts: WHOLE.parts }).c);
  assert.match(a.back.text, /copy of the skill/);
});

test('auditWhole: a part only another machine can run goes back to end blocked with the need', async () => {
  const a = await entry('auditWhole')(auditRun({ ...WHOLE, parts: [{ part: 'native screens', notRun: true, lacks: 'desktop-app' }] }).c);
  assert.match(a.back.text, /native screens/);
  assert.match(a.back.text, /blocked/);
});

test('auditWhole: a done PostHog audit with a valid record passes though a part lacks a browser', async () => {
  const posthog = { repo: 'acme/engine', from: '2026-12-01T00:00:00Z', to: '2026-12-08T00:00:00Z', complete: true, reports: 0, installs: 0, bad: 0, tickets: [], fixes: [] };
  const parts = [{ part: 'read PostHog', ran: 'read it' }, { part: 'look at the product', notRun: true, lacks: 'signed-in-browser' }];
  assert.deepEqual(await entry('auditWhole')(auditRun({ ...WHOLE, parts, posthog }).c), GO);
  assert.match((await entry('auditWhole')(auditRun({ ...WHOLE, parts, posthog: { ...posthog, reports: -1 } }).c)).back.text, /blocked/);
});

test('auditWhole: the review step of an audit ticket owes no skill and no parts (repeated-shape fault)', async () => {
  const m = auditRun({});
  m.c.runbook = { id: 'review', steps: [m.c.step] };
  m.c.db.tickets = () => [{ id: m.c.ticket.id, title: 'Audit round', parent: 'P' }, { id: 'P', title: 'Parent: Sample is audited on a schedule' }];
  assert.deepEqual(await entry('auditWhole')(m.c), GO);
});

test('auditWhole: the step that only lands an audit ticket\'s work owes no skill and no parts (repeated-shape fault)', async () => {
  const m = mk({ out: { status: 'done', result: 'merged' } });
  m.c.runbook = { id: 'build', steps: [m.c.step] };
  m.c.step = { ...m.c.step, id: 'land', when: 'github.unlanded', session: 'make' };
  m.c.outputs = {};
  m.c.db.tickets = () => [{ id: m.c.ticket.id, title: 'Audit round', parent: 'P' }, { id: 'P', title: 'Parent: Sample is audited on a schedule' }];
  assert.deepEqual(await entry('auditWhole')(m.c), GO);
  m.c.step = { ...m.c.step, when: undefined };
  assert.match((await entry('auditWhole')(m.c)).back.text, /copy of the skill/);
});

test('auditWhole: a build ticket whose title says its audit findings are fixed owes no skill and no parts (repeated-shape fault)', async () => {
  const m = mk({ out: { status: 'done' } });
  m.c.runbook = { id: 'build', steps: [m.c.step] };
  m.c.db.tickets = () => [{ id: m.c.ticket.id, title: 'Audit round findings fixed', parent: 'P' }, { id: 'P', title: 'Parent: Sample is audited on a schedule' }];
  assert.deepEqual(await entry('auditWhole')(m.c), GO);
});

test('auditWhole: a full result ends the audit, and a build ticket is left alone', async () => {
  assert.deepEqual(await entry('auditWhole')(auditRun(WHOLE).c), GO);
  assert.deepEqual(await entry('auditWhole')(mk({ out: { status: 'done' } }).c), GO);
});

test('auditWhole: the skill and parts of a RESULT line reach the check, so a full audit result ends the step (repeated-shape fault)', async () => {
  const line = `RESULT: ${JSON.stringify({ status: 'done', result: 'audited', skill: WHOLE.skill, parts: WHOLE.parts, findings: [], leftOut: [] })}`;
  const out = parseResult(line, { build: true });
  assert.equal(out.skill, WHOLE.skill);
  assert.deepEqual(out.parts, WHOLE.parts);
  assert.deepEqual(await entry('auditWhole')(auditRun(out).c), GO);
});

test('auditWhole: a ticket filed from findings (title ends in a findings line key) owes no skill and no parts (repeated-shape fault)', async () => {
  const m = mk({ out: { status: 'done', result: 'r' } });
  m.c.runbook = { id: 'build', steps: [m.c.step] };
  m.c.db.tickets = () => [{ id: m.c.ticket.id, title: 'Audit round repeated-shape [sample-findings]', parent: 'P' }, { id: 'P', title: 'Parent: Sample is audited on a schedule' }];
  assert.deepEqual(await entry('auditWhole')(m.c), GO);
});

test('auditWhole: a findings ticket whose title key is escaped or followed by another key owes no skill and no parts (repeated-shape fault)', async () => {
  for (const title of ['Audit round repeated-shape \\[sample-findings\\]', 'Audit round repeated-shape [sample-findings] [other-key]']) {
    const m = mk({ out: { status: 'done', result: 'r' } });
    m.c.runbook = { id: 'build', steps: [m.c.step] };
    m.c.db.tickets = () => [{ id: m.c.ticket.id, title, parent: 'P' }, { id: 'P', title: 'Parent: Sample is audited on a schedule' }];
    assert.deepEqual(await entry('auditWhole')(m.c), GO, title);
  }
});

test('auditWhole: a result that ships a change under an audit-looking title owes no skill and no parts (repeated-shape fault)', async () => {
  const m = auditRun({ prKind: 'fix', faultTest: { file: 'tests/x.test.mjs', name: 'x' } });
  assert.deepEqual(await entry('auditWhole')(m.c), GO);
  assert.ok((await entry('auditWhole')(auditRun({}).c)).back, 'a read-only audit result still owes both fields');
});

// A part an audit left open stays open (src/end-checks.mjs auditOpen).
const auditTry = (db, base, n, out) => {
  const { c } = mk({ db, runbook: { id: 'audit', steps: [base.step] }, step: base.step, at: `r1:build/make:${n}`, out: { status: 'done', ...out } });
  return c;
};
const names = c => c.out.leftOut.map(e => e.part);

test('auditOpen: parts left open at 4:09 stay open when the 4:14 try gives an empty leftOut and a failed gate', () => {
  const { c: base, db } = mk();
  const first = auditTry(db, base, 1, { gate: 'fail', result: 'The full pipeline, the skeptic pass and the editor lane did not run.', leftOut: [{ part: 'the skeptic pass', state: 'own' }, { part: 'the editor lane', state: 'own' }] });
  assert.equal(entry('auditOpen')(first), GO);
  const second = auditTry(db, base, 2, { gate: 'fail', result: 'This was run by hand. Not the scripted pipeline.', leftOut: [] });
  entry('auditOpen')(second);
  assert.deepEqual(names(second).sort(), ['the editor lane', 'the skeptic pass', "the full process of the audit's skill"].sort());
  assert.equal(second.out.gate, 'fail');
});

test('auditOpen: a resend of a filing plan keeps the earlier failed gate', () => {
  const { c: base, db } = mk();
  entry('auditOpen')(auditTry(db, base, 1, { gate: 'fail', result: 'done', leftOut: [{ part: 'the editor lane', state: 'own' }] }));
  const resend = auditTry(db, base, 2, { gate: 'pass', result: 'Corrected the filing plan.', leftOut: [], filing: { tickets: [] } });
  entry('auditOpen')(resend);
  assert.equal(resend.out.gate, 'fail');
  assert.deepEqual(names(resend), ['the editor lane']);
});

test('auditOpen: a later result that names the part and what was run closes it', () => {
  const { c: base, db } = mk();
  entry('auditOpen')(auditTry(db, base, 1, { gate: 'fail', result: 'done', leftOut: [{ part: 'the editor lane', state: 'own' }] }));
  const later = auditTry(db, base, 2, { gate: 'pass', result: 'ran it', leftOut: [], parts: [{ part: 'The editor lane', ran: 'ran the lane, 14 edits read back' }] });
  entry('auditOpen')(later);
  assert.equal(later.out.gate, 'pass');
  assert.deepEqual(later.out.leftOut, []);
  const after = auditTry(db, base, 3, { gate: 'pass', result: 'again', leftOut: [] });
  entry('auditOpen')(after);
  assert.equal(after.out.gate, 'pass');
});
