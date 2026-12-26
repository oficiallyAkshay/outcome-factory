// A build whose `leftOut` list names part of its Done when as open never closes Done with that part on no ticket (src/build-findings.mjs
// undoneEntries, fileUndone): it goes back once to carry on, and a part it still names is filed under the same parent, on the build's
// line, and linked from the build's result before it closes. The engine reads the list and never the prose of the result.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { doneWhenDetail } from '../src/stage.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { undoneEntries, sameLine } from '../src/build-findings.mjs';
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
  return { db, go, filed, calls: () => n };
}

for (const [name, result, part] of [['the desk walk', WALK, /findings page, the second reviewer's walk and the full design review/], ['the pool and phone queue', POOL, /exporter progress, Export now and preview badges/]]) {
  test(`${name}: a done result whose leftOut names an undone part goes back once, then files it under the same parent and links it before it closes`, async () => {
    const { db, go, filed, calls } = setup([result]);
    const res = await go('B-1#1');
    assert.equal(res.state, 'done', res.error);
    assert.equal(calls(), 2, 'sent back once to carry on');
    const kids = filed();
    assert.equal(kids.length, 1, 'one ticket for the undone part');
    assert.match(kids[0].title, part);
    assert.equal(kids[0].parent, 'O-1', 'under the same parent');
    assert.equal(kids[0].line, 2, 'on the build\'s line');
    assert.equal(kids[0].repo, 'desk');
    assert.match(kids[0].body, /Left undone by B-1/);
    const out = db.runSteps('B-1#1').find(s => s.output?.undoneFiled)?.output;
    assert.ok(out, 'the build\'s result names the filed ticket');
    assert.deepEqual(out.undoneFiled, [kids[0].id]);
    assert.match(out.result, new RegExp(`Filed the parts left undone: ${kids[0].id}`));
    // A second run of the same report files nothing again.
    assert.equal((await go('B-1#2')).state, 'done');
    assert.equal(filed().length, 1);
  });
}

test('a build that carries on and builds the part closes with nothing filed', async () => {
  const { go, filed, calls } = setup([WALK, 'Built the findings page, the second reviewer\'s walk and the full design review. Tests: 12/12.']);
  assert.equal((await go('B-1#1')).state, 'done');
  assert.equal(calls(), 2);
  assert.equal(filed().length, 0);
});

test('the build does not close while the undone part cannot be filed', async () => {
  const { db, go, filed } = setup([POOL]);
  const tracker = local({ db });
  const res = await (async () => {
    db.startRun({ id: 'B-1#1', ticket: 'B-1', job: 'build' });
    return runJob(db, { run: 'B-1#1', runbook: BUILD, ticket: db.ticket('B-1'), code: { report: () => 'r' },
      adapters: { agent: { run: async () => ({ status: 'done', ...POOL }) }, tracker: { ...tracker, create: async () => { throw Object.assign(new Error('tracker down'), { kind: 'fatal' }); } } } });
  })();
  assert.notEqual(res.state, 'done');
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
  // 2. Does it still run: state new, though the words say it still runs. It is filed, and nothing waits.
  // 3. Is it the ticket's own: state new, words that echo the Done when. It is filed, and nothing waits.
  // 4. Which repository: the part names a ticket of another repository; the repo field decides.
  const { db, go, filed } = setup([{ result: 'Everything is done and nothing still runs.', leftOut: [
    part('the archive export still runs on the job service'),
    part('the desk runs end to end for the phone queue posts'),
    part('the badge that T-7 shows', 'new', 'phone')] }]);
  db.upsertTicket({ id: 'T-7', source: 'test', title: 'The desk page', parent: 'O-1', job: 'build', intent: 'closed', repo: 'desk', line: 1 });
  const res = await go('B-1#1');
  assert.equal(res.state, 'done', res.error);
  const kids = filed().filter(t => t.id !== 'T-7');
  assert.equal(kids.length, 2, 'all three are new work: the two of one repository share a ticket');
  assert.deepEqual(kids.map(k => k.repo).sort(), ['desk', 'phone'], 'the repo field, never the ticket id in the words');
  assert.equal(doneWhenDetail(kids.find(k => k.repo === 'desk').body).length, 2);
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
