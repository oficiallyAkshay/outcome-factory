import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { plan, ideal, billingHold, holdContext, board, outcomeKey, workingRuns, UNPLACED_WHY, NO_LANE_WHY } from '../src/router.mjs';
import { SIDE_JOBS, SIDE_LIMIT } from '../src/job-kinds.mjs';
import { layoutOf, checkLanes } from '../src/lanes.mjs';
import { isReady, explain } from './fixtures/router-view.mjs';
import { ask } from '../src/questions.mjs';
import { OTHER, inputsHash } from '../src/tries.mjs';
import { hashOf } from '../src/sheets.mjs';
import { createApi } from '../src/api.mjs';

const clock = (start = 1000) => { let t = start; const f = () => ++t; f.jump = ms => (t += ms); return f; };
const fresh = () => open(':memory:', { now: clock() });
const T = (id, o = {}) => ({ id, source: 'test', job: 'build', outcome: 'a', ...o });
const ALL = n => layoutOf([{ id: 'all', catchAll: true, slots: 1 }], n, []);

// Lanes by repository: web and api, a catch-all, and a review pool.
const BY_REPO = { lanes: [{ id: 'web', key: 'repo', values: ['web-app'], slots: 2 }, { id: 'api', key: 'repo', values: ['api-svc'], slots: 1 }, { id: 'rest', catchAll: true, slots: 1 }],
  pools: [{ id: 'checks', jobs: ['review', 'triage'], slots: 1 }] };
const L = (x = BY_REPO) => layoutOf(x.lanes, 0, x.pools);
const ids = picks => picks.map(p => `${p.ticket.id}@${p.lane}`);
// An outcome ABC-1 with tickets ABC-1-n; the goal ticket runs the review job.
const goal = (db, id, o = {}) => db.upsertTicket({ id, source: 'test', job: 'review', intent: 'open', ...o });
const kid = (db, id, parent, o = {}) => db.upsertTicket({ id, source: 'test', job: 'build', parent, outcome: parent, ...o });

test('an outcome runs in the lane of its home repository', () => {
  const db = fresh();
  goal(db, 'ABC-1', { repo: 'web-app' }); kid(db, 'ABC-2', 'ABC-1'); kid(db, 'ABC-3', 'ABC-1');
  goal(db, 'ABC-4', { repo: 'api-svc' }); kid(db, 'ABC-5', 'ABC-4');
  assert.deepEqual(ids(plan(db, L())), ['ABC-2@web', 'ABC-3@web', 'ABC-5@api']);
});

test('with no repository of its own, an outcome goes to the catch-all lane whatever its tickets use; one with no head ticket takes their most common repo', () => {
  const db = fresh();
  goal(db, 'ABC-1'); kid(db, 'ABC-2', 'ABC-1', { repo: 'api-svc' }); kid(db, 'ABC-3', 'ABC-1', { repo: 'api-svc' }); kid(db, 'ABC-4', 'ABC-1', { repo: 'web-app' });
  assert.equal(board(db, L()).place.get('ABC-1').lane, 'rest');
  assert.deepEqual(ids(plan(db, L())), [], 'the catch-all lane is unplaced work: nothing starts');
  // An outcome that is no ticket (a project): every build ticket runs in the lane of their most common repo; api has 1 slot.
  for (const [id, repo] of [['P-1', 'api-svc'], ['P-2', 'api-svc'], ['P-3', 'web-app']]) db.upsertTicket({ id, source: 'test', job: 'build', outcome: 'Proj', repo });
  assert.deepEqual(ids(plan(db, L())), ['P-1@api']);
});

test('lanes by team route on the tracker team', () => {
  const db = fresh();
  const byTeam = layoutOf([{ id: 'one', key: 'team', values: ['ABC'], slots: 1 }, { id: 'two', key: 'team', values: ['XYZ'], slots: 1 }, { id: 'rest', catchAll: true, slots: 1 }], 0, []);
  goal(db, 'ABC-1', { team: 'ABC' }); kid(db, 'ABC-2', 'ABC-1', { team: 'ABC' });
  goal(db, 'XYZ-1', { team: 'XYZ' }); kid(db, 'XYZ-2', 'XYZ-1', { team: 'XYZ' });
  assert.deepEqual(ids(plan(db, byTeam)), ['ABC-2@one', 'XYZ-2@two']);
});

test('an outcome no lane names runs in the catch-all lane; with no catch-all, no lane accepts it', () => {
  const db = fresh();
  goal(db, 'ABC-1', { repo: 'docs' }); kid(db, 'ABC-2', 'ABC-1'); kid(db, 'ABC-3', 'ABC-1');
  // Owner ruling 2026-12-09 (old rule: it ran in the catch-all lane): where lanes place work, the catch-all lane holds unplaced work, which never starts.
  assert.deepEqual(ids(plan(db, L())), []);
  assert.equal(explain(db, 'ABC-3', L()), UNPLACED_WHY);
  const noCatch = layoutOf([{ id: 'web', key: 'repo', values: ['web-app'], slots: 2 }], 0, []);
  assert.deepEqual(plan(db, noCatch), []);
  assert.equal(explain(db, 'ABC-2', noCatch), NO_LANE_WHY);
});

test('config refuses a value in two lanes, mixed key kinds, and two catch-alls', () => {
  assert.throws(() => layoutOf([{ id: 'a', key: 'repo', values: ['web-app'], slots: 1 }, { id: 'b', key: 'repo', values: ['web-app'], slots: 1 }], 0, []), /value web-app is in lanes a and b/);
  assert.throws(() => layoutOf([{ id: 'a', key: 'repo', values: ['web-app'], slots: 1 }, { id: 'b', key: 'team', values: ['ABC'], slots: 1 }], 0, []), /mix key kinds/);
  assert.throws(() => layoutOf([{ id: 'a', catchAll: true, slots: 1 }, { id: 'b', catchAll: true, slots: 1 }], 0, []), /more than one catch-all/);
  assert.deepEqual(checkLanes([{ id: 'a', catchAll: true, slots: 1 }], [{ id: 'p', jobs: ['review'], slots: 1 }, { id: 'q', jobs: ['review'], slots: 1 }]), ['job review is in pools p and q']);
  assert.equal(L().total, 5); // the machine total is the sum of lane and pool slots
});

test('an outcome never waits on another outcome in its lane except through a blocker', () => {
  const db = fresh();
  goal(db, 'ABC-1', { repo: 'web-app' }); kid(db, 'ABC-2', 'ABC-1');
  goal(db, 'ABC-3', { repo: 'web-app' }); kid(db, 'ABC-4', 'ABC-3', { blockers: ['ABC-2'] });
  goal(db, 'ABC-5', { repo: 'web-app' }); kid(db, 'ABC-6', 'ABC-5');
  goal(db, 'XYZ-1', { repo: 'api-svc' }); kid(db, 'XYZ-2', 'XYZ-1');
  db.placeOutcome('ABC-5', { wave: 2 }); // a wave from an old caller is ignored
  // No wave holds ABC-6 back: it starts beside ABC-2 while ABC-1 and ABC-3 are still open.
  assert.deepEqual(ids(plan(db, L())), ['ABC-2@web', 'ABC-6@web', 'XYZ-2@api']);
  assert.equal(explain(db, 'ABC-4', L()), 'Blocked by ABC-2');
  db.setIntent('ABC-2', 'closed');
  assert.ok(ids(plan(db, L())).includes('ABC-4@web'));
});

test('a reached outcome is done even with tickets still open', () => {
  const db = fresh();
  goal(db, 'ABC-1', { repo: 'web-app' }); kid(db, 'ABC-2', 'ABC-1');
  goal(db, 'ABC-3', { repo: 'web-app' }); kid(db, 'ABC-4', 'ABC-3');
  db.setIntent('ABC-1', 'closed');
  assert.ok(board(db, L()).place.get('ABC-1').done);
  assert.ok(ids(plan(db, L())).includes('ABC-4@web'));
});

test('inside a lane, free slots go by outcome order, then by ticket rank', () => {
  const db = fresh();
  goal(db, 'ABC-1', { repo: 'web-app' }); kid(db, 'ABC-2', 'ABC-1', { rank: 1 }); kid(db, 'ABC-3', 'ABC-1', { rank: 5 });
  goal(db, 'XYZ-1', { repo: 'web-app' }); kid(db, 'XYZ-2', 'XYZ-1');
  // By creation, ABC-1 goes first and takes both web slots.
  assert.deepEqual(ids(plan(db, L())), ['ABC-3@web', 'ABC-2@web']);
  db.placeOutcome('XYZ-1', { order: 0 }); // dragged to the top
  assert.deepEqual(ids(plan(db, L())), ['XYZ-2@web', 'ABC-3@web']);
  assert.equal(explain(db, 'ABC-2', L()), '3rd in web, 2 slots');
});

test('a job in a pool runs in the pool, whatever the lane; the review still waits for its tickets', () => {
  const db = fresh();
  goal(db, 'ABC-1', { repo: 'web-app' }); kid(db, 'ABC-2', 'ABC-1', { job: 'triage' }); kid(db, 'ABC-3', 'ABC-1');
  goal(db, 'XYZ-1', { repo: 'api-svc' });
  assert.deepEqual(ids(plan(db, L())), ['XYZ-1@checks', 'ABC-2@checks', 'ABC-3@web'], 'the review of XYZ-1 is a side job: it takes no slot of the pool');
  assert.equal(explain(db, 'ABC-1', L()), 'waits for 2 open child tickets');
  assert.match(explain(db, 'XYZ-1', L()), /^starts next in checks/);
});

test('a ticket on a blocker or a question holds no slot; blockers cross lanes', () => {
  const db = fresh();
  goal(db, 'XYZ-1', { repo: 'api-svc' }); kid(db, 'XYZ-2', 'XYZ-1');
  goal(db, 'ABC-1', { repo: 'web-app' }); kid(db, 'ABC-2', 'ABC-1', { blockers: ['XYZ-2'] }); kid(db, 'ABC-3', 'ABC-1'); kid(db, 'ABC-4', 'ABC-1'); kid(db, 'ABC-5', 'ABC-1');
  ask(db, 'ABC-3', { need: { kind: 'ticket' }, suggestion: 'yes', evidence: 'a test', text: 'which?' });
  // ABC-2's link to a ticket of another outcome is read as an outcome link: the rest of ABC-1 waits on XYZ-2 too.
  assert.deepEqual(ids(plan(db, L())), ['XYZ-2@api']);
  assert.equal(explain(db, 'ABC-2', L()), 'Blocked by XYZ-2');
  assert.match(explain(db, 'ABC-4', L()), /read as an outcome link, so ABC-1 waits on XYZ-2/);
  db.setIntent('XYZ-2', 'closed');
  assert.ok(['ABC-2@web', 'ABC-4@web'].every(x => ids(plan(db, L())).includes(x)));
  assert.equal(explain(db, 'ABC-3', L()), 'Waits for your answer');
});

test('a running ticket takes a slot of the lane it routes to', () => {
  const db = fresh();
  goal(db, 'ABC-1', { repo: 'web-app' }); for (const n of [2, 3, 4]) kid(db, `ABC-${n}`, 'ABC-1');
  db.startRun({ id: 'ABC-2#1', ticket: 'ABC-2', job: 'build', lane: 'old-lane' }); db.setIntent('ABC-2', 'open');
  assert.deepEqual(ids(plan(db, L())), ['ABC-3@web']);
  assert.equal(explain(db, 'ABC-4', L()), '2nd in web, 2 slots');
  assert.equal(explain(db, 'ABC-2', L()), 'running now');
});

test('a running ticket whose run failed on a place says why it runs at the next one; a lacked try of an earlier version says nothing', () => {
  const db = fresh();
  goal(db, 'ABC-1', { repo: 'web-app' }); kid(db, 'ABC-2', 'ABC-1');
  db.startRun({ id: 'ABC-2#1', ticket: 'ABC-2', job: 'build', lane: 'web' }); db.setIntent('ABC-2', 'open');
  const body = { os: 'linux', repos: ['web-app'], minutes: 90, browser: false, board: false, rewrite: false, vault: false, build: 'r1' };
  db.sheetPut({ machine: OTHER, hash: hashOf(body), body: JSON.stringify(body), sent: true });
  db.tryOpen({ run: 'ABC-2#1', step: 'make', ticket: 'ABC-2', machine: OTHER, sheet: hashOf(body), needs: [], inputs: inputsHash(db, db.ticket('ABC-2')) });
  db.tryEnd(1, 'lacked', 'its job runner refused the step', 'ticket');
  assert.equal(explain(db, 'ABC-2', L()), 'running now');
  db.kvJson('failedat:ABC-2#1', [{ at: 'other', why: 'its job was refused: repo must be one of alpha, beta' }]);
  assert.equal(explain(db, 'ABC-2', L()), 'running now: the other machine could not run it (its job was refused: repo must be one of alpha, beta)');
});

test('outcomeKey: the outcome, else the parent, else the ticket', () => {
  assert.equal(outcomeKey({ id: 'ABC-2', outcome: 'ABC-1', parent: 'ABC-9' }), 'ABC-1');
  assert.equal(outcomeKey({ id: 'ABC-2', outcome: null, parent: 'ABC-1' }), 'ABC-1');
  assert.equal(outcomeKey({ id: 'ABC-1', outcome: null, parent: null }), 'ABC-1');
});

test('a ticket waits while an outcome above it is blocked, however deep it sits', () => {
  const db = fresh();
  goal(db, 'ABC-1'); kid(db, 'ABC-2', 'ABC-1');
  goal(db, 'ABC-3', { blockers: ['ABC-1'] }); kid(db, 'ABC-4', 'ABC-3');
  // A sub-outcome under the blocked outcome, with its own work: the grandchild waits too.
  db.upsertTicket({ id: 'ABC-5', source: 'test', job: 'review', parent: 'ABC-3', outcome: 'ABC-3' }); kid(db, 'ABC-6', 'ABC-5', { outcome: 'ABC-3' });
  assert.deepEqual(ids(plan(db, ALL(5))), ['ABC-2@all']);
  assert.equal(explain(db, 'ABC-4', ALL(5)), 'its outcome ABC-3 is blocked by ABC-1');
  assert.equal(explain(db, 'ABC-6', ALL(5)), 'its outcome ABC-3 is blocked by ABC-1');
  db.setIntent('ABC-2', 'closed'); db.setIntent('ABC-1', 'closed');
  assert.deepEqual(ids(plan(db, layoutOf([{ id: 'all', catchAll: true, slots: 5 }], 5, []))).sort(), ['ABC-4@all', 'ABC-6@all']);
});

test('an outcome that lists its own children as blockers never sets them against each other', () => {
  const db = fresh();
  goal(db, 'ABC-1', { blockers: ['ABC-2', 'ABC-3'] }); kid(db, 'ABC-2', 'ABC-1'); kid(db, 'ABC-3', 'ABC-1');
  assert.deepEqual(ids(plan(db, layoutOf([{ id: 'all', catchAll: true, slots: 5 }], 5, []))).sort(), ['ABC-2@all', 'ABC-3@all']);
});

test('an outcome blocked by its own work never holds that work', () => {
  const db = fresh();
  goal(db, 'ABC-1', { blockers: ['ABC-2'] }); kid(db, 'ABC-2', 'ABC-1');
  assert.deepEqual(ids(plan(db, ALL(5))), ['ABC-2@all']);
});

test('a signed outcome holds every ticket under it, however deep, and taking the sign off lets them go', () => {
  const db = fresh();
  goal(db, 'ABC-1'); kid(db, 'ABC-2', 'ABC-1');
  db.upsertTicket({ id: 'ABC-3', source: 'test', job: 'review', parent: 'ABC-1', outcome: 'ABC-1' }); kid(db, 'ABC-4', 'ABC-3', { outcome: 'ABC-1' });
  goal(db, 'XYZ-1'); kid(db, 'XYZ-2', 'XYZ-1');
  goal(db, 'ABC-1', { intent: 'held', signed: true });
  assert.deepEqual(ids(plan(db, ALL(5))), ['XYZ-2@all']);
  assert.equal(explain(db, 'ABC-4', ALL(5)), 'held: the stop sign on ABC-1');
  // A tracker read that does not name the mark keeps it; the tracker's next state sets it.
  db.upsertTicket({ id: 'ABC-1', source: 'test', title: 'renamed' });
  assert.equal(db.ticket('ABC-1').signed, true);
  goal(db, 'ABC-1', { signed: false });
  assert.deepEqual(ids(plan(db, layoutOf([{ id: 'all', catchAll: true, slots: 5 }], 5, []))).sort(), ['ABC-2@all', 'ABC-4@all', 'XYZ-2@all']);
});

test('explain names the open blocker', () => {
  const db = fresh();
  db.upsertTicket(T('b')); db.upsertTicket(T('a', { blockers: ['b'] }));
  assert.equal(explain(db, 'a', ALL(1)), 'Blocked by b');
});

test('explain says when the ticket waits for an answer', () => {
  const db = fresh();
  db.upsertTicket(T('a'));
  ask(db, 'a', { need: { kind: 'ticket' }, suggestion: 'yes', evidence: 'a test', text: 'which?' });
  db.addEntry({ ticket: 'a', kind: 'answer', round: 1, body: { text: 'this' } });
  ask(db, 'a', { need: { kind: 'ticket' }, suggestion: 'yes', evidence: 'a test', text: 'and?' });
  db.setIntent('a', 'open');
  assert.equal(explain(db, 'a', ALL(1)), 'Waits for your answer');
});

test('explain says when the ticket has no job', () => {
  const db = fresh();
  db.upsertTicket(T('a', { job: null }));
  assert.equal(explain(db, 'a', ALL(1)), 'no job is set');
});

test('explain says a picked ticket starts next, and a later one waits its turn', () => {
  const db = fresh();
  db.upsertTicket(T('a', { rank: 2 })); db.upsertTicket(T('b', { rank: 1 }));
  assert.equal(explain(db, 'a', ALL(1)), 'starts next in all');
  assert.equal(explain(db, 'b', ALL(1)), '2nd in all, 1 slot');
});

test('explain says a missing ticket is missing', () => {
  assert.equal(explain(fresh(), 'nope', ALL(1)), 'no ticket nope');
});

test('a blocker cycle is reported and never loops', () => {
  const db = fresh();
  db.upsertTicket(T('a', { blockers: ['b'] })); db.upsertTicket(T('b', { blockers: ['c'] })); db.upsertTicket(T('c', { blockers: ['a'] }));
  db.upsertTicket(T('d', { blockers: ['a'] }));
  assert.deepEqual(plan(db, ALL(5)), []);
  assert.match(explain(db, 'a', ALL(1)), /^blocker cycle: a → b → c → a$/);
  assert.equal(explain(db, 'd', ALL(1)), 'Blocked by a');
});

test('GET /api/tickets/:id/why returns the plain reason', async () => {
  const db = fresh();
  db.upsertTicket(T('b')); db.upsertTicket(T('a', { blockers: ['b'] }));
  const srv = createApi(db, { lanes: [{ id: 'all', catchAll: true, slots: 1 }], slots: 1 }).listen(0);
  await new Promise(r => srv.once('listening', r));
  try {
    const res = await fetch(`http://127.0.0.1:${srv.address().port}/api/tickets/a/why`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ticket: 'a', why: 'Blocked by b', explain: 'Blocked by b' });
  } finally { srv.close(); }
});

// Property test: random outcomes, lanes, pools and runs; the plan keeps every invariant.
const rng = seed => () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
test('random boards keep the router invariants', () => {
  for (let seed = 1; seed <= 300; seed++) {
    const r = rng(seed);
    const pick = a => a[Math.floor(r() * a.length)];
    const db = open(':memory:', { now: clock() });
    const repos = ['r1', 'r2', 'r3', 'r4'];
    const lanes = [{ id: 'A', key: 'repo', values: ['r1'], slots: Math.floor(r() * 3) }, { id: 'B', key: 'repo', values: ['r2', 'r3'], slots: Math.floor(r() * 3) }];
    if (r() < 0.7) lanes.push({ id: 'C', catchAll: true, slots: Math.floor(r() * 3) });
    const pools = r() < 0.6 ? [{ id: 'P', jobs: ['review'], slots: Math.floor(r() * 2) }] : [];
    const lay = layoutOf(lanes, 0, pools);
    const goals = Array.from({ length: 1 + Math.floor(r() * 4) }, (_, i) => `G-${i}`);
    for (const g of goals) { goal(db, g, { repo: pick(repos), intent: pick(['open', 'open', 'closed']) }); db.placeOutcome(g, { order: Math.floor(r() * 5) }); }
    const kids = Array.from({ length: 2 + Math.floor(r() * 10) }, (_, i) => `K-${i}`);
    for (const k of kids) kid(db, k, pick(goals), { rank: Math.floor(r() * 4), job: pick(['build', 'build', 'review', null]), intent: pick(['open', 'open', 'open', 'closed', 'cancelled', 'open']),
      blockers: kids.filter(o => o !== k && r() < 0.1) });
    const B0 = board(db, lay);
    for (const k of kids) if (r() < 0.15 && !['done', 'stopped'].includes(db.ticket(k).stage) && B0.route(db.ticket(k))) {
      db.startRun({ id: `${k}#r`, ticket: k, job: 'build', lane: B0.route(db.ticket(k)) }); db.setIntent(k, 'open');
    }
    const ctx = `seed ${seed}`;
    const B = board(db, lay);
    const picks = plan(db, lay);
    const used = {};
    for (const x of db.runsIn('running')) used[B.route(db.ticket(x.ticket))] = (used[B.route(db.ticket(x.ticket))] ?? 0) + 1;
    const runningBefore = { ...used };
    assert.equal(new Set(picks.map(p => p.ticket.id)).size, picks.length, ctx);
    for (const p of picks) {
      assert.ok(isReady(db, db.ticket(p.ticket.id)), ctx);
      assert.equal(B.route(p.ticket), p.lane, ctx);
      if (!p.side) used[p.lane] = (used[p.lane] ?? 0) + 1;
    }
    const side = picks.filter(p => p.side).length;
    assert.ok(side <= SIDE_LIMIT, ctx);
    for (const x of [...lay.lanes, ...lay.pools]) if (used[x.id] > (runningBefore[x.id] ?? 0)) assert.ok(used[x.id] <= x.slots, `${ctx}: ${x.id} over its slots`);
    // Work conserving: a ready ticket that is not picked sits in a full lane or pool.
    const picked = new Set(picks.map(p => p.ticket.id));
    for (const id of [...goals, ...kids]) {
      const t = db.ticket(id);
      const why = explain(db, id, lay);
      assert.ok(typeof why === 'string' && why.length > 0, ctx);
      if (B.unplaced(t) && !['done', 'stopped'].includes(t.stage) && !picked.has(id)) { if (isReady(db, t) && B.route(t)) assert.equal(why, UNPLACED_WHY, ctx); }
      else if (picked.has(id)) assert.match(why, /^starts next in /, ctx);
      else if (isReady(db, t) && B.route(t) && SIDE_JOBS.has(t.job)) {
        const off = [...lay.lanes, ...lay.pools].find(x => x.id === B.route(t)).slots === 0;
        assert.ok(off || side === SIDE_LIMIT, `${ctx}: ${id} left out of a free side place`);
        assert.match(why, off ? /has 0 slots: it starts nothing/ : /^waits: \d+ of 3 side jobs run/, ctx);
      } else if (isReady(db, t) && B.route(t)) {
        assert.ok((used[B.route(t)] ?? 0) >= lay[lay.lanes.some(l => l.id === B.route(t)) ? 'lanes' : 'pools'].find(x => x.id === B.route(t)).slots, `${ctx}: ${id} left out of a free slot`);
        assert.match(why, /^\d+(st|nd|rd|th) in \w+, \d+ slots?(; it no longer waits on [\w, -]+: cancelled)?$/, `${ctx}: ${id} ${why}`);
      }
    }
    db.close();
  }
});

test('a run that only re-checks its wait holds no slot, and a run that works does', () => {
  const db = fresh();
  db.upsertTicket(T('w', { intent: 'open' })); db.upsertTicket(T('x')); db.upsertTicket(T('y'));
  // The controller marks a waiting run running while its job checks the wait; the wait step stays 'waiting'.
  db.startRun({ id: 'w#1', ticket: 'w', job: 'build', ttl: 1000 });
  db.setStep('w#1', 'build/make', 'done', 'ok');
  db.setStep('w#1', 'build/merged', 'waiting', { until: { kind: 'event', events: [] } });
  assert.deepEqual(plan(db, ALL(1)).map(p => p.ticket.id), ['x']);
  // Once the wait has passed and a later step works, the run holds its slot again.
  db.setStep('w#1', 'build/merged', 'done', true);
  assert.deepEqual(plan(db, ALL(1)), []);
});

test('a ticket with an open run is never started twice', () => {
  for (const state of ['running', 'waiting', 'interrupted', 'cancelling']) {
    const db = fresh();
    db.upsertTicket(T('r', { intent: 'open' })); db.upsertTicket(T('x'));
    db.startRun({ id: 'r#1', ticket: 'r', job: 'build', ttl: 1000 });
    db.moveRun('r#1', ['running'], state);
    if (state === 'running') db.setStep('r#1', 'build/merged', 'waiting', { until: { kind: 'event', events: [] } }); // a wait re-check: no slot, and still not started again
    // A stopped run (cancelling) holds its slot until its job has ended, so x waits too; r is never started again in any state.
    assert.deepEqual(plan(db, ALL(2)).map(p => p.ticket.id), state === 'cancelling' ? [] : ['x'], state);
  }
});

test('a fresh plan: work placed ahead takes the slot, equal work never swaps, a build the tracker closed keeps its slot', () => {
  const db = fresh();
  const lay = layoutOf([{ id: 'all', catchAll: true, slots: 1 }], 0, []);
  db.upsertTicket(T('low', { outcome: 'b' }));
  db.startRun({ id: 'low#1', ticket: 'low', job: 'build', ttl: 1000 }); db.setIntent('low', 'open');
  db.upsertTicket(T('peer', { outcome: 'b' }));
  assert.deepEqual(ideal(db, lay).map(p => p.ticket.id), ['low'], 'at a tie the running build stays');
  db.upsertTicket(T('high', { outcome: 'a' }));
  assert.deepEqual(ideal(db, lay).map(p => p.ticket.id), ['low'], 'work behind it waits');
  db.placeOutcome('a', { order: 0 });
  assert.deepEqual(ideal(db, lay).map(p => p.ticket.id), ['high'], 'work placed ahead takes the slot');
  db.setStep('low#1', 'pr', 'done', 'https://example.invalid/o/r/pull/1'); // the build opened its pull request
  db.setPr('low#1', 1);
  db.setIntent('low', 'closed');
  assert.deepEqual(ideal(db, lay), [], 'a build whose ticket the tracker closed keeps its slot');
});

test('explain names a held intent and an open billing question, never a queue position', () => {
  const db = fresh();
  db.upsertTicket(T('H-1', { repo: 'web-app', intent: 'held' }));
  db.upsertTicket(T('B-1', { repo: 'api-svc' }));
  db.upsertTicket(T('A-1', { repo: 'api-svc', intent: 'cancelled' }));
  db.addEntry({ ticket: 'A-1', kind: 'finding', key: 'billing:api-svc:1', body: { repo: 'api-svc', round: 1, error: 'billing' } });
  const lx = L();
  assert.match(explain(db, 'H-1', lx), /held/);
  assert.match(explain(db, 'B-1', lx), /billing/);
  assert.equal(isReady(db, db.ticket('B-1')), false);
});

test('a billing hold lifts once the owner answers, and planning writes nothing', async () => {
  const { runJob } = await import('../src/runner.mjs');
  const db = fresh();
  db.upsertTicket(T('B-1', { repo: 'api-svc', intent: 'open' }));
  const runbook = { id: 'b', steps: [{ id: 'checks', kind: 'wait', until: 'c' }] };
  const waits = { c: () => { throw Object.assign(new Error('checks refused: payments failed'), { kind: 'billing' }); } };
  await runJob(db, { run: 'r1', runbook, ticket: db.ticket('B-1'), waits, adapters: { tracker: { comment: async () => {} } } });
  assert.deepEqual(db.alarms(), [], 'the hold is one record: the finding entry');
  assert.ok(billingHold(db, 'api-svc'));
  db.addEntry({ ticket: 'B-1', kind: 'answer', round: 1, body: { choice: 'Billing fixed' } });
  const seen = []; db.on('change', k => seen.push(k));
  ideal(db, L());
  assert.equal(billingHold(db, 'api-svc'), null, 'answered: the hold lifts');
  assert.deepEqual(seen, [], 'a read of the plan writes nothing');
});

test('a blocker borrows the rank of the higher lane it holds up', () => {
  const db = fresh();
  // Lanes by label share one machine slot: a lane's rank orders the picks.
  const lanes = layoutOf([{ id: 'top', slots: 1, rank: 10 }, { id: 'mid', slots: 1, rank: 5 }, { id: 'low', slots: 1, rank: 0 }], 1);
  goal(db, 'A-1', { labels: ['stream:top'] }); kid(db, 'A-2', 'A-1', { blockers: ['L-2'] });
  goal(db, 'M-1', { labels: ['stream:mid'] }); kid(db, 'M-2', 'M-1');
  goal(db, 'L-1', { labels: ['stream:low'] }); kid(db, 'L-2', 'L-1');
  assert.deepEqual(ids(plan(db, lanes)), ['L-2@low'], 'the blocker of a top-lane ticket goes before the mid lane');
  db.setIntent('L-2', 'closed');
  assert.deepEqual(ids(plan(db, lanes)), ['L-1@low', 'A-2@top'], 'the review of L-1 takes no slot');
});

const WIDE = layoutOf([{ id: 'all', catchAll: true, slots: 5 }], 5, []);

test('open work behind a finished blocker holds what comes after it, however far back', () => {
  const db = fresh();
  goal(db, 'ABC-1'); kid(db, 'ABC-2', 'ABC-1');                              // first, still open
  goal(db, 'ABC-3', { blockers: ['ABC-1'], intent: 'closed' });              // finished, then linked after ABC-1
  goal(db, 'ABC-4', { blockers: ['ABC-3'], intent: 'closed' });              // finished too
  goal(db, 'ABC-5', { blockers: ['ABC-4'] }); kid(db, 'ABC-6', 'ABC-5');     // held through both
  goal(db, 'ABC-7'); kid(db, 'ABC-8', 'ABC-7', { blockers: ['ABC-3'] });     // a ticket's own blocker too
  assert.equal(db.ticket('ABC-3').stage, 'done');
  assert.deepEqual(plan(db, WIDE).map(p => p.ticket.id), ['ABC-2']);
  assert.equal(explain(db, 'ABC-6', WIDE), 'its outcome ABC-5 is blocked by ABC-1');
  assert.equal(explain(db, 'ABC-8', WIDE), 'Blocked by ABC-1');
});

test('finished work behind a blocker, and the ticket itself behind one, hold nothing', () => {
  const db = fresh();
  goal(db, 'ABC-1', { intent: 'closed' });
  goal(db, 'ABC-3', { blockers: ['ABC-1'], intent: 'closed' });
  goal(db, 'ABC-5', { blockers: ['ABC-3'] }); kid(db, 'ABC-6', 'ABC-5');
  // A finished card wired back to the ticket it unblocks is a loop, not a hold.
  goal(db, 'ABC-7', { blockers: ['ABC-8'], intent: 'closed' });
  kid(db, 'ABC-8', 'ABC-5', { blockers: ['ABC-7'] });
  assert.deepEqual(plan(db, WIDE).map(p => p.ticket.id).sort(), ['ABC-6', 'ABC-8']);
});

test('a build whose pull request wakes to re-check its wait holds no slot, so the wake never withdraws other work', () => {
  const db = fresh();
  const lay = layoutOf([{ id: 'all', catchAll: true, slots: 1 }], 0, []);
  const RB = { id: 'build', steps: [{ id: 'make', kind: 'agent' }, { id: 'pr', kind: 'code' }, { id: 'merged', kind: 'wait' }] };
  db.upsertTicket(T('ahead', { outcome: 'a' })); db.placeOutcome('a', { order: 0 });
  db.startRun({ id: 'ahead#1', ticket: 'ahead', job: 'build', ttl: 1000, runbook: RB });
  db.setStep('ahead#1', 'build/make', 'done', { status: 'done' }); db.setStep('ahead#1', 'build/pr', 'done', 'u'); db.setPr('ahead#1', 1);
  db.setStep('ahead#1', 'build/merged', 'waiting', { until: { kind: 'event', events: [] } });
  db.upsertTicket(T('behind', { outcome: 'b' })); db.placeOutcome('b', { order: 1 });
  db.startRun({ id: 'behind#1', ticket: 'behind', job: 'build', ttl: 1000, runbook: RB });
  db.setStep('behind#1', 'build/make', 'running');
  // A check event wakes the merge wait: its step runs again.
  db.setStep('ahead#1', 'build/merged', 'running');
  assert.deepEqual(workingRuns(db).map(r => r.id), ['behind#1'], 'the re-check holds no slot');
  assert.deepEqual(ideal(db, lay).map(p => p.ticket.id), ['behind'], 'the running build keeps its slot');
  // Checks failed: the agent step goes again, and that is work that holds a slot.
  db.setStep('ahead#1', 'build/make', 'redo');
  assert.deepEqual(workingRuns(db).map(r => r.id).sort(), ['ahead#1', 'behind#1']);
});

test('the hold context is read once for each change of the board and a write gives the next caller a fresh one', () => {
  const db = fresh();
  db.upsertTicket(T('a'));
  let reads = 0;
  const keyed = db.keyed;
  db.keyed = p => { reads++; return keyed(p); };
  const first = holdContext(db), second = holdContext(db);
  const once = reads;
  assert.ok(once > 0, 'the first caller reads');
  assert.equal(reads, once, 'the second caller reads nothing');
  assert.notEqual(first, second, 'each caller owns its copy');
  second.gate = 'plan';
  assert.equal(holdContext(db).gate, undefined, 'a copy never leaks into the next caller');
  db.upsertTicket(T('b', { blockers: ['a'] }));
  assert.ok(holdContext(db).byId.has('b'), 'a write drops the shared pass');
  assert.ok(reads > once);
  db.keyed = keyed;
});
