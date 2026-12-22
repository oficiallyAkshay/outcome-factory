// A ticket that watches a long job waits for it and never files a copy of itself (src/look-again.mjs). Live, 2026-12-22: a build that
// watched a job of about 10 hours ended done with "the job still runs" open; the engine closed it and filed that part as a new ticket,
// and nine minutes later that ticket did the same. Each pass took a slot and an agent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { runJob } from '../src/runner.mjs';
import { workingRuns, explainer } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { parseResult, CONTRACT } from '../adapters/agent/result.mjs';
import { LOOK, LOOK_BASE_MS, stillRuns } from '../src/look-again.mjs';
import { ownPart } from '../src/build-findings.mjs';

const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/b.md' }] };
const LANES = [{ id: 'main', catchAll: true, slots: 1 }];
const RUNS = 'Started the archive export on the job service and checked its first hour of output. Tests: export 6/6. Not done: the job still runs, about 10 hours in all.';
const idle = async () => { for (let i = 0; i < 20; i++) await new Promise(ok => setTimeout(ok, 5)); };

// One work stream with one slot. W-1 watches the long job; N-2, another build of the same outcome, comes once W-1 has started.
function world(answers) {
  let t = 1_000_000_000;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'O', source: 'local', title: 'The archive moves to the new store', body: 'Goal\n\n## Done when\n- The archive is in the new store', job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'W-1', parent: 'O', source: 'local', title: 'Export the archive and watch the job to its end', body: 'Run it.\n\n## Done when\n- The export job ends and its output is in the new store', job: 'build', intent: 'open', line: 1 });
  const s = { db, told: [], starts: { 'W-1': 0, 'N-2': 0 }, add: ms => (t += ms) };
  s.adapters = {
    tracker: local({ db }),
    agent: { run: async ({ ticket, instructions }) => {
      s.starts[ticket.id]++;
      if (ticket.id !== 'W-1') return 'built';
      s.told.push(instructions.join('\n'));
      const a = answers[Math.min(s.starts['W-1'] - 1, answers.length - 1)];
      return typeof a === 'function' ? a() : { status: 'done', result: a };
    } },
  };
  s.ctl = createController(db, { lanes: LANES, slots: 1, runbooks: { build: BUILD }, code: {}, adapters: s.adapters, policy: {} });
  s.turn = async () => { await s.ctl.tick(); await idle(); };
  s.filed = () => db.children('O').filter(x => !['W-1', 'N-2'].includes(x.id));
  s.another = () => db.upsertTicket({ id: 'N-2', parent: 'O', source: 'local', title: 'Point the readers at the new store', job: 'build', intent: 'open', line: 1 });
  s.held = () => db.waitingStep(db.runsOf('W-1').find(r => r.state === 'waiting')?.id);
  return s;
}

test('a build whose only open part is "the job still runs" waits with a next look, files no ticket and holds no slot', async () => {
  const s = world([RUNS, RUNS, 'The export job ended and its output is in the new store. Tests: export 6/6.']), { db } = s;
  await s.turn();
  assert.equal(s.starts['W-1'], 2, 'sent back once for the wait, then it named the part again');
  assert.match(s.told[1], /names as open only that something still runs: "the job still runs, about 10 hours in all"/);
  assert.match(s.told[1], /"waitsFor":"look-again" and "lookIn"/);
  const held = s.held();
  assert.ok(held, 'the ticket waits on its step');
  assert.equal(held.output.until.kind, 'time');
  assert.equal(held.output.until.at, db.now() + LOOK_BASE_MS, 'the next look is in 30 minutes');
  assert.deepEqual(s.filed(), [], 'no ticket is filed');
  assert.notEqual(db.ticket('W-1').intent, 'closed');
  assert.match(db.entries('W-1', 'note').at(-1).body.text, /Waits to look again in 30 minutes: the job still runs.*holds no slot/);
  assert.match(explainer(db, layoutOf(LANES))(db.ticket('W-1')), /^looks again at \d\d:\d\d UTC at what still runs: the job still runs/);
  // The one slot is free: another build runs while W-1 waits.
  assert.deepEqual(workingRuns(db).map(r => r.ticket), []);
  s.another();
  await s.turn();
  assert.equal(db.runsOf('N-2')[0]?.state, 'done', 'the other build ran in the one slot');
  assert.equal(s.starts['W-1'], 2, 'no look before its time');
  // The look comes: the same run goes on, told what to look at, and closes when the job has ended.
  s.add(LOOK_BASE_MS + 1);
  await s.turn();
  assert.equal(s.starts['W-1'], 3);
  assert.match(s.told[2], /It is time for look 1: you waited for what still ran \(the job still runs/);
  assert.equal(db.runsOf('W-1').length, 1, 'the same run went on');
  assert.equal(db.runsOf('W-1')[0].state, 'done');
  assert.deepEqual(s.filed(), []);
});

test('each look the engine sets itself is longer than the one before', async () => {
  const s = world([RUNS]), { db } = s;
  await s.turn();
  assert.equal(s.held().output.until.at - db.now(), LOOK_BASE_MS);
  s.add(LOOK_BASE_MS + 1);
  await s.turn();
  assert.equal(s.held().output.look.n, 2);
  assert.equal(s.held().output.until.at - db.now(), 2 * LOOK_BASE_MS);
  assert.deepEqual(s.filed(), []);
});

test('a build that ends waiting with "look-again" and "lookIn" looks again after those minutes', async () => {
  const wait = () => { throw Object.assign(new Error('agent waiting'), { kind: 'fatal', waiting: { on: [], condition: LOOK, lookIn: 90, reason: 'the export job runs until about 22:00' } }); };
  const s = world([wait, 'The export job ended. Tests: export 6/6.']), { db } = s;
  await s.turn();
  assert.equal(s.starts['W-1'], 1, 'nothing is sent back');
  assert.equal(s.held().output.until.at, db.now() + 90 * 60_000);
  assert.deepEqual(db.ticket('W-1').blockers ?? [], [], 'nothing is linked');
  s.add(90 * 60_000 + 1);
  await s.turn();
  assert.equal(db.runsOf('W-1')[0].state, 'done');
  assert.deepEqual(s.filed(), []);
});

test('the RESULT line takes the look, and the prompt says when to use it', () => {
  const r = parseResult('RESULT: {"status":"waiting","result":"the job runs","waitsFor":"look-again","lookIn":120}');
  assert.equal(r.waitsFor, LOOK);
  assert.equal(r.lookIn, 120);
  assert.match(CONTRACT, /When the only part left is that something still runs .*"waitsFor": "look-again" and "lookIn"/);
});

// A ticket the engine filed from a part left undone: its title and Done when are that part.
function filedOne(result) {
  const db = open(':memory:'), told = [];
  db.upsertTicket({ id: 'O', source: 'local', title: 'The archive moves', job: 'review', intent: 'open' });
  for (const [id, part] of [['C-3', 'the export of the archive finishes and is checked'], ['C-4', 'the job still runs, about 10 hours in all']])
    db.upsertTicket({ id, parent: 'O', source: 'local', title: `Build what W-1 left undone: ${part}`, body: `W-1 closed with this part of its Done when not built: ${part}.\n\nLeft undone by W-1 (Export the archive).\n\n## Done when\n- ${part}`, job: 'build', intent: 'open', line: 1 });
  const go = async id => {
    db.startRun({ id: `${id}#1`, ticket: id, job: 'build' });
    const agent = { run: async ({ instructions }) => { told.push(instructions.join('\n')); return { status: 'done', result: result(id) }; } };
    return runJob(db, { run: `${id}#1`, runbook: BUILD, ticket: db.ticket(id), code: {}, waits: {}, adapters: { tracker: local({ db }), agent } });
  };
  return { db, go, told, filed: () => db.children('O').filter(x => !['C-3', 'C-4'].includes(x.id)) };
}

test('a ticket filed from a part left undone that ends with the same part open stays open and files nothing', async () => {
  const s = filedOne(id => (id === 'C-3' ? 'Checked the first half. Not done: the export of the archive finishes and is checked.' : 'Looked at the job. Not done: the job still runs, about 10 hours in all.'));
  for (const id of ['C-3', 'C-4']) {
    const res = await s.go(id);
    assert.equal(res.state, 'waiting', `${id} stays open`);
    assert.equal(s.db.waitingStep(`${id}#1`)?.output.until.kind, 'time', `${id} waits for its next look`);
    assert.deepEqual(s.filed(), [], `${id} files nothing`);
  }
  assert.match(s.told[1], /say the same as this ticket's own Done when: "the export of the archive finishes and is checked"/);
});

test('a part that is other work is still filed beside a part that still runs, and the ticket waits for the one that runs', async () => {
  const s = world(['Started the export. Not built: the size report page for the archive. Still open: the job still runs.']), { db } = s;
  await s.turn();
  const kids = s.filed();
  assert.equal(kids.length, 1);
  assert.match(kids[0].title, /size report page for the archive/);
  assert.ok(s.held(), 'the ticket waits');
});

test('what reads as still running, and as the same as the ticket', () => {
  for (const p of ['the job still runs', 'the backup is still in progress', 'the import has not finished yet', 'the deploy is running']) assert.ok(stillRuns(p), p);
  for (const p of ['the findings page', 'the export badge', 'the runs page shows each job']) assert.ok(!stillRuns(p), p);
  const t = { title: 'Build what W-1 left undone: the export of the archive finishes', body: '## Done when\n- the export of the archive finishes' };
  assert.ok(ownPart(t, 'the export of the archive finishes'));
  assert.ok(!ownPart(t, 'the size report page'));
  assert.ok(!ownPart({ title: 'Find and fix every fault on the desk', body: '' }, 'the findings page, the second reviewer\'s walk'));
});
