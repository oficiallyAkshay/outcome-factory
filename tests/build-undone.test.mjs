// A build whose `leftOut` list names part of its Done when as open files nothing (src/build-findings.mjs undoneEntries, recordMissing): it
// goes back once to finish it, and a part it still names is stored on its ticket for the review of its outcome. A ticket under no
// open outcome has no review, so it stays open for the part. The engine reads the list and never the prose of the result.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob, executeRun } from '../src/runner.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { undoneEntries, sameLine, missingOf, reviewed } from '../src/build-findings.mjs';
import { cliAgent, RESULT_RESENDS } from '../adapters/agent/cli.mjs';
import { parseResult, isShapeFault } from '../adapters/agent/result.mjs';
import { LOOK_BACK } from '../src/look-again.mjs';
import { diagnose } from '../src/diagnose.mjs';

const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'report', kind: 'code', run: 'report' }] };
// The done comments as the builds wrote them (their result text), word for word.
const WALK_TEXT = 'Merged main into the branch and fixed the one conflict in the calendar\'s server code, keeping both sides (Pool pictures and the exporter\'s last run). One phone browser test expected slot times; updated it to the posting times that main\'s change #99 shows. Pushed; PR 90 is mergeable with no conflicts. Tests: slots 18/18, schedule-page 14/14, exports 8/8, schedule-browser 13/13, phone 21/21, insights 19/19, editor-browser 13/13, phone-browser 2/2, editor 21/21, pictures-browser 2/2. Fails first line: phone-browser \'the phone page at 390 by 844 on Instagram and TikTok\' expected \'Thu Dec 17, 7:00 PM\', got \'Posted Thu Dec 17, 7:12 PM\' (stale test, fixed). Learning pass: nothing kept. Not done in this run: the findings page, the second reviewer\'s walk and the full design review on every screen.';
const POOL_TEXT = 'Built 5 of 6 parts. (1) Add to pool alone and in bulk: Accept and schedule with a Next slot line; a pool post can take the next open slot from the editor or the Schedule pool. (2) The slot menu\'s Edit opens the editor. (3) The phone queue, post insight and Account list show the exported picture. (4) A quote post is named as a reel (style Typing) in the slot menu, phone card and editor song note. (5) The Next post / Last post strip is removed. Main merged in (7 conflicts resolved). Not built: OSS-3452 (merged in by comment): exporter progress, Export now and preview badges. It is too large, and the shadcn migration OSS-3453 rebuilds those screens; it needs its own ticket after OSS-3453. Live-desk checks wait for the deploy. Tests: editor 22/22, slots 18/18, phone 21/21, page 4/4, insights 19/19, schedule-page 14/14, kit 15/15, sketch-match 4/4, schedule-browser (slot Edit) 2/2, editor-browser (Add to pool, quote song) 3/3, phone-browser 4/4, posted-browser 5/5, pictures-browser 2/2. Fails first: not ok 1 - at 1440 px: Add to pool takes no slot, alone and in bulk; the pool list shows the posts and a drag schedules one: timed out waiting for the Schedule in next open slot button. Learning pass: no lesson (every event already covered by the runbooks).';

const WALK = { result: WALK_TEXT, leftOut: [{ part: "the findings page, the second reviewer's walk and the full design review on every screen", state: 'new', repo: 'desk' }] };
const POOL = { result: POOL_TEXT, leftOut: [{ part: 'exporter progress, Export now and preview badges', state: 'new', repo: 'desk' }] };

function setup(results) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O-1', source: 'test', title: 'The desk works end to end', body: 'Goal\n\n## Done when\n- The desk runs end to end\n- The phone queue posts', job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'B-1', source: 'test', title: 'Find and fix every fault on the desk', parent: 'O-1', job: 'build', intent: 'open', repo: 'desk', line: 2 });
  let n = 0;
  const adapters = { agent: { run: async () => { const r = results[Math.min(n++, results.length - 1)]; return typeof r === 'string' ? { status: 'done', result: r } : { status: 'done', ...r }; } }, tracker: local({ db }) };
  const go = id => { db.startRun({ id, ticket: 'B-1', job: 'build' }); return runJob(db, { run: id, runbook: BUILD, ticket: db.ticket('B-1'), adapters, code: { report: () => 'reported' } }); };
  const filed = () => db.children('O-1').filter(t => t.id !== 'B-1');
  return { db, go, filed, calls: () => n, left: () => missingOf(db, 'B-1').missing };
}

for (const [name, result] of [['the desk walk', WALK], ['the pool and phone queue', POOL]]) {
  test(`${name}: a done result whose leftOut names an undone part goes back once, then the part is stored for the review and no ticket is filed`, async () => {
    const { db, go, filed, calls, left } = setup([result]);
    const res = await go('B-1#1');
    assert.equal(res.state, 'done', res.error);
    assert.equal(calls(), 2, 'sent back once to finish it');
    assert.match(db.entries('B-1', 'instruction')[0].body.text, /Finish them now.*no ticket is filed for it/);
    assert.deepEqual(filed(), [], 'a build files nothing');
    assert.deepEqual(left(), result.leftOut, 'the record holds the part, its state and its repository');
    assert.match(db.runSteps('B-1#1')[0].output.result, /Not finished, reported to the review of O-1: /);
    // A later run that leaves nothing takes the part off the record.
    const again = setup([result, result, 'Built the rest.']);
    await again.go('B-1#1'); await again.go('B-1#2');
    assert.deepEqual(again.left(), []);
  });
}

test('a ticket under no open outcome has no review: its missing part keeps it open and files nothing', async () => {
  for (const change of [db => db.upsertTicket({ id: 'B-1', source: 'test', parent: null }), db => db.upsertTicket({ id: 'O-1', source: 'test', intent: 'closed' })]) {
    const { db, go, filed, left, calls } = setup([POOL]);
    change(db);
    const res = await go('B-1#1');
    assert.equal(res.state, 'waiting', 'it stays open and looks again');
    assert.equal(calls(), 2);
    assert.match(db.entries('B-1', 'instruction')[0].body.text, /under no open outcome, so no review reads what it leaves open/);
    assert.deepEqual(left(), []);
    assert.deepEqual(filed(), []);
  }
});

test('a missing part names a repository of the engine: a GitHub name takes its key, an unknown name the repository of the build', async () => {
  const { missingPart } = await import('../src/build-findings.mjs');
  const known = { repos: ['engine', 'app'], repoInfo: { engine: { github: 'someone/factory' }, app: { github: 'someone/app' } }, own: 'app' };
  assert.equal(missingPart({ part: 'the rest', state: 'new', repo: 'factory' }, known).repo, 'engine');
  assert.equal(missingPart({ part: 'the rest', state: 'new', repo: 'ghost' }, known).repo, 'app');
});

test('the card of a ticket an earlier engine filed for a part left undone says when its source stopped', async () => {
  const { explainer } = await import('../src/router.mjs'), { layoutOf } = await import('../src/lanes.mjs');
  const { db } = setup([]);
  db.upsertTicket({ id: 'B-2', source: 'test', title: 'Build what B-1 left undone: the badge', parent: 'O-1', job: 'build', intent: 'open', repo: 'desk', line: 2, blockers: ['B-1'] });
  db.startRun({ id: 'B-1#1', ticket: 'B-1', job: 'build' }); db.moveRun('B-1#1', ['running'], 'failed'); db.refreshStage('B-1');
  assert.match(explainer(db, layoutOf([{ id: 'all', catchAll: true, slots: 1 }]))(db.ticket('B-2')), /B-1 \(stopped\): B-1 stopped without being done, so this ticket does not start by itself/);
});

test('a build that carries on and builds the part closes with nothing filed', async () => {
  const { go, filed, calls } = setup([WALK, 'Built the findings page, the second reviewer\'s walk and the full design review. Tests: 12/12.']);
  assert.equal((await go('B-1#1')).state, 'done');
  assert.equal(calls(), 2);
  assert.equal(filed().length, 0);
});

const RUN = [{ part: 'the export job still runs', state: 'running' }];
const part = (p, state = 'new', repo = 'desk') => ({ part: p, state, ...(repo && { repo }) });

test('undone entries are read from the leftOut list only; a held or empty one is none, and the prose is never read', () => {
  assert.deepEqual(undoneEntries({ status: 'done', ...WALK }).map(e => e.part), WALK.leftOut.map(e => e.part));
  assert.deepEqual(undoneEntries({ status: 'done', result: 'Built it.', leftOut: [] }), []);
  assert.deepEqual(undoneEntries({ status: 'done', result: 'Built it.', leftOut: [{ part: 'the badge', ticket: 'OSS-12', state: 'new', repo: 'desk' }] }), [], 'a part an open ticket holds');
  assert.deepEqual(undoneEntries({ status: 'done', result: 'Built every part. Tests: 4/4.' }), []);
  assert.deepEqual(undoneEntries({ status: 'blocked', leftOut: [part('the badge')] }), []);
  assert.deepEqual(undoneEntries({ status: 'done', result: WALK_TEXT }), [], 'prose that says a part is not built files nothing');
});

// The four decisions come from the fields. Each case gives words that say the opposite of the fields; the fields are followed.
test('words that say the opposite of the fields decide none of the four things', async () => {
  // 1. Is a part left: the list says nothing is left; the words say a part is not done.
  assert.deepEqual(undoneEntries({ status: 'done', result: 'The live load is not done and a part is not built yet.', leftOut: [] }), []);
  // 2. Does it still run: state new, though the words say it still runs. It is recorded, and nothing waits.
  // 3. Is it the ticket's own: state new, words that echo the Done when. It is recorded, and nothing waits.
  // 4. Which repository: the part names a ticket of another repository; the repo field decides.
  const { db, go, left } = setup([{ result: 'Everything is done and nothing still runs.', leftOut: [
    part('the archive export still runs on the job service'),
    part('the desk runs end to end for the phone queue posts'),
    part('the badge that T-7 shows', 'new', 'phone')] }]);
  db.upsertTicket({ id: 'T-7', source: 'test', title: 'The desk page', parent: 'O-1', job: 'build', intent: 'closed', repo: 'desk', line: 1 });
  const res = await go('B-1#1');
  assert.equal(res.state, 'done', res.error);
  assert.deepEqual(left().map(m => [m.state, m.repo]), [['new', 'desk'], ['new', 'desk'], ['new', 'phone']], 'the fields, never the ticket id in the words');
  // The opposite way: state running with words that say it is done, state own with words that say it is new work.
  const s2 = setup([{ result: 'The job ended and the page is new work.', leftOut: [{ part: 'the export job has ended', state: 'running' }, { part: 'a brand new page for another team', state: 'own' }] }]);
  const r2 = await s2.go('B-1#1');
  assert.equal(r2.state, 'waiting', 'running and own wait and look again');
  assert.equal(s2.filed().length, 0);
});

test('the send-back for running and own parts names the state; a new part that equals the title or a Done-when line is not filed', async () => {
  assert.match(LOOK_BACK(['the job'], ['the page']), /something still runs/);
  const t = { title: 'Find and fix every fault on the desk', body: '## Done when\n- The desk runs end to end.\n- The phone queue posts' };
  assert.ok(sameLine(t, 'the desk runs end to end'));
  assert.ok(sameLine(t, 'Find and fix every fault on the desk.'));
  assert.ok(!sameLine(t, 'the desk runs end to end, and more'));
  const { go, filed } = setup([{ result: 'Built.', leftOut: [part('Find and fix every fault on the desk.')] }]);
  const res = await go('B-1#1');
  assert.equal(res.state, 'waiting', 'it waits and looks again');
  assert.equal(filed().length, 0, 'a ticket never files itself');
});

test('an empty list closes, whatever the words of the result say', async () => {
  const { go, filed, calls } = setup([{ result: 'Not done: the live load is not done and the job still runs. Nothing was built.', leftOut: [] }]);
  const res = await go('B-1#1');
  assert.equal(res.state, 'done', res.error);
  assert.equal(calls(), 1, 'no send-back');
  assert.equal(filed().length, 0);
});

// The fields absent or wrong: the answer goes back to the agent with the shape named, and after RESULT_RESENDS returns the step fails
// with the code result-field.
const said = result => `${JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' })}\n${JSON.stringify({ type: 'result', subtype: 'success', result, session_id: 's1', total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 } })}\n`;
const line = o => `RESULT: ${JSON.stringify({ status: 'done', result: 'ok', ...o })}`;
const GOOD = line({ leftOut: [] });
const PUSHING = { id: 'build', steps: [{ id: 'make', kind: 'agent' }, { id: 'push', kind: 'code', run: 'github.push' }] };
const drive = replies => {
  const calls = [];
  const a = cliAgent({ run: async (cmd, args, opts) => { calls.push({ args, input: opts.input }); return said(replies[Math.min(calls.length - 1, replies.length - 1)]); } });
  return { calls, run: () => a.run({ step: { id: 'make' }, runbook: PUSHING, ticket: { id: 'T-1', title: 't' }, outputs: {} }) };
};

for (const [what, bad, named] of [
  ['the list (is a part left)', line({}), /\$\.leftOut: required/],
  ['the list as plain texts (an older shape)', line({ leftOut: ['the page'] }), /expected object, got string/],
  ['the state of a part (does it still run, is it the ticket\'s own)', line({ leftOut: [{ part: 'the page' }] }), /\$\.leftOut\[0\]\.state: required/],
  ['the state of the wrong type', line({ leftOut: [{ part: 'the page', state: 3 }] }), /state/],
  ['the repo of a new part (which repository)', line({ leftOut: [{ part: 'the page', state: 'new' }] }), /\$\.leftOut\[0\]\.repo: required when state is "new"/],
  ['the repo of the wrong type', line({ leftOut: [{ part: 'the page', state: 'new', repo: 7 }] }), /repo/],
]) {
  test(`${what} absent goes back with the shape named, and the resent line is the result`, async () => {
    const { calls, run } = drive([bad, GOOD]);
    const r = await run();
    assert.deepEqual(r.leftOut, []);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].args.slice(-2), ['--resume', 's1']);
    assert.match(calls[1].input, named);
  });
  test(`${what} still absent after ${RESULT_RESENDS} returns fails the step with result-field`, async () => {
    const { calls, run } = drive([bad]);
    await assert.rejects(run(), e => e.shape === true && e.kind === 'fatal' && isShapeFault(e.message));
    assert.equal(calls.length, 1 + RESULT_RESENDS);
    const db = open(':memory:');
    const d = diagnose(db, { ticket: 'T-1', run: 'T-1#1', sid: 'build/make', error: (await run().catch(e => e)).message, kind: 'fatal', shape: true });
    assert.equal(d.kind, 'result-field');
    assert.equal(d.where, 'engine');
  });
}

test('result-field is in the cause code list with engine true and place none', async () => {
  const codes = JSON.parse((await import('node:fs')).readFileSync(new URL('../src/fault-codes.json', import.meta.url), 'utf8'));
  assert.equal(codes.codes['result-field'].engine, true);
  assert.equal(codes.codes['result-field'].place, 'none');
});

test('a review keeps its entries as part, ticket and plan, and a done with another kind of step needs no list', () => {
  assert.doesNotThrow(() => parseResult(line({ verdict: 'more', leftOut: [{ part: 'the page', plan: 1 }, { part: 'x', ticket: 'T-7' }] }), { build: true }));
  assert.doesNotThrow(() => parseResult(line({}), { build: false }));
  assert.throws(() => parseResult(line({}), { build: true }), /invalid result: \$\.leftOut/);
  assert.doesNotThrow(() => parseResult(line({ leftOut: RUN, findings: [] }), { build: true }));
});

// Which tickets a review reads: only one whose parent has a review of its own and is open.
test('a build under a parent with no review of its own keeps its missing part as its own', async () => {
  const { db, go, left } = setup([POOL]);
  db.upsertTicket({ id: 'O-1', source: 'test', job: 'build', repo: 'desk' });
  assert.equal(reviewed(db, db.ticket('B-1')), false);
  assert.equal((await go('B-1#1')).state, 'waiting');
  assert.deepEqual(left(), []);
});

test('a failed gate on a ticket no review reads goes back once, and its finding then keeps the ticket open', async () => {
  const bad = { result: 'Checked.', gate: 'fail', leftOut: [], findings: [{ key: 'slow', title: 'The list is slow', problem: 'It takes 4 s.', evidence: 'timed', needsOwner: false }] };
  for (const change of [{ id: 'B-1', source: 'test', parent: null }, { id: 'O-1', source: 'test', intent: 'closed' }]) {
    const { db, go, calls, filed } = setup([bad]);
    db.upsertTicket(change);
    assert.equal((await go('B-1#1')).state, 'waiting');
    assert.equal(calls(), 2, 'sent back once to fix it');
    assert.match(db.entries('B-1', 'instruction')[0].body.text, /no review reads what it leaves open: "The list is slow"/);
    assert.deepEqual(filed(), []);
  }
  const fixed = setup([bad, { result: 'Fixed.', gate: 'pass', leftOut: [], findings: [] }]);
  fixed.db.upsertTicket({ id: 'B-1', source: 'test', parent: null });
  assert.equal((await fixed.go('B-1#1')).state, 'done');
});

test('the same part open at 5 looks in a row is a stuck ticket: one alarm, no question; another part starts the count again', async () => {
  const world = said => {
    const db = open(':memory:');
    let n = 0;
    db.upsertTicket({ id: 'B', source: 'test', title: 'Build the export', job: 'build', intent: 'open', repo: 'desk' });
    db.startRun({ id: 'B#1', ticket: 'B', job: 'build' });
    const engine = { runbooks: { build: BUILD }, code: { report: () => 'reported' }, adapters: { agent: { run: async () => ({ status: 'done', result: 'x', leftOut: [part(said(n++))] }) }, tracker: local({ db }) } };
    const look = async () => {
      const w = db.waitingStep('B#1');
      if (w) { db.setStep('B#1', w.id, 'waiting', { ...w.output, until: { ...w.output.until, at: 0 } }); db.moveRun('B#1', ['waiting'], 'running'); }
      return executeRun(db, 'B#1', engine);
    };
    return { db, look, calls: () => n };
  };
  const s = world(() => 'the export');
  for (let i = 0; i < 6; i++) await s.look();
  assert.equal(s.calls(), 7);
  assert.equal(s.db.entries('B', 'note').filter(e => e.key.startsWith('looks-again:')).length, 5);
  assert.equal(s.db.entries('B', 'question').length, 0);
  assert.equal(s.db.alarms().filter(a => a.ticket === 'B').length, 1);
  assert.match(s.db.alarms().find(a => a.ticket === 'B').text, /looked again 5 times and the same part is still open/);
  const moving = world(n => `the export, part ${n}`);
  for (let i = 0; i < 9; i++) await moving.look();
  assert.deepEqual(moving.db.alarms(), []);
});
