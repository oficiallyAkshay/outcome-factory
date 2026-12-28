// A build that needs a moment with no run in progress on the other machine says "waitsFor": "no-remote-run" (src/quiet-wait.mjs).
// Before, it could only name the tickets that ran there: two of them sat under other outcomes, so its whole outcome was blocked by
// outcomes that watch for weeks, and the outcome's other builds stopped with no question asked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { runJob } from '../src/runner.mjs';
import { holdReason, explainer } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { parseResult, CONTRACT } from '../adapters/agent/result.mjs';
import { QUIET, QUIET_LOOK_MS, farRuns } from '../src/quiet-wait.mjs';
import { PLACE } from '../adapters/agent/remote.mjs';

const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/b.md' }] };
const LANES = [{ id: 'main', catchAll: true, slots: 4 }];
const FAR = { slots: 3, repos: ['app'], timeoutMin: 120 };
const waits = w => { throw Object.assign(new Error('agent waiting'), { kind: 'fatal', waiting: { reason: 'the job service restarts only with no job in it', ...w } }); };
const idle = async () => { for (let i = 0; i < 20; i++) await new Promise(ok => setTimeout(ok, 5)); };

// Two outcomes. T-1 and A-2 are builds of outcome A. B-1 is a build of outcome B and runs on the other machine until the test lets it
// end. All three go to the other machine, the first place of the rule, which has a slot for each. T-1 waits for a quiet moment there at its first start.
function world({ ask = () => waits({ on: [], condition: QUIET }) } = {}) {
  let t = 1_000_000_000;
  const db = open(':memory:', { now: () => t });
  for (const [id, parent, repo] of [['A', null], ['B', null], ['T-1', 'A'], ['A-2', 'A'], ['B-1', 'B', 'app']])
    db.upsertTicket({ id, parent, source: 'local', title: id, job: parent ? 'build' : 'review', intent: 'open', ...(repo && { repo }) });
  const s = { db, starts: { 'T-1': 0, 'A-2': 0, 'B-1': 0 }, told: [], links: [], add: ms => (t += ms) };
  const far = new Promise(ok => (s.endFar = ok));
  // Every link the engine writes in the tracker is seen here (the runner takes the tracker of its own database through forDb).
  const spied = tr => ({ ...tr, forDb: d => spied(tr.forDb?.(d) ?? tr), block: async (b, w) => { s.links.push(`${w} waits on ${b}`); return tr.block?.(b, w); } });
  s.adapters = {
    tracker: spied(local({ db })),
    agent: { remoteSlots: FAR, run: async ({ ticket, instructions }) => {
      s.starts[ticket.id]++;
      if (ticket.id === 'B-1') { await far; return 'built'; }
      if (ticket.id === 'T-1') { s.told.push(instructions.join('\n')); if (s.starts['T-1'] === 1) return ask(); }
      return 'built';
    } },
  };
  s.ctl = createController(db, { lanes: LANES, slots: 4, runbooks: { build: BUILD }, code: {}, adapters: s.adapters, policy: {} });
  s.turn = async () => { await s.ctl.tick(); await idle(); };
  s.blockers = () => db.tickets().filter(x => (x.blockers ?? []).length).map(x => `${x.id}: ${x.blockers.join(', ')}`);
  s.held = () => db.waitingStep(db.runsOf('T-1').find(r => r.state === 'waiting')?.id);
  return s;
}

test('the RESULT line takes a wait for a condition, and the prompt says when to use which', () => {
  assert.equal(parseResult('RESULT: {"status":"waiting","result":"needs the machine free","waitsFor":"no-remote-run"}').waitsFor, QUIET);
  assert.match(CONTRACT, /Name tickets only when the work needs their result\./);
  assert.match(CONTRACT, /"waitsFor": "no-remote-run" and no "waitsOn"/);
  assert.match(CONTRACT, /holds this ticket alone, links nothing/);
});

test('a build that waits for no remote run in progress is held alone: no blocker anywhere, and its outcome keeps running', async () => {
  const s = world(), { db } = s;
  await s.turn();
  assert.equal(db.kv(`${PLACE}${db.runsOf('B-1')[0].id}`), 'remote', 'the run of the other outcome is on the other machine');
  assert.equal(s.starts['T-1'], 1);
  assert.equal(s.held()?.output.until.kind, 'event', 'the run is held on its step');
  assert.deepEqual(s.held().output.until.events, [QUIET]);
  assert.deepEqual(s.blockers(), [], 'no ticket and no outcome has a blocker');
  assert.deepEqual(s.links, [], 'nothing is linked in the tracker');
  assert.equal(db.openQuestion('T-1'), null, 'nothing is asked');
  assert.notEqual(holdReason(db, db.ticket('A-2'))?.code, 'blocked', 'the other ticket of its outcome is not blocked');
  assert.equal(db.runsOf('A-2')[0]?.state, 'done', 'and its build ran to the end');
  assert.match(db.entries('T-1', 'note').at(-1).body.text, /Waits for a moment with no run in progress on the other machine: the job service restarts.*Only this ticket is held/);
  assert.equal(explainer(db, layoutOf(LANES))(db.ticket('T-1')), 'waits for a moment with no run in progress on the other machine');
  s.endFar();
  await idle();
});

test('the tickets it also names get no link when it waits for the condition', async () => {
  const s = world({ ask: () => waits({ on: ['B-1'], condition: QUIET }) });
  await s.turn();
  assert.ok(s.held());
  assert.deepEqual(s.blockers(), []);
  assert.deepEqual(s.links, []);
  s.endFar();
  await idle();
});

test('that ticket starts again by itself when no remote run is in progress', async () => {
  const s = world(), { db } = s;
  await s.turn();
  assert.equal(s.starts['T-1'], 1);
  // A look while the other run is still in progress: the step is not started, and it waits for the next look.
  s.add(QUIET_LOOK_MS + 1);
  await s.turn();
  assert.equal(s.starts['T-1'], 1, 'no agent is started while a run is in progress there');
  assert.equal(s.held().output.until.at, db.now() + QUIET_LOOK_MS);
  // The other run ends. At the next look the step runs again, with no answer from anybody.
  s.endFar();
  await idle();
  assert.equal(db.runsOf('B-1')[0].state, 'done');
  await s.turn();
  assert.equal(s.starts['T-1'], 1, 'not before its look is due');
  s.add(QUIET_LOOK_MS + 1);
  await s.turn();
  assert.equal(s.starts['T-1'], 2, 'the step ran again');
  assert.match(s.told[1], /No other run is in progress on the other machine now/);
  assert.equal(db.runsOf('T-1').at(-1).state, 'done');
  assert.equal(db.runsOf('T-1').length, 1, 'the same run went on');
  assert.deepEqual(s.blockers(), []);
});

test('a wait for a moment that is already here goes back to the agent, and so does an unknown condition', async () => {
  const run = async (adapters, w) => {
    const db = open(':memory:'), told = [];
    db.upsertTicket({ id: 'T-1', source: 'local', title: 'T-1', job: 'build', intent: 'open' });
    db.startRun({ id: 'r', ticket: 'T-1', job: 'build' });
    const agent = { ...adapters, run: async ({ instructions }) => { told.push(instructions.join('\n')); return told.length === 1 ? waits(w) : 'built'; } };
    const res = await runJob(db, { run: 'r', runbook: BUILD, ticket: db.ticket('T-1'), code: {}, waits: {}, adapters: { tracker: local({ db }), agent } });
    return { res, told, db };
  };
  const free = await run({ remoteSlots: FAR }, { on: [], condition: QUIET });
  assert.equal(free.res.state, 'done');
  assert.match(free.told[1], /no other run is in progress on the other machine now, so the moment is here/);
  assert.deepEqual(farRuns(free.db, 'r'), []);
  const none = await run({}, { on: [], condition: QUIET });
  assert.match(none.told[1], /this engine sends no run to another machine/);
  const odd = await run({ remoteSlots: FAR }, { on: [], condition: 'a free disk' });
  assert.match(odd.told[1], /"waitsFor" takes only "no-remote-run"/);
});

test('a wait on the result of a ticket under another outcome still puts the link on the outcome', async () => {
  const s = world({ ask: () => waits({ on: ['B-1'] }) }), { db } = s;
  await s.turn();
  assert.deepEqual(db.ticket('T-1').blockers ?? [], [], 'no ticket link');
  assert.deepEqual(db.ticket('A').blockers, ['B'], 'the outcome link');
  assert.deepEqual(s.links, ['A waits on B']);
  assert.equal(db.runsOf('T-1')[0].end_reason, 'withdrawn');
  assert.match(db.entries('T-1', 'note').at(-1).body.text, /the whole outcome waits: A waits on B/);
  assert.equal(holdReason(db, db.ticket('T-1'))?.code, 'blocked', 'everything under the outcome waits');
  s.endFar();
  await idle();
});
