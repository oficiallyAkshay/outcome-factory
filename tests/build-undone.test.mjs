// A build whose `leftOut` list names part of its Done when as open never closes Done with that part on no ticket (src/build-findings.mjs
// undoneParts, fileUndone): it goes back once to carry on, and a part it still names is filed under the same parent, on the build's
// line, and linked from the build's result before it closes. The engine reads the list and never the prose of the result.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { undoneParts } from '../src/build-findings.mjs';

const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'report', kind: 'code', run: 'report' }] };
// The done comments as the builds wrote them (their result text), word for word.
const WALK_TEXT = 'Merged main into the branch and fixed the one conflict in the calendar\'s server code, keeping both sides (Pool pictures and the exporter\'s last run). One phone browser test expected slot times; updated it to the posting times that main\'s change #99 shows. Pushed; PR 90 is mergeable with no conflicts. Tests: slots 18/18, schedule-page 14/14, exports 8/8, schedule-browser 13/13, phone 21/21, insights 19/19, editor-browser 13/13, phone-browser 2/2, editor 21/21, pictures-browser 2/2. Fails first line: phone-browser \'the phone page at 390 by 844 on Instagram and TikTok\' expected \'Thu Dec 17, 7:00 PM\', got \'Posted Thu Dec 17, 7:12 PM\' (stale test, fixed). Learning pass: nothing kept. Not done in this run: the findings page, the second reviewer\'s walk and the full design review on every screen.';
const POOL_TEXT = 'Built 5 of 6 parts. (1) Add to pool alone and in bulk: Accept and schedule with a Next slot line; a pool post can take the next open slot from the editor or the Schedule pool. (2) The slot menu\'s Edit opens the editor. (3) The phone queue, post insight and Account list show the exported picture. (4) A quote post is named as a reel (style Typing) in the slot menu, phone card and editor song note. (5) The Next post / Last post strip is removed. Main merged in (7 conflicts resolved). Not built: OSS-3452 (merged in by comment): exporter progress, Export now and preview badges. It is too large, and the shadcn migration OSS-3453 rebuilds those screens; it needs its own ticket after OSS-3453. Live-desk checks wait for the deploy. Tests: editor 22/22, slots 18/18, phone 21/21, page 4/4, insights 19/19, schedule-page 14/14, kit 15/15, sketch-match 4/4, schedule-browser (slot Edit) 2/2, editor-browser (Add to pool, quote song) 3/3, phone-browser 4/4, posted-browser 5/5, pictures-browser 2/2. Fails first: not ok 1 - at 1440 px: Add to pool takes no slot, alone and in bulk; the pool list shows the posts and a drag schedules one: timed out waiting for the Schedule in next open slot button. Learning pass: no lesson (every event already covered by the runbooks).';

const WALK = { result: WALK_TEXT, leftOut: ["the findings page, the second reviewer's walk and the full design review on every screen"] };
const POOL = { result: POOL_TEXT, leftOut: ['exporter progress, Export now and preview badges'] };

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

test('undone parts are read from the leftOut list only; a filed or empty one is none, and the prose is never read', () => {
  assert.deepEqual(undoneParts({ status: 'done', ...WALK }), WALK.leftOut);
  assert.equal(undoneParts({ status: 'done', ...POOL }).length, 1);
  assert.deepEqual(undoneParts({ status: 'done', result: 'Built it.', leftOut: ['the export badge'] }), ['the export badge']);
  assert.deepEqual(undoneParts({ status: 'done', result: 'Built it.', leftOut: [] }), []);
  assert.deepEqual(undoneParts({ status: 'done', result: 'Built it.', leftOut: [{ part: 'the badge', ticket: 'OSS-12' }] }), [], 'a part an open ticket holds');
  assert.deepEqual(undoneParts({ status: 'done', result: 'Built it.', leftOut: [{ part: 'the badge' }, 'the page, filed as OSS-12'] }), ['the badge', 'the page, filed as OSS-12'], 'words decide nothing');
  assert.deepEqual(undoneParts({ status: 'done', result: 'Built every part. Tests: 4/4.' }), []);
  assert.deepEqual(undoneParts({ status: 'blocked', leftOut: ['the badge'] }), []);
  assert.deepEqual(undoneParts({ status: 'done', result: WALK_TEXT }), [], 'prose that says a part is not built files nothing');
});

// A build with no repository of its own (live, 2026-12-22: two parts filed with no repository, and the owner asked which) files each
// part in the repository of the tickets it names, one ticket for each repository.
function named(result) {
  const s = setup([result]);
  s.db.upsertTicket({ id: 'B-1', source: 'test', title: 'Find and fix every fault on the desk', parent: 'O-1', job: 'build', intent: 'open', repo: null, line: 2 });
  s.db.upsertTicket({ id: 'T-7', source: 'test', title: 'The desk page', parent: 'O-1', job: 'build', intent: 'closed', repo: 'desk', line: 1 });
  s.db.upsertTicket({ id: 'T-8', source: 'test', title: 'The phone app', parent: 'O-1', job: 'build', intent: 'closed', repo: 'phone', line: 1 });
  return { ...s, filed: () => s.filed().filter(t => !['T-7', 'T-8'].includes(t.id)) };
}

test('a part left undone by a build with no repository is filed in the repository of the ticket it names', async () => {
  const { go, filed } = named({ result: 'Built the queue.', leftOut: ['the export badge that T-7 shows'] });
  assert.equal((await go('B-1#1')).state, 'done');
  const kids = filed();
  assert.equal(kids.length, 1);
  assert.equal(kids[0].repo, 'desk', 'the repository of the named ticket, with no question');
});

test('a part that names tickets of two repositories is filed once in each', async () => {
  const { go, filed } = named({ result: 'Built the queue.', leftOut: ['the export badge that T-7 and T-8 both show'] });
  assert.equal((await go('B-1#1')).state, 'done');
  assert.deepEqual(filed().map(t => t.repo).sort(), ['desk', 'phone']);
  assert.equal((await go('B-1#2')).state, 'done');
  assert.equal(filed().length, 2, 'a second run files nothing again');
});
