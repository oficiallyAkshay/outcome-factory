// A link between tickets of two outcomes is refused wherever a link is written (owner, 2026-12-20): the graph drew it card to card,
// as if the whole outcome waited. Each refusal names the outcome link to use. A link inside one outcome, and a link between two
// outcomes, still save; an outcome link that would loop is refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { fileChild } from '../src/child.mjs';
import { checkFiling } from '../src/filing-check.mjs';
import { crossingOf } from '../src/ring.mjs';
import { saveProblems } from '../scripts/check-filing.mjs';
import { fixCrossings } from '../src/old-links.mjs';
import { local } from '../adapters/tracker/local.mjs';

// Two outcomes with two tickets each, and nothing linked.
function board(db = open(':memory:')) {
  db.upsertTicket({ id: 'O-1', source: 't', title: 'Parent: one', job: 'review' });
  db.upsertTicket({ id: 'O-2', source: 't', title: 'Parent: two', job: 'review' });
  for (const [id, parent] of [['A-1', 'O-1'], ['A-2', 'O-1'], ['B-1', 'O-2'], ['B-2', 'O-2']]) db.upsertTicket({ id, source: 't', job: 'build', parent });
  return db;
}

test('crossingOf names the outcome link for a link between tickets of two outcomes, and passes the others', () => {
  const all = board().tickets();
  assert.deepEqual(crossingOf(all, 'A-1', 'B-1'), { waiter: 'O-1', blocker: 'O-2' });
  assert.deepEqual(crossingOf(all, 'O-1', 'B-1'), { waiter: 'O-1', blocker: 'O-2' }, 'an outcome waiting on a ticket of another');
  assert.equal(crossingOf(all, 'A-1', 'A-2'), null, 'inside one outcome');
  assert.equal(crossingOf(all, 'O-1', 'O-2'), null, 'an outcome link');
});

test('the blockers route refuses a crossing link, names the outcome link, and writes nothing', async t => {
  const db = board();
  const calls = [];
  const srv = createApi(db, { tracker: { block: async (a, b) => calls.push([a, b]), unblock: async () => {} } }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  t.after(() => srv.close());
  const put = (id, b) => fetch(`http://127.0.0.1:${srv.address().port}/api/tickets/${id}/blockers`, { method: 'PUT', body: JSON.stringify(b) });
  const r = await put('A-1', { add: ['B-1'] });
  assert.equal(r.status, 400);
  const e = await r.json();
  assert.equal(e.code, 'crossing');
  assert.match(e.error, /A-1 and B-1 sit under different outcomes: link the outcomes instead, O-1 waits on O-2/);
  assert.deepEqual(e.details.link, { waiter: 'O-1', blocker: 'O-2' });
  assert.deepEqual(calls, []);
  assert.deepEqual(db.ticket('A-1').blockers, []);
  assert.equal((await put('A-2', { add: ['A-1'] })).status, 200, 'a link inside one outcome saves');
  assert.equal((await put('O-1', { add: ['O-2'] })).status, 200, 'a link between two outcomes saves');
  assert.deepEqual(db.ticket('O-1').blockers, ['O-2']);
  const loop = await put('O-2', { add: ['O-1'] });
  assert.equal(loop.status, 400, 'an outcome link that would loop is refused');
  assert.equal((await loop.json()).code, 'cycle');
  assert.deepEqual(db.ticket('O-2').blockers, []);
});

test('fileChild files the ticket without a crossing link and puts the link on the two outcomes', async () => {
  const db = board();
  const tracker = local({ db });
  const id = await fileChild(db, { tracker }, 'O-1', { key: 'k', title: 'More work', blockers: ['B-1', 'A-2'] });
  assert.deepEqual(db.ticket(id).blockers, ['A-2'], 'the link inside its outcome stays');
  assert.deepEqual(db.ticket('O-1').blockers, ['O-2'], 'the outcome link is on');
  assert.match(db.entries(id, 'finding')[0].body.error, /this ticket and B-1 sit under different outcomes: link the outcomes instead, O-1 waits on O-2/);
});

test('fileChild does not put on an outcome link that would loop', async () => {
  const db = board();
  db.upsertTicket({ id: 'O-2', source: 't', blockers: ['O-1'] });
  const id = await fileChild(db, { tracker: local({ db }) }, 'O-1', { key: 'k', title: 'More work', blockers: ['B-1'] });
  assert.deepEqual(db.ticket(id).blockers, []);
  assert.deepEqual(db.ticket('O-1').blockers ?? [], []);
  assert.ok(db.entries(id, 'finding').some(f => /would wait on each other/.test(f.body.error)));
});

test('the filing check faults a crossing link and names the outcome link; links inside and between outcomes pass', () => {
  const db = board();
  db.upsertTicket({ id: 'A-1', source: 't', blockers: ['B-1', 'A-2'] });
  db.upsertTicket({ id: 'O-1', source: 't', blockers: ['O-2'] });
  const all = db.tickets(), crossing = (w, b) => crossingOf(all, w, b);
  const r = checkFiling(db.ticket('O-1'), db.children('O-1'), { crossing });
  const f = r.faults.filter(x => x.rule === 'crossing');
  assert.deepEqual(f.map(x => x.ticket), ['A-1']);
  assert.match(f[0].text, /waits on B-1, which sits under another outcome: link the outcomes instead, O-1 waits on O-2/);
});

test('the filing door refuses a save whose link crosses outcomes, and passes one inside an outcome', () => {
  const rows = board().tickets();
  const save = rel => ({ parentId: 'O-1', title: 'Do it', state: 'Todo', labels: ['repo:r'], ...rel });
  const crossing = saveProblems(save({ blockedBy: ['B-1'] }), null, rows);
  assert.deepEqual(crossing.map(p => p.field), ['link']);
  assert.match(crossing[0].text, /this ticket and B-1 sit under different outcomes: link the outcomes instead, O-1 waits on O-2/);
  assert.deepEqual(saveProblems(save({ relationships: [{ isBlockedBy: 'A-2' }] }), null, rows), [], 'inside one outcome');
  assert.deepEqual(saveProblems({ issue: { id: 'O-1' }, issueRelations: [{ isBlockedBy: 'O-2' }] }, null, rows), [], 'an outcome link edit');
  assert.deepEqual(saveProblems({ issue: { id: 'B-2' }, issueRelations: [{ isBlocking: 'A-1' }] }, null, rows).map(p => p.field), ['link'], 'an edit that blocks across');
});

test('the one ticket door refuses a plan ticket that waits on a ticket of another outcome, and names the outcome link', async () => {
  const { checkPlan } = await import('../src/filing-door.mjs');
  const db = board();
  const plan = blockers => ({ key: 'x', outcome: { title: 'Parent: three', goal: 'g', lines: [{ title: 'Line', detail: 'd' }] },
    tickets: [{ key: 'a', title: 'Do it', body: 'b', done: ['It is done, with a test.'], line: 1, blockers }], fates: [] });
  const crossing = checkPlan(db, plan(['A-1'])).faults.filter(f => f.rule === 'crossing');
  assert.equal(crossing.length, 1);
  assert.match(crossing[0].text, /link the outcomes instead, plan:outcome waits on O-1/);
  assert.deepEqual(checkPlan(db, plan([])).faults.filter(f => f.rule === 'crossing'), [], 'no link, no crossing fault');
});

test('an audit fix filed under one outcome, from an audit under another, links the outcomes and not the tickets', async () => {
  const { filePicksUnder } = await import('../src/outcome-file.mjs');
  const db = board();
  const picks = [{ ticket: 'B-1', findings: [{ key: 'f1' }, { key: 'f2' }] }];
  const [id] = await filePicksUnder(db, { tracker: local({ db }) }, {}, 'O-1', [{ key: 'f1', title: 'Fix one', body: 'b', done: ['d'] }], { key: 'picks', picks, screened: true });
  assert.deepEqual(db.ticket(id).blockers, [], 'no ticket link to the audit of another outcome');
  assert.deepEqual(db.ticket('O-1').blockers, ['O-2'], 'the outcome that holds the fix waits on the one that holds the audit');
  const [inside] = await filePicksUnder(db, { tracker: local({ db }) }, {}, 'O-2', [{ key: 'f2', title: 'Fix two', body: 'b', done: ['d'] }], { key: 'picks2', picks, screened: true });
  assert.deepEqual(db.ticket(inside).blockers, ['B-1'], 'inside one outcome the fix waits on its audit as before');
});

// The fix outcome (config filing.alarms.under, here NITS) never takes an outcome link (owner, 2026-12-21).
const HOME = 'NITS';
function withNits() {
  const db = board();
  db.upsertTicket({ id: HOME, source: 't', title: 'Parent: nits', job: 'review', body: 'Goal\n\nDone when:\n- Nits are fixed' });
  db.upsertTicket({ id: 'N-1', source: 't', title: 'A nit', job: 'build', parent: HOME, outcome: HOME, line: 1 });
  return db;
}

test('the blockers route refuses an outcome link with the fix outcome at either end, and says what to do', async t => {
  const db = withNits();
  const srv = createApi(db, { tracker: { block: async () => {}, unblock: async () => {} }, rules: { filing: { alarms: { under: HOME } } } }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  t.after(() => srv.close());
  const put = (id, b) => fetch(`http://127.0.0.1:${srv.address().port}/api/tickets/${id}/blockers`, { method: 'PUT', body: JSON.stringify(b) });
  for (const [id, add] of [['A-1', 'N-1'], ['N-1', 'A-1'], ['O-1', HOME], [HOME, 'O-1'], ['O-1', 'N-1'], [HOME, 'B-1']]) {
    const r = await put(id, { add: [add] });
    assert.equal(r.status, 400, `${id} -> ${add}`);
    const e = await r.json();
    assert.equal(e.code, 'crossing');
    assert.match(e.error, /put the ticket in the outcome that needs it/);
    assert.doesNotMatch(e.error, /link the outcomes instead/);
  }
  assert.deepEqual([db.ticket('A-1').blockers, db.ticket('N-1').blockers, db.ticket('O-1').blockers, db.ticket(HOME).blockers], [[], [], [], []]);
  assert.equal((await put('O-1', { add: ['O-2'] })).status, 200, 'an outcome link between two other outcomes saves, as before');
  db.upsertTicket({ id: 'N-2', source: 't', title: 'Another nit', job: 'build', parent: HOME, outcome: HOME, line: 1 });
  assert.equal((await put('N-1', { add: ['N-2'] })).status, 200, 'a link inside the fix outcome saves')
});

test('with no fix outcome configured the blockers route words a crossing as before', async t => {
  const db = withNits();
  const srv = createApi(db, { tracker: { block: async () => {}, unblock: async () => {} } }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  t.after(() => srv.close());
  const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/tickets/A-1/blockers`, { method: 'PUT', body: JSON.stringify({ add: ['N-1'] }) });
  assert.match((await r.json()).error, /link the outcomes instead, O-1 waits on NITS/);
});

test('fileChild moves a new nit to the outcome of the ticket it waits on, with a ticket link', async () => {
  const db = withNits();
  const tracker = local({ db });
  const id = await fileChild(db, { tracker, home: HOME }, HOME, { key: 'k', title: 'More work', blockers: ['B-1'] });
  assert.equal(db.ticket(id).parent, 'O-2');
  assert.deepEqual(db.ticket(id).blockers, ['B-1']);
  assert.deepEqual(db.ticket(HOME).blockers ?? [], []);
  assert.deepEqual(db.ticket('O-2').blockers ?? [], []);
  assert.ok(db.entries(id, 'note').some(n => /^Moved from NITS to O-2/.test(n.body.text)));
});

test('fileChild moves a nit that the new ticket waits on into its outcome', async () => {
  const db = withNits();
  const id = await fileChild(db, { tracker: local({ db }), home: HOME }, 'O-1', { key: 'k', title: 'More work', blockers: ['N-1'] });
  assert.equal(db.ticket('N-1').parent, 'O-1');
  assert.deepEqual(db.ticket(id).blockers, ['N-1']);
  assert.deepEqual(db.ticket('O-1').blockers ?? [], []);
  assert.deepEqual(db.ticket(HOME).blockers ?? [], []);
});

test('the filing check and the one ticket door word a crossing with the fix outcome, and refuse its blocks and waits fates', async () => {
  const { checkPlan } = await import('../src/filing-door.mjs');
  const db = withNits();
  db.upsertTicket({ id: 'N-1', source: 't', blockers: ['A-1'] });
  const all = db.tickets();
  const r = checkFiling(db.ticket(HOME), db.children(HOME), { crossing: (w, b) => crossingOf(all, w, b), home: HOME });
  assert.match(r.faults.find(f => f.rule === 'crossing').text, /put the ticket in the outcome that needs it/);
  const plan = (blockers, fates = []) => ({ key: 'x', outcome: { title: 'Parent: three', goal: 'g', stream: 's', lines: [{ title: 'Line', detail: 'd' }] },
    tickets: [{ key: 'a', title: 'Do it', body: 'b', done: ['It is done, with a test.'], line: 1, blockers }], fates });
  const crossing = checkPlan(db, plan(['N-1']), { home: HOME }).faults.filter(f => f.rule === 'crossing');
  assert.match(crossing[0].text, /put the ticket in the outcome that needs it/);
  for (const fate of ['blocks', 'waits']) {
    const faults = checkPlan(db, plan([], [{ outcome: HOME, fate }]), { home: HOME, inStream: () => [HOME] }).faults.filter(f => f.rule === 'fate');
    assert.match(faults[0].text, /put the ticket in the outcome that needs it/, fate);
  }
  assert.deepEqual(checkPlan(db, plan([], [{ outcome: HOME, fate: 'keep' }]), { home: HOME }).faults.filter(f => f.rule === 'fate'), [], 'keep still passes');
  assert.deepEqual(checkPlan(db, plan([], [{ outcome: HOME, fate: 'blocks' }])).faults.filter(f => f.rule === 'fate' && /outcome that needs/.test(f.text)), [], 'with no fix outcome configured, as before');
});

test('after a tracker move, a link that crosses with the fix outcome moves the nit, and a tracker that cannot fails with no outcome link', async () => {
  const db = withNits();
  db.upsertTicket({ id: 'N-1', source: 't', blockers: ['B-1'] }); // by hand in the tracker
  const tracker = local({ db });
  const { setParent, ...cannot } = tracker;
  const failed = await fixCrossings(db, cannot, HOME);
  assert.equal(failed.failed.length, 1);
  assert.match(failed.failed[0].error, /cannot move N-1 under O-2/);
  assert.deepEqual(db.ticket(HOME).blockers ?? [], [], 'never an outcome link');
  assert.equal(db.ticket('N-1').parent, HOME);
  const r = await fixCrossings(db, tracker, HOME);
  assert.deepEqual([r.moved, r.converted, r.failed.length], [1, 0, 0]);
  assert.equal(db.ticket('N-1').parent, 'O-2');
  assert.deepEqual(db.ticket('N-1').blockers, ['B-1'], 'the ticket link stays, inside one outcome now');
  assert.deepEqual(db.ticket(HOME).blockers ?? [], []);
  assert.deepEqual((await fixCrossings(db, tracker, HOME)).moved, 0, 'a second run finds nothing');
  // Between two outcomes neither of which is the fix outcome, the link still becomes an outcome link.
  db.upsertTicket({ id: 'A-1', source: 't', blockers: ['B-2'] });
  assert.equal((await fixCrossings(db, tracker, HOME)).converted, 1);
  assert.deepEqual(db.ticket('O-1').blockers, ['O-2']);
});

test('the engine gives every filing the fix outcome of its config', async () => {
  const { buildEngine } = await import('../src/engine.mjs');
  const cfg = { runbooks: {}, port: 0, adapters: { agent: { command: 'true' } } }, db = open(':memory:');
  assert.equal((await buildEngine({ ...cfg, filing: { alarms: { under: HOME } } }, { db })).adapters.home, HOME);
  assert.equal((await buildEngine(cfg, { db })).adapters.home, undefined);
});
