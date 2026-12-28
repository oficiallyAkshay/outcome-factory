// The engine applies a new order at once: a wait between outcomes or a move of an outcome's place stops, resumes and
// starts running work to match, within one tick.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { filed } from './fixtures/filed.mjs';
import { remoteOf, PLACE } from '../adapters/agent/remote.mjs';

const clock = () => { let t = 1000; return () => ++t; };
const T = (id, outcome, o = {}) => ({ id, source: 'test', job: 'build', outcome, repo: 'x', ...o });
const runbooks = { build: { id: 'build', steps: [{ id: 's', kind: 'code', run: 'ok' }] } };
const lane = (o = {}) => ({ id: 'x', key: 'repo', values: ['x'], slots: 1, ...o });

// A build step that holds until the test lets it end; finish records how each run's worktree was closed.
function rig(db, o = {}) {
  const held = new Map(), closed = [];
  const code = { ok: ctx => new Promise(ok => { held.set(ctx.ticket.id, () => ok({ ok: true })); }) };
  const adapters = { agent: { finish: async ({ run, done }) => { closed.push({ run, done }); } } };
  const ctl = createController(db, { lanes: [lane(o.lane)], slots: 1, runbooks, code, adapters, ...o.cfg });
  const free = async () => { for (const f of held.values()) f(); held.clear(); await ctl.settle(); };
  const running = () => db.runsIn('running').map(r => r.ticket).sort();
  return { ctl, held, closed, free, running };
}
const until = async (fn, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await new Promise(r => setTimeout(r, 10)); } return false; };

test('a running build whose outcome must now wait stops, keeps its work, and resumes when its turn comes', async () => {
  const db = open(':memory:', { now: clock() });
  // An outcome is the parent of its tickets: a blocker on it holds every ticket under it.
  db.upsertTicket({ id: 'a', source: 'test', repo: 'x' }); db.upsertTicket({ id: 'b', source: 'test', repo: 'x' });
  db.upsertTicket(T('dep', undefined, { parent: 'a' })); db.upsertTicket(T('w', undefined, { parent: 'b' }));
  db.placeOutcome('b', { order: 0 }); db.placeOutcome('a', { order: 1 });
  const { ctl, held, closed, free, running } = rig(db);
  assert.equal(await ctl.tick(), 1);
  assert.ok(await until(() => held.has('w')), 'the build of w has begun');
  const first = db.runsIn('running')[0].id;
  db.upsertTicket({ id: 'b', source: 'test', blockers: ['dep'] }); // outcome b now waits on dep
  await ctl.tick();
  assert.equal(db.run(first).state, 'cancelling', 'the build of an outcome that must now wait is told to stop');
  assert.equal(db.run(first).end_reason, 'withdrawn');
  assert.equal(db.run(first).withdrawn_by, 'outcome', 'the withdrawal names its cause: the outcome above it waits');
  assert.deepEqual(running(), [], 'the stopped build holds its slot until its job ends: the blocker waits');
  held.get('w')(); held.delete('w');
  assert.ok(await until(() => db.run(first).state === 'cancelled'));
  await ctl.tick();
  assert.deepEqual(running(), ['dep'], 'the blocker takes the slot once the stopped job has ended');
  assert.equal(db.run(first).state, 'cancelled');
  assert.deepEqual(closed.find(c => c.run === first), { run: first, done: false }, 'its worktree closes as not done, so its branch and commits stay');
  assert.equal(db.ticket('w').stage, 'ready', 'a withdrawn build is no stop');
  for (let i = 0; i < 10 && db.ticket('w').stage !== 'done'; i++) { await free(); await ctl.tick(); await until(() => held.size || !db.runsIn('running').length, 500); }
  assert.equal(db.ticket('dep').stage, 'done');
  assert.equal(db.ticket('w').stage, 'done', 'w runs again by itself once its blocker is done');
});

test('a higher place that is not urgent never stops a running build', async () => {
  const db = open(':memory:', { now: clock() });
  db.upsertTicket(T('low', 'b'));
  const { ctl, held, free, running } = rig(db);
  assert.equal(await ctl.tick(), 1);
  assert.ok(await until(() => held.has('low')));
  db.upsertTicket(T('high', 'a'));
  db.placeOutcome('a', { order: 0 }); db.placeOutcome('b', { order: 1 });
  for (let i = 0; i < 3; i++) await ctl.tick();
  assert.deepEqual(running(), ['low'], 'the build finishes; the new order applies to the next free cell');
  assert.deepEqual(db.runs().filter(r => r.end_reason === 'withdrawn'), []);
  await free(); await ctl.tick();
  assert.deepEqual(running(), ['high'], 'the higher place takes the next free slot');
  await free();
});

test('an urgent ticket that needs the one cell stops the lowest running build, which runs again later; equal work never swaps', async () => {
  const db = open(':memory:', { now: clock() });
  db.upsertTicket(T('low', 'b'));
  const { ctl, held, free, running } = rig(db);
  assert.equal(await ctl.tick(), 1);
  assert.ok(await until(() => held.has('low')));
  db.upsertTicket(T('peer', 'b'));
  await ctl.tick();
  assert.deepEqual(running(), ['low'], 'equal work arriving never stops a running build');
  db.upsertTicket(T('high', 'a', { priority: 1 }));
  db.placeOutcome('a', { order: 0 }); db.placeOutcome('b', { order: 1 });
  await ctl.tick();
  assert.equal(db.runsOf('low')[0].state, 'cancelling', 'the lowest build stops');
  assert.equal(db.runsOf('low')[0].withdrawn_by, 'order', 'the withdrawal names its cause: work placed higher');
  assert.deepEqual(running(), [], 'it holds its slot until its job ends');
  await free(); await ctl.tick();
  assert.deepEqual(running(), ['high'], 'then the higher place starts');
  for (let i = 0; i < 20 && ['low', 'high', 'peer'].some(t => db.ticket(t).stage !== 'done'); i++) { await free(); await ctl.tick(); await until(() => held.size || !db.runsIn('running').length, 500); }
  for (const t of ['high', 'low', 'peer']) assert.equal(db.ticket(t).stage, 'done', `${t} reaches Done`);
});

test('a build with a pull request waiting to merge goes on when the order changes', async () => {
  const db = open(':memory:', { now: clock() });
  db.upsertTicket(T('merging', 'b'));
  const { ctl, held, free } = rig(db);
  assert.equal(await ctl.tick(), 1);
  assert.ok(await until(() => held.has('merging')));
  const run = db.runsIn('running')[0].id;
  db.meta(`pr:${run}`, 7);
  db.upsertTicket(T('high', 'a'));
  db.placeOutcome('a', { order: 0 }); db.placeOutcome('b', { order: 1 });
  db.upsertTicket(T('dep', 'c')); db.upsertTicket({ id: 'b', source: 'test', repo: 'x', blockers: ['dep'] }); // an outcome is placed by its own repo label
  await ctl.tick();
  assert.equal(db.run(run).state, 'running', 'its pull request still merges');
  await free();
  assert.equal(db.ticket('merging').stage, 'done');
});

test('an undo of a new place is the same write in reverse and restores the same running set', async () => {
  const db = open(':memory:', { now: clock() });
  db.upsertTicket(T('one', 'a', { priority: 1 })); db.upsertTicket(T('two', 'b', { priority: 1 }));
  db.placeOutcome('a', { order: 0 }); db.placeOutcome('b', { order: 1 });
  const { ctl, held, free, running } = rig(db);
  await ctl.tick();
  assert.ok(await until(() => held.has('one')));
  const before = running();
  db.placeOutcome('a', { order: 2 }); // the move
  await ctl.tick();
  assert.equal(db.runsOf('one')[0].state, 'cancelling');
  held.get('one')(); held.delete('one');
  assert.ok(await until(() => db.runsOf('one')[0].state === 'cancelled'), 'the moved build has stopped');
  await ctl.tick();
  assert.deepEqual(running(), ['two'], 'the build placed above it starts once that job has ended');
  assert.ok(await until(() => held.has('two')));
  db.placeOutcome('a', { order: 0 }); // the undo
  await ctl.tick();
  held.get('two')(); held.delete('two');
  assert.ok(await until(() => db.runsOf('two')[0].state === 'cancelled'));
  await ctl.tick();
  assert.deepEqual(running(), before, 'the undo restores the running set');
  await free();
});

test('paused, a new order starts and stops nothing; an off lane still stops its build', async () => {
  const db = open(':memory:', { now: clock() });
  db.upsertTicket(T('low', 'b'));
  const { ctl, held, free } = rig(db);
  await ctl.tick();
  assert.ok(await until(() => held.has('low')));
  ctl.configure({ paused: true });
  await ctl.tick();
  await free();
  db.upsertTicket(T('high', 'a'));
  db.placeOutcome('a', { order: 0 }); db.placeOutcome('b', { order: 1 });
  assert.equal(await ctl.tick(), 0, 'a paused engine starts nothing on a new order');
  assert.equal(db.openRuns().length, 0);
  ctl.configure({ paused: false, lanes: [lane({ mode: 'off' })] });
  assert.equal(await ctl.tick(), 0, 'an off lane starts nothing on a new order');
  ctl.configure({ lanes: [lane()] });
  assert.equal(await ctl.tick(), 1);
  assert.deepEqual(db.runsIn('running').map(r => r.ticket), ['high'], 'the new order holds once live');
  await free();
});

// The live case of 2026-12-12 00:03 ET: every slot full, an outcome's review sent back to its apply step (a redo), its own run of
// another outcome waking, and a build of a higher outcome whose retry falls due. None of them is a change of order or slots, so none
// withdraws a running build: each goes on only into a free slot, and the first free slot goes to the highest of them.
test('a review in redo, own runs and a retry waking with every slot full withdraw no build; the review goes on beside the slots', async () => {
  const db = open(':memory:', { now: clock() });
  const review = { id: 'review', steps: [{ id: 's', kind: 'code', run: 'ok' }] };
  const goal = (id, o = {}) => db.upsertTicket({ id, source: 'test', job: 'review', repo: 'x', ...o });
  goal('A'); db.upsertTicket(T('a1', 'A', { parent: 'A', blockers: ['ext-1'] }));
  db.upsertTicket(T('d1', 'D'));
  goal('C'); db.upsertTicket(T('c1', 'C', { parent: 'C', blockers: ['ext-1'] }));
  db.upsertTicket(T('b1', 'B')); db.upsertTicket(T('b2', 'B'));
  ['A', 'D', 'C', 'B'].forEach((o, order) => db.placeOutcome(o, { order }));
  db.setIntent('d1', 'cancelled'); // d1 is not ready yet, so B's builds take both slots
  const { ctl, held, free, running } = rig(db, { lane: { slots: 2 }, cfg: { runbooks: { ...runbooks, review } } });
  assert.equal(await ctl.tick(), 2);
  assert.ok(await until(() => held.has('b1') && held.has('b2')));
  // A run that waits: started, its step set, then moved to waiting, as the runner leaves it.
  const waiting = (id, ticket, job, rb, state, output) => {
    db.startRun({ id, ticket, job, lane: 'x', ttl: 60_000, runbook: rb });
    db.setStep(id, `${rb.id}/s`, state, output);
    assert.ok(db.moveRun(id, ['running'], 'waiting'));
  };
  db.setIntent('d1', 'open');
  waiting('A#1', 'A', 'review', review, 'redo');                          // the review sent back to its apply step
  waiting('C#1', 'C', 'review', review, 'waiting', { retryAt: 0, until: { kind: 'time', at: 0 } });         // an outcome's own run, held by its open child
  waiting('d1#1', 'd1', 'build', runbooks.build, 'waiting', { retryAt: 0, until: { kind: 'time', at: 0 } }); // a build whose retry falls due
  db.setIntent('a1', 'closed'); // A's child is done: its review is open work, placed above every build
  for (let i = 0; i < 3; i++) await ctl.tick();
  assert.deepEqual(db.runsOf('b1').concat(db.runsOf('b2')).filter(r => r.end_reason === 'withdrawn').map(r => r.id), [], 'no build is withdrawn');
  assert.deepEqual(running().filter(t => t.startsWith('b')), ['b1', 'b2'], 'both builds keep their slots');
  assert.equal(db.run('A#1').state, 'running', 'the review is a side job: it needs no free slot');
  assert.equal(db.run('d1#1').state, 'waiting', 'the retry waits for a free slot');
  assert.ok(await until(() => held.has('C')), 'the own run held by its open child goes on at once');
  for (const t of ['b1', 'C']) { held.get(t)(); held.delete(t); }
  assert.ok(await until(() => db.runsOf('b1')[0].state === 'done' && db.run('C#1').state === 'done'));
  await ctl.tick();
  assert.equal(db.run('d1#1').state, 'running', 'the free slot goes to the waiting build');
  assert.equal(db.runsOf('b2')[0].state, 'running');
  assert.ok(await until(() => held.has('A')));
  await free();
});

test('an outcome review that becomes ready waits for a free slot and never withdraws a running build', async () => {
  const db = open(':memory:', { now: clock() });
  db.upsertTicket({ id: 'A', source: 'test', job: 'review', repo: 'x' }); db.upsertTicket(T('a1', 'A', { parent: 'A', blockers: ['ext-1'] }));
  db.upsertTicket(T('b1', 'B'));
  db.placeOutcome('A', { order: 0 }); db.placeOutcome('B', { order: 1 });
  const review = { id: 'review', steps: [{ id: 's', kind: 'code', run: 'ok' }] };
  const { ctl, held, free } = rig(db, { cfg: { runbooks: { ...runbooks, review } } });
  assert.equal(await ctl.tick(), 1);
  assert.ok(await until(() => held.has('b1')));
  db.setIntent('a1', 'closed'); // a child finished: A's review is ready, and A is placed above B
  await ctl.tick();
  assert.equal(db.runsOf('b1')[0].state, 'running', 'the build keeps its slot');
  held.get('b1')(); held.delete('b1');
  assert.ok(await until(() => db.runsOf('b1')[0].state === 'done'));
  await ctl.tick();
  assert.ok(await until(() => held.has('A')), 'the review takes the next free slot');
  await free();
});

// The live case of 2026-12-12 02:55 ET (19 runs withdrawn in 15 minutes): a one-slot lane of watched outcomes. A review's apply step
// judges its line at wait and files a child outcome whose tickets come a moment later. The withdraw plan then read the review as held
// and withdrew it although its agent work was done, and the start plan, which did not count the run while its job still ended, started
// the next review beside it. Here an engine restart (a second controller on the same database) also lands in the middle of the apply.
test('a running review that files a child outcome across an engine restart runs one run at a time for its outcome and withdraws none', async () => {
  const db = open(':memory:', { now: clock() });
  const heads = ['A', 'B', 'C'];
  for (const id of heads) db.upsertTicket({ id, source: 'test', job: 'review', repo: id.toLowerCase(), labels: ['stream:audits'], body: '## Done when\n- Rounds keep running\n' });
  for (const id of heads) filed(db, id, 1, { source: 'test', repo: id.toLowerCase() });
  heads.forEach((o, order) => db.placeOutcome(o, { order }));
  const review = { id: 'review', steps: [{ id: 'judge', kind: 'agent', index: '/review.md' }, { id: 'apply', kind: 'code', run: 'apply' }] };
  const gates = new Map();
  const code = {
    apply: async ({ ticket, run }) => {
      db.judgeLines(ticket.id, run, [{ line: 1, state: 'wait', next: 1440, value: 'round filed', method: 'merge count' }]);
      await new Promise(ok => gates.set(ticket.id, ok)); // the filing reaches the tracker
      db.upsertTicket({ id: `${ticket.id}1`, source: 'test', job: 'review', repo: ticket.repo, parent: ticket.id, outcome: ticket.id }); // the child outcome's head
      db.upsertTicket({ id: `${ticket.id}1a`, source: 'test', job: 'build', repo: ticket.repo, parent: `${ticket.id}1` });
      return { verdict: 'files', keepOpen: true };
    },
  };
  const cfg = { lanes: [{ id: 'audits', slots: 1 }], slots: 6, runbooks: { review }, code,
    adapters: { agent: { run: async () => ({ status: 'done', result: 'judged' }), finish: async () => {} } } };
  const most = { n: 0 };
  const count = () => { most.n = Math.max(most.n, ...heads.map(h => db.runsIn('running', 'cancelling').filter(r => r.ticket === h).length)); };
  const before = createController(db, cfg);
  await before.tick(); count();
  assert.ok(await until(() => gates.has('A')), 'the review of A is in its apply step');
  const after = createController(db, cfg); // the engine restarts: the job of A goes on under the earlier process
  for (let i = 0; i < 3; i++) { await after.tick(); count(); }
  gates.get('A')(); gates.delete('A');
  assert.ok(await until(() => db.runsOf('A')[0].state !== 'running' && db.runsOf('A')[0].state !== 'cancelling'));
  for (let i = 0; i < 3; i++) { await after.tick(); count(); }
  assert.ok(await until(() => gates.size > 0), 'the other reviews run beside it');
  for (const ok of gates.values()) ok();
  await before.settle(); await after.settle(); count();
  assert.equal(most.n, 1, 'one run at a time for each outcome');
  assert.deepEqual(db.runsOf('A').map(r => [r.state, r.end_reason]), [['done', 'keep_open']], 'the review that filed its child ends done, kept open');
  assert.deepEqual(heads.flatMap(h => db.runsOf(h)).filter(r => r.end_reason === 'withdrawn').map(r => r.id), [], 'no run is withdrawn');
});

// An outcome that gets a blocker while its children run: each build is withdrawn, the lanes report frees their slots once the jobs end,
// and no ticket under it reads as ready.
test('an outcome with three running children gets a blocker: the lanes report frees every slot once their jobs end and none of them is ready', async () => {
  const db = open(':memory:', { now: clock() });
  db.upsertTicket({ id: 'O', source: 'test', job: 'review', repo: 'x' });
  for (const k of ['k1', 'k2', 'k3']) db.upsertTicket(T(k, 'O', { parent: 'O' }));
  db.upsertTicket(T('dep', 'D'));
  db.placeOutcome('O', { order: 0 }); db.placeOutcome('D', { order: 1 });
  const { ctl, held, running } = rig(db, { lane: { slots: 3 } });
  assert.equal(await ctl.tick(), 3);
  assert.ok(await until(() => held.size === 3));
  assert.deepEqual(running(), ['k1', 'k2', 'k3']);
  const { createApi } = await import('../src/api.mjs');
  const srv = createApi(db, { lanes: [lane({ slots: 3 })], slots: 3 }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const used = async () => (await (await fetch(`http://127.0.0.1:${srv.address().port}/api/lanes`)).json()).lanes[0].used;
  try {
    assert.equal(await used(), 3);
    db.upsertTicket({ id: 'O', source: 'test', blockers: ['dep'] }); // the outcome now waits on dep
    await ctl.tick();
    assert.deepEqual(db.runsIn('cancelling').map(r => r.ticket).sort(), ['k1', 'k2', 'k3'], 'each running child is withdrawn');
    for (const f of held.values()) f();
    held.clear();
    assert.ok(await until(() => db.runsIn('cancelling').length === 0));
    assert.equal(await used(), 0, 'the lanes report drops the stopped work');
    const { plan, holdReason } = await import('../src/router.mjs');
    const { layoutOf } = await import('../src/lanes.mjs');
    for (const k of ['k1', 'k2', 'k3']) assert.equal(holdReason(db, db.ticket(k))?.code, 'blocked', `${k} waits on the outcome's blocker`);
    assert.deepEqual(plan(db, layoutOf([lane({ slots: 3 })], 3)).map(p => p.ticket.id), ['dep'], 'only the blocker is ready');
  } finally { srv.close(); }
  held.get('dep')?.();
  await ctl.settle();
});

// The live case of 2026-12-17 07:09-07:14Z: six children of one outcome each started and were withdrawn after 7 s to 2 min, with no
// blocker. The tracker moves a ticket to In Progress when its build starts, and that move gives it a new tracker rank, below its
// siblings that still wait. The start plan had picked it as the top ready ticket; the withdraw plan then ranked the waiting siblings
// above it, withdrew it, started the next one, and so on through the whole outcome.
test('a started build whose tracker rank drops below its waiting siblings keeps its slot', async () => {
  const db = open(':memory:', { now: clock() });
  for (const [k, rank] of [['c1', 30], ['c2', 20], ['c3', 10]]) db.upsertTicket(T(k, 'O', { rank }));
  const { ctl, held, free, running } = rig(db);
  assert.equal(await ctl.tick(), 1);
  assert.ok(await until(() => held.has('c1')));
  const first = db.runsIn('running')[0].id;
  for (let i = 0; i < 3; i++) {
    db.upsertTicket({ id: running()[0] ?? 'c1', source: 'test', rank: -100 - i }); // the tracker's echo of the move to In Progress
    await ctl.tick(); await ctl.tick();
  }
  assert.equal(db.run(first).state, 'running', 'the started build is not withdrawn');
  assert.deepEqual(db.runs().filter(r => r.end_reason === 'withdrawn').map(r => r.ticket), [], 'no build is started and then withdrawn');
  await free();
});

// The live case of 2026-12-24: with remote slots on, 2 of 3 local cells in use and the other machine's cells full, tickets placed higher
// that may go to the other machine counted a seat each in the withdraw plan and pushed running builds out of it, one build stopped three
// times in two minutes. The start plan could not start those tickets either (no remote cell free, one local cell). Only an Urgent
// ticket that the start plan cannot start takes the cell of a running build.
function crowded(db, urgent = false, locals = ['l1', 'l2']) {
  const remote = remoteOf({ cmd: ['runner'], slots: 2, repos: ['x'] });
  const ctl = createController(db, { lanes: [lane({ slots: 5 })], slots: 5, runbooks, code: { ok: () => new Promise(() => {}) }, adapters: { agent: { remoteSlots: remote, finish: async () => {} } } });
  for (const [id, where] of [['r1', 'remote'], ['r2', 'remote'], ...locals.map(l => [l, 'local'])]) {
    db.upsertTicket(T(id, 'b'));
    assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 600_000, runbook: runbooks.build, owner: 'me' }));
    if (where === 'remote') db.kv(`${PLACE}${id}#1`, 'remote');
  }
  for (const id of ['h1', 'h2', 'h3']) db.upsertTicket(T(id, 'a', urgent && id === 'h1' ? { priority: 1 } : {}));
  db.placeOutcome('a', { order: 0 }); db.placeOutcome('b', { order: 1 });
  return ctl;
}

test('2 of 3 local cells in use, the other machine full and tickets placed higher: the running builds are kept, tick after tick', async () => {
  const db = open(':memory:', { now: clock() });
  const ctl = crowded(db);
  for (let i = 0; i < 4; i++) await ctl.tick();
  assert.deepEqual(db.runs().filter(r => r.withdrawn_by === 'order').map(r => r.ticket), [], 'no build is stopped for the order');
  for (const id of ['r1', 'r2', 'l1', 'l2']) assert.ok(['running', 'done'].includes(db.run(`${id}#1`).state), `${id} goes on`);
});

// The one placement rule: a new run goes to the other machine or a Railway cell, and to this machine only after it failed on both. So a free
// local cell does not seat the Urgent ticket: with the other machine full it takes the cell of the lowest build there, once, and the
// builds on this machine are kept.
test('an Urgent ticket with the other machine full takes one cell there, not the free local cell, and stops no local build', async () => {
  const db = open(':memory:', { now: clock() });
  const ctl = crowded(db, true);
  for (let i = 0; i < 3; i++) await ctl.tick();
  assert.deepEqual(db.runs().filter(r => r.withdrawn_by === 'order').map(r => r.ticket), ['r2']);
  for (const id of ['l1', 'l2']) assert.ok(['running', 'done'].includes(db.run(`${id}#1`).state), `${id} goes on`);
});

test('an Urgent ticket that the start plan cannot start stops one running build', async () => {
  const db = open(':memory:', { now: clock() });
  const ctl = crowded(db, true, ['l1', 'l2', 'l3']); // every local cell and every remote cell is in use
  for (let i = 0; i < 3; i++) await ctl.tick();
  const stopped = db.runs().filter(r => r.withdrawn_by === 'order');
  assert.equal(stopped.length, 1, 'one build stops for the one Urgent ticket');
  assert.ok(stopped[0].ticket.startsWith('l') || stopped[0].ticket.startsWith('r'));
});
