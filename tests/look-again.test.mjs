// A ticket that watches a long job waits for it and never files a copy of itself (src/look-again.mjs). Live, 2026-12-22: a build that
// watched a job of about 10 hours ended done with "the job still runs" open; the engine closed it and filed that part as a new ticket,
// and nine minutes later that ticket did the same. Each pass took a slot and an agent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { runJob } from '../src/runner.mjs';
import { workingRuns, explainer } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { parseResult, CONTRACT } from '../adapters/agent/result.mjs';
import { LOOK, LOOK_BASE_MS, LOOK_BACK, lookCame, namesOwner, ownerQuestion } from '../src/look-again.mjs';
import { builtins } from '../src/steps.mjs';
import { missingOf } from '../src/build-findings.mjs';
import { writeProofs } from '../src/proof-write.mjs';
import { releaseOldLookHolds, releaseOldLandingHolds } from '../src/step-fails.mjs';

const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/b.md' }] };
const LANES = [{ id: 'main', catchAll: true, slots: 1 }];
const RUNS = { result: 'Started the archive export on the job service and checked its first hour of output. Tests: export 6/6.', leftOut: [{ line: 1, part: 'the job still runs, about 10 hours in all', state: 'running' }] };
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
      return typeof a === 'function' ? a() : { status: 'done', ...(typeof a === 'string' ? { result: a, met: [{ line: 1, evidence: 'read back' }] } : a) };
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
  assert.match(s.told[1], /"waitsFor":"look-again", "lookIn": the minutes until it is worth a look again and "watches"/);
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
  const wait = () => { throw Object.assign(new Error('agent waiting'), { kind: 'fatal', waiting: { on: [], condition: LOOK, lookIn: 90, reason: 'the export job runs until about 22:00', watches: { type: 'process', pid: process.pid } } }); };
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

test('a look-again with no typed thing is sent back once with the field to give, then the engine sets the look itself', async () => {
  const bare = () => { throw Object.assign(new Error('agent waiting'), { kind: 'fatal', waiting: { on: [], condition: LOOK, lookIn: 90, reason: 'the export job runs', watches: 'the export job' } }); };
  const s = world([bare, bare, 'The export job ended. Tests: export 6/6.']), { db } = s;
  await s.turn();
  assert.equal(s.starts['W-1'], 2, 'sent back once');
  assert.match(s.told[1], /Give "watches": what the look is for/);
  assert.ok(!s.held()?.output.failure, 'the second bare answer is no fault');
  assert.equal(s.held().output.thing.type, 'time', 'the engine names the time');
  assert.equal(s.held().output.until.at, db.now() + 90 * 60_000, 'held for the minutes the build gave');
  s.add(90 * 60_000 + 1);
  await s.turn();
  assert.equal(db.runsOf('W-1')[0].state, 'done', 'the run ends without the fault and asks nothing');
  assert.deepEqual(s.filed(), []);
});

test('a look-again on a process that has already ended is refused with the news', async () => {
  const gone = () => { throw Object.assign(new Error('agent waiting'), { kind: 'fatal', waiting: { on: [], condition: LOOK, lookIn: 90, reason: 'the export job runs', watches: { type: 'process', pid: 2147483000 } } }); };
  const s = world([gone, 'The job had ended. Tests: export 6/6.']);
  await s.turn();
  assert.equal(s.starts['W-1'], 2);
  assert.match(s.told[1], /what you watch has ended: process 2147483000 has already ended/);
  assert.equal(s.db.runsOf('W-1')[0].state, 'done');
});

test('a look-again on an ended process given again after its send-back is no fault: the engine sets the look itself', async () => {
  const gone = () => { throw Object.assign(new Error('agent waiting'), { kind: 'fatal', waiting: { on: [], condition: LOOK, lookIn: 90, reason: 'the export job runs', watches: { type: 'process', pid: 2147483000 } } }); };
  const s = world([gone, gone, 'The job had ended. Tests: export 6/6.']), { db } = s;
  await s.turn();
  assert.equal(s.starts['W-1'], 2, 'sent back once');
  assert.ok(!s.held()?.output.failure, 'the second answer is no fault and asks nothing');
  assert.equal(s.held().output.thing.type, 'time', 'the engine names the time');
  assert.deepEqual(s.filed(), []);
});

test('the RESULT line takes the look, and the prompt says when to use it', () => {
  const r = parseResult('RESULT: {"status":"waiting","result":"the job runs","waitsFor":"look-again","lookIn":120}');
  assert.equal(r.waitsFor, LOOK);
  assert.equal(r.lookIn, 120);
  assert.match(CONTRACT, /When the only part left is that something still runs .*"waitsFor": "look-again", "lookIn": the minutes until the next look, and "watches"/);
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

// A ticket the engine filed from a part left undone: its title and Done when are that part.
function filedOne(result) {
  const db = open(':memory:'), told = [];
  db.upsertTicket({ id: 'O', source: 'local', title: 'The archive moves', job: 'review', intent: 'open' });
  for (const [id, part] of [['C-3', 'the export of the archive finishes and is checked'], ['C-4', 'the job still runs, about 10 hours in all']])
    db.upsertTicket({ id, parent: 'O', source: 'local', title: `Build what W-1 left undone: ${part}`, body: `W-1 closed with this part of its Done when not built: ${part}.\n\nLeft undone by W-1 (Export the archive).\n\n## Done when\n- ${part}`, job: 'build', intent: 'open', line: 1 });
  const go = async id => {
    db.startRun({ id: `${id}#1`, ticket: id, job: 'build' });
    const agent = { run: async ({ instructions }) => { told.push(instructions.join('\n')); return { status: 'done', ...result(id) }; } };
    return runJob(db, { run: `${id}#1`, runbook: BUILD, ticket: db.ticket(id), code: {}, waits: {}, adapters: { tracker: local({ db }), agent } });
  };
  return { db, go, told, filed: () => db.children('O').filter(x => !['C-3', 'C-4'].includes(x.id)) };
}

test('a ticket filed from a part left undone that ends with the same part open stays open and files nothing', async () => {
  const s = filedOne(id => (id === 'C-3' ? { result: 'Checked the first half.', leftOut: [{ line: 1, part: 'the export of the archive finishes and is checked', state: 'own' }] } : { result: 'Looked at the job.', leftOut: [{ line: 1, part: 'the job still runs, about 10 hours in all', state: 'running' }] }));
  for (const id of ['C-3', 'C-4']) {
    const res = await s.go(id);
    assert.equal(res.state, 'waiting', `${id} stays open`);
    assert.equal(s.db.waitingStep(`${id}#1`)?.output.until.kind, 'time', `${id} waits for its next look`);
    assert.deepEqual(s.filed(), [], `${id} files nothing`);
  }
  assert.match(s.told[1], /say the same as this ticket's own Done when: "the export of the archive finishes and is checked"/);
});

test('a part that is other work is stored for the review beside a part that still runs, and the ticket waits for the one that runs', async () => {
  const s = world([{ result: 'Started the export.', leftOut: [{ line: 1, part: 'the size report page for the archive', state: 'new', repo: 'desk' }, { line: 1, part: 'the job still runs', state: 'running' }] }]), { db } = s;
  await s.turn();
  assert.deepEqual(s.filed(), []);
  assert.deepEqual(missingOf(db, 'W-1').missing.map(m => m.part), ['the size report page for the archive']);
  assert.ok(s.held(), 'the ticket waits');
});

// A look that needs the merge comes after it (live, 2026-12-22): two finished builds stood still for about an hour, each waiting in
// its build step for a release or a job that could only move once its own change merged, and the merge comes after that step.
const SHIPS = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/b.md' },
  { id: 'land', kind: 'agent', index: '/b.md', session: 'make', when: 'github.unlanded' },
  { id: 'landed', kind: 'wait', until: 'github.pr.merged', onConflict: 'land' }] };
const lookWait = (lookIn, reason) => () => { throw Object.assign(new Error('agent waiting'), { kind: 'fatal', waiting: { on: [], condition: LOOK, lookIn, reason, watches: { type: 'process', pid: process.pid } } }); };
function shipping(answers, { commits = true, proof = false, runbook = SHIPS, lands = null } = {}) {
  let t = 1_000_000_000;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'L-1', source: 'local', title: 'The nightly job runs on its new code', body: '## Done when\n- The nightly job runs on the new code', job: 'build', intent: 'open', repo: 'app', ...(proof && { parent: 'O', line: 1 }) });
  if (proof) { db.upsertTicket({ id: 'O', source: 'local', title: 'Outcome', body: '## Done when\n- The count is zero', job: 'review', intent: 'open' }); writeProofs(db, 'O', [{ line: 1, proof: PAGE }]); }
  const s = { db, told: [], prs: [], ahead: commits, starts: 0, add: ms => (t += ms) };
  // Commits main lacks are on the branch while s.ahead. The agent's landing turn opens a pull request for them and merges it.
  const hub = {
    changed: async () => s.ahead, findPr: async () => null, localHead: async () => (s.ahead ? 'work' : `h${s.prs.length}`),
    branchFacts: async () => ({ tip: null, prs: s.prs.map(p => ({ number: p.n, state: 'MERGED', head: p.head })) }),
    pr: async n => ({ state: 'merged', checks: { pending: [], failing: [], cancelled: [] }, branch: null, head: s.prs.find(x => x.n === n).head }),
  };
  const land = () => { s.prs.push({ n: 10 + s.prs.length, merged: true, head: `h${s.prs.length + 1}` }); s.ahead = false; return { status: 'done', result: 'landed', met: [{ line: 1, evidence: 'read back' }] }; };
  s.land = land;
  const adapters = { tracker: local({ db }), githubFor: () => hub,
    agent: { run: async ({ step, instructions }) => {
      if (step.id === 'land') return lands ? lands(s, land) : land();
      s.told.push(instructions.join('\n'));
      const a = answers[Math.min(s.starts++, answers.length - 1)];
      return typeof a === 'function' ? a(s) : { status: 'done', ...(typeof a === 'string' ? { result: a, met: [{ line: 1, evidence: 'read back' }] } : a) };
    } } };
  const { code, waits } = builtins(adapters);
  db.startRun({ id: 'L-1#1', ticket: 'L-1', job: 'build' });
  s.go = () => runJob(db, { run: 'L-1#1', runbook, ticket: db.ticket('L-1'), code, waits, adapters });
  return s;
}

test('a build with commits that waits to look again is landed first, then waits, and the look closes it', async () => {
  const s = shipping([lookWait(20, 'the job moves to its new code once this change is merged'), 'The job ran on the new code. Tests: job 3/3.']), { db } = s;
  const res = await s.go();
  assert.equal(res.state, 'waiting', 'the run waits for its look');
  assert.ok(res.look, 'the wait is the look');
  assert.equal(s.prs.length, 1, 'the pull request opened');
  assert.ok(s.prs[0].merged, 'and merged before the wait');
  assert.equal(db.waitingStep('L-1#1')?.output.until.at, db.now() + 20 * 60_000, 'the look is the build\'s own minutes after the merge');
  assert.match(db.entries('L-1', 'note').at(-1).body.text, /merged.*looks again in 20 minutes/i);
  s.add(20 * 60_000 + 1);
  const end = await s.go();
  assert.equal(end.state, 'done', 'the look closes the ticket');
  assert.match(s.told[1], /Your change is merged\. It is time for look 1/);
  assert.equal(s.prs.length, 1, 'a look that finds it right opens no second change');
});

test('a build with no commits that waits to look again waits as before and opens no pull request', async () => {
  const s = shipping([lookWait(45, 'the deploy still runs'), 'The deploy ended.'], { commits: false }), { db } = s;
  const res = await s.go();
  assert.equal(res.state, 'waiting');
  assert.equal(s.prs.length, 0, 'no pull request');
  assert.ok(!db.step('L-1#1', 'build/land'), 'the run never left its build step');
  assert.equal(db.waitingStep('L-1#1')?.output.until.at, db.now() + 45 * 60_000);
  s.add(45 * 60_000 + 1);
  assert.equal((await s.go()).state, 'done');
  assert.equal(s.prs.length, 0);
});

test('a look after the merge that finds a fault opens a second change on the same ticket', async () => {
  const fix = s => { s.ahead = true; return { status: 'done', result: 'The job ran the old path: fixed its start line. Tests: job 4/4.', met: [{ line: 1, evidence: 'read back' }] }; };
  const s = shipping([lookWait(20, 'the job moves once this is merged'), fix]), { db } = s;
  await s.go();
  s.add(20 * 60_000 + 1);
  const end = await s.go();
  assert.equal(end.state, 'done');
  assert.equal(s.prs.length, 2, 'a second pull request');
  assert.ok(s.prs[1].merged);
  assert.equal(db.runsOf('L-1').length, 1, 'on the same ticket and run');
});

// The merge check sends unlanded work back to an agent. The new round's plain "done" once wrote over the look its first round asked for.
const OLD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/b.md' }, { id: 'push', kind: 'code', run: 'github.push' },
  { id: 'pr', kind: 'code', run: 'github.pr.open' }, { id: 'arm', kind: 'code', run: 'github.pr.arm' },
  { id: 'merged', kind: 'wait', until: 'github.pr.merged', onConflict: 'make', maxRedo: 2 }] };
const toLook = async s => { let r = await s.go(); for (let i = 0; i < 4 && r.redo; i++) r = await s.go(); return r; };
const looksOnce = async (s, minutes) => {
  const res = await toLook(s);
  assert.ok(res.look, `the run waits for its look: ${JSON.stringify(res).slice(0, 300)}`);
  assert.equal(s.prs.length, 1, 'after the merge');
  assert.equal(s.db.waitingStep('L-1#1')?.output.until.at, s.db.now() + minutes * 60_000);
  s.add(minutes * 60_000 + 1);
  assert.equal((await toLook(s)).state, 'done', 'one look, and the ticket is done');
  assert.equal(s.prs.length, 1);
};
test('an older runbook that sends the build back to land its work keeps the look for after the merge', async () => {
  const s = shipping([lookWait(20, 'the job moves once this is merged'), x => x.land(), 'The job ran on the new code.'], { runbook: OLD });
  await looksOnce(s, 20);
  assert.equal(s.starts, 3, 'the build, its landing, its look');
  assert.match(s.told[2], /Your change is merged\. It is time for look 1/);
});

test('a look asked for under an engine that kept it on the step alone is kept through the send-back too', async () => {
  const s = shipping([lookWait(20, 'the job moves once this is merged'), x => x.land(), 'The job ran on the new code.'], { runbook: OLD });
  assert.equal((await s.go()).redo, 'make');
  s.db.meta('look-after:L-1#1', null);
  s.db.setStep('L-1#1', 'build/make', 'done', { status: 'done', lookAfter: { lookIn: 20, reason: 'the job moves', n: 1 } });
  await looksOnce(s, 20);
  assert.equal(s.starts, 3);
});

test('a landing round that asks for its own look after it merged replaces the first look: one look, not two', async () => {
  const s = shipping([lookWait(20, 'the job moves once this is merged'), x => { x.land(); return lookWait(35, 'the job still runs')(); }, 'The job ran on the new code.'], { runbook: OLD });
  await looksOnce(s, 35);
  assert.equal(s.starts, 3);
});

test('a look the landing step asks for after it merged comes once, though its work is on main by then', async () => {
  let lands = 0;
  const s = shipping([lookWait(20, 'the job moves once this is merged')], { lands: (x, land) => { if (lands++) return { status: 'done', result: 'The job ran on the new code.' }; land(); return lookWait(35, 'the job still runs')(); } });
  await looksOnce(s, 35);
  assert.equal(lands, 2, 'the landing and its look');
  assert.equal(s.starts, 1, 'the build step does not look a second time');
});

test('a build with commits that names only "still runs" as left undone is merged first, and the engine sets the look after it', async () => {
  const s = shipping([RUNS, RUNS, 'The export job ended. Tests: export 6/6.']), { db } = s;
  const res = await s.go();
  assert.equal(res.state, 'waiting');
  assert.equal(s.prs.length, 1);
  assert.ok(s.prs[0].merged);
  assert.equal(db.waitingStep('L-1#1')?.output.until.at, db.now() + LOOK_BASE_MS);
  s.add(LOOK_BASE_MS + 1);
  assert.equal((await s.go()).state, 'done');
  assert.equal(s.prs.length, 1);
});

// Live, 2026-12-23: a result that said in its text that its own live step is not done closed at the merge and the work was lost. The part is now a leftOut entry of state own; the words decide nothing.
const NOT_LOADED = { result: 'The new code is in. The live load of the nightly job on the new code (arm timer, load, check, confirm) is not done; a merge never loads a job.', leftOut: [{ line: 1, part: 'the live load of the nightly job on the new code', state: 'own' }] };
test('a part of state own is merged, then goes on to that part', async () => {
  const s = shipping([NOT_LOADED, NOT_LOADED, 'The nightly job now runs on the new code. Tests: job 3/3.']), { db } = s;
  db.upsertTicket({ id: 'L-1', source: 'local', body: '## Done when\n- The nightly job is loaded live on the new code, and the live load is checked', job: 'build', intent: 'open', repo: 'app' });
  const res = await s.go();
  assert.equal(res.state, 'waiting', 'the run waits for the live step');
  assert.ok(s.prs[0].merged, 'merged first');
  assert.notEqual(db.ticket('L-1').stage, 'done');
  assert.equal(db.waitingStep('L-1#1')?.output.until.at, db.now() + 60_000, 'the build\'s own work is looked at in a minute, not in 30');
  s.add(LOOK_BASE_MS + 1);
  assert.equal((await s.go()).state, 'done', 'the look after the merge does the live step');
  assert.match(s.told.at(-1), /Your change is merged/);
});

test('a result whose words say a part is not done closes when its list is empty', async () => {
  const s = shipping([{ result: 'The new code is in. The report page of the other ticket is not done; it is filed as its own work.', met: [{ line: 1, evidence: 'read back' }], leftOut: [] }]);
  assert.equal((await s.go()).state, 'done');
  assert.equal(s.starts, 1, 'no send-back');
});

// Live, 2026-12-24: a build that waited only for the engine's next code readings had no ticket, pull request, release or process to
// name, so its look-again failed as "names no typed thing it watches" (four runs in 5 minutes). A wait for time names the end time.
const timeWait = (at, reason = 'the engine makes its next code readings by then') => () => { throw Object.assign(new Error('agent waiting'), { kind: 'fatal', waiting: { on: [], condition: LOOK, reason, watches: { type: 'time', at } } }); };

test('a build that waits only for time is held until that time, does not fail and is asked nothing', async () => {
  const s = world([() => timeWait(s.db.now() + 45 * 60_000)(), 'The readings are in. Tests: export 6/6.']), { db } = s;
  await s.turn();
  assert.equal(s.starts['W-1'], 1, 'nothing is sent back');
  assert.equal(s.held().output.until.at, db.now() + 45 * 60_000, 'held until the named time');
  assert.equal(s.held().output.thing.type, 'time');
  assert.ok(!s.held().output.failure, 'no fault');
  s.add(45 * 60_000 - 1000);
  await s.turn();
  assert.equal(s.starts['W-1'], 1, 'not before that time');
  s.add(2000);
  await s.turn();
  assert.equal(db.runsOf('W-1')[0].state, 'done');
  assert.deepEqual(s.filed(), []);
});

test('a wait for time with no reason or a time more than a day away is sent back, then fails as a wrong shape', async () => {
  for (const [name, mk, why] of [
    ['no reason', db => timeWait(db.now() + 60_000, ''), /gives no reason/],
    ['too far', db => timeWait(db.now() + 25 * 3600_000), /more than a day away/],
    ['no time', () => timeWait('soon'), /no end time/],
  ]) {
    let s; const a = () => mk(s.db)(); s = world([a, a]);
    await s.turn();
    assert.equal(s.starts['W-1'], 2, `${name}: sent back once`);
    assert.match(s.told[1], why, name);
    assert.match(s.held()?.output.failure?.error ?? '', /names no typed thing it watches/, name);
  }
});

test('a wait for a time that has passed is sent back once, then the engine sets the look itself and the step does not fail', async () => {
  let s; const a = () => timeWait(s.db.now() - 1)(); s = world([a, a, 'Done. Tests: export 6/6.']);
  await s.turn();
  assert.equal(s.starts['W-1'], 2, 'sent back once');
  assert.match(s.told[1], /already passed/);
  assert.ok(!s.held()?.output.failure, 'no fault');
  assert.equal(s.held().output.thing.type, 'time');
});

test('a hold from the old look-again shape fault ends now, and other holds stay', async () => {
  const s = world([() => timeWait(s.db.now() + 60_000)()]), { db } = s;
  await s.turn();
  const held = db.waitingStep(db.runsOf('W-1')[0].id), later = db.now() + 3600_000;
  const old = msg => db.setStep(db.runsOf('W-1')[0].id, held.id, 'waiting', { failure: { error: msg }, holds: 6, until: { kind: 'time', at: later } });
  old('disk image is malformed');
  assert.equal(releaseOldLookHolds(db), 0);
  old('the agent waits to look again and names no typed thing it watches: it names no thing');
  assert.equal(releaseOldLookHolds(db), 1);
  assert.equal(db.waitingStep(db.runsOf('W-1')[0].id).output.until.at, db.now());
});

test('a redo of the run gives the look-again send-back once more, so the redo\'s own bare look is sent back, not failed', async () => {
  const bare = () => { throw Object.assign(new Error('agent waiting'), { kind: 'fatal', waiting: { on: [], condition: LOOK, lookIn: 90, reason: 'the export job runs', watches: 'the export job' } }); };
  const redone = () => { db.addEntry({ ticket: 'W-1', kind: 'instruction', key: `redo:${db.runsOf('W-1')[0].id}:build/merged:1`, body: { text: "The pull request's checks failed." } }); return bare(); };
  const good = () => { throw Object.assign(new Error('agent waiting'), { kind: 'fatal', waiting: { on: [], condition: LOOK, lookIn: 90, reason: 'the export job runs', watches: { type: 'process', pid: process.pid } } }); };
  const s = world([bare, redone, good]), { db } = s;
  await s.turn();
  assert.equal(s.starts['W-1'], 3, 'the redo\'s bare look was sent back again');
  assert.ok(!s.held()?.output.failure, 'the run did not stop');
  assert.ok(s.held()?.output.until, 'the look is set');
});

test('both look-again instructions name a time watch, so an agent that only waits for time gives a typed thing', () => {
  assert.match(lookCame({ n: 1 }), /"type":"time","at"/);
  assert.match(LOOK_BACK([], []).join ? LOOK_BACK([], []).join(' ') : String(LOOK_BACK([], [])), /"type":"time","at"/);
});

// A wait for time alone on a line with a proof repeats the proof's own check (live, 2026-12-23: a merged fix waited 720 minutes).
const PAGE = { target: 'yes', window: null, trigger: { type: 'event', event: 'pr-merged' }, source: { type: 'web-page', url: 'https://example.test/', read: 'the title', select: 'field:count' }, readOn: 'anywhere' };
const wait = watches => () => { throw Object.assign(new Error('agent waiting'), { kind: 'fatal', waiting: { on: [], condition: LOOK, lookIn: 90, reason: 'the count must run over 12 hours', watches } }); };
const hours = () => ({ type: 'time', at: 1_000_000_000 + 12 * 3600_000 });

test('a time-only wait on a line with a proof goes back once, and the done that follows ends the ticket with no wait', async () => {
  const s = world([wait(hours()), 'The fix is merged; the proof reads the count over time.']), { db } = s;
  writeProofs(db, 'O', [{ line: 1, proof: PAGE }]);
  await s.turn();
  assert.equal(s.starts['W-1'], 2);
  assert.match(s.told[1], /Done when line has a proof, which reads a number over time/);
  assert.ok(!db.runsOf('W-1').some(r => r.state === 'waiting'), 'no wait is set');
  assert.equal(db.runsOf('W-1')[0].state, 'done');
});

test('a time-only wait answered a second time stands: real work is left', async () => {
  const s = world([wait(hours()), wait(hours())]), { db } = s;
  writeProofs(db, 'O', [{ line: 1, proof: PAGE }]);
  await s.turn();
  assert.equal(s.starts['W-1'], 2);
  assert.ok(s.held(), 'the second answer stands and the ticket waits');
});

test('a time-only wait on a line with no proof waits at once, as before', async () => {
  const s = world([wait(hours()), 'done']);
  await s.turn();
  assert.equal(s.starts['W-1'], 1);
  assert.ok(s.held());
});

test('a wait for a process on a line with a proof waits at once, as before', async () => {
  const s = world([wait({ type: 'process', pid: process.pid }), 'done']), { db } = s;
  writeProofs(db, 'O', [{ line: 1, proof: PAGE }]);
  await s.turn();
  assert.equal(s.starts['W-1'], 1);
  assert.ok(s.held());
});

// Live, 2026-12-24: a run waited "for owner approval of the 10 remaining pictures" with a look in hours and no question was open.
const ownerWait = () => { throw Object.assign(new Error('agent waiting'), { kind: 'fatal', waiting: { on: [], condition: LOOK, lookIn: 240, reason: 'owner approval of the 10 remaining pictures', watches: { type: 'time', at: 1_000_000_000 + 4 * 3600_000 } } }); };

test('a wait for time whose reason names the owner is sent back once, then opens a question on its card', async () => {
  const s = world([ownerWait, ownerWait]), { db } = s;
  await s.turn();
  assert.equal(s.starts['W-1'], 2, 'sent back once');
  assert.match(s.told[1], /your reason says the owner must answer/);
  const q = db.openQuestion('W-1');
  assert.ok(q, 'a question is open');
  assert.match(q.body.text, /owner approval of the 10 remaining pictures/);
  assert.equal(s.held().output.asked, q.round);
});

// Live, 2026-12-25 (AST-3794): a reason that only cites a past ruling opened "Do you approve", cut before "ruled".
const RULED = 'OF_BENCHMARK_TOKEN is not set here, so no run can start; looking again in 5 minutes as the owner ruled';
const ruledWait = () => { throw Object.assign(new Error('agent waiting'), { kind: 'fatal', waiting: { on: [], condition: LOOK, lookIn: 5, reason: RULED, watches: { type: 'time', at: 1_000_000_000 + 5 * 60_000 } } }); };

test('a timed wait that cites an owner ruling stays a wait: no send-back and no question', async () => {
  const s = world([ruledWait]), { db } = s;
  await s.turn();
  assert.equal(s.starts['W-1'], 1, 'not sent back');
  assert.ok(!db.openQuestion('W-1'), 'no question');
  assert.ok(s.held(), 'the wait is kept');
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

// Live, 2026-12-24 (OSS-5164): a merged ticket on a line with a proof waited two looks only to read the proof's own number.
test('a merged ticket whose looks only wait for time on a line with a proof ends done, with no further look', async () => {
  const s = shipping([wait(hours()), wait(hours()), wait(hours())], { proof: true }), { db } = s;
  const first = await s.go();
  assert.equal(first.state, 'done', 'the merge ends it done, with no look set');
  assert.ok(s.prs[0].merged);
  assert.equal(s.prs.length, 1);
});

test('a merged time-only wait on a line with no proof still waits for its look', async () => {
  const s = shipping([wait(hours())]);
  const res = await s.go();
  assert.equal(res.state, 'waiting');
  assert.ok(s.prs[0].merged);
});

test('a merged ticket that names only a running part on a line with a proof ends done at the merge', async () => {
  const s = shipping([RUNS], { proof: true });
  const res = await s.go();
  assert.equal(res.state, 'done');
  assert.ok(s.prs[0].merged);
});

test('a running part on a line with no proof still waits for its look', async () => {
  const s = shipping([RUNS, RUNS]);
  assert.equal((await s.go()).state, 'waiting');
});

// OSS-5909 (step build/make) was stopped by "invalid result: $.watches: expected object, got array" after every resend: the schema took
// only an object, though the engine's reader (oneThing) takes a list of one. A list now passes the shape check; the look reads it.
test('a look that lists what it watches passes the result shape check', async () => {
  const one = parseResult('RESULT: {"status":"waiting","result":"the job runs","waitsFor":"look-again","lookIn":30,"watches":[{"type":"process","pid":4242}]}');
  assert.deepEqual(one.watches, [{ type: 'process', pid: 4242 }]);
  const two = parseResult('RESULT: {"status":"waiting","result":"two jobs run","waitsFor":"look-again","lookIn":30,"watches":[{"type":"process","pid":4242},{"type":"ticket","id":"X-1"}]}');
  assert.equal(two.watches.length, 2);
  const { oneThing } = await import('../src/moot.mjs');
  assert.deepEqual(oneThing(one.watches), { type: 'process', pid: 4242 });
  assert.equal(oneThing(two.watches), null);
});

// OSS-5590 (step build/make) was stopped by "invalid result: $.steps: expected array, got string" after every resend: the contract tells
// the agent to give the string "none, <where the control is>" for a control outside the app window, but the schema took only a list.
test('a feature result whose steps are the string for a control outside the app passes the shape check', () => {
  const line = steps => `RESULT: {"status":"done","result":"made","prKind":"feature","title":"Pause from menu","note":"Pause the engine from the menu bar","picture":".github/notes/x.svg","steps":${JSON.stringify(steps)},"leftOut":[]}`;
  assert.equal(parseResult(line('none, the menu bar'), { build: true }).steps, 'none, the menu bar');
  assert.deepEqual(parseResult(line([{ target: '.a', text: 'Click' }]), { build: true }).steps, [{ target: '.a', text: 'Click' }]);
  assert.throws(() => parseResult(line(5), { build: true }), /invalid result: \$\.steps/);
});

test('a landing held for a green pull request that would not merge is freed once, and other holds stay', async () => {
  const s = world([() => timeWait(s.db.now() + 60_000)()]), { db } = s;
  await s.turn();
  const run = db.runsOf('W-1')[0].id, held = db.waitingStep(run), later = db.now() + 3600_000;
  const hold = msg => db.setStep(run, held.id, 'waiting', { failure: { error: msg }, holds: 8, until: { kind: 'time', at: later } });
  hold('disk image is malformed');
  assert.equal(releaseOldLandingHolds(db), 0);
  hold('pull request 49 is open and not merged');
  assert.equal(releaseOldLandingHolds(db), 1);
  assert.equal(db.waitingStep(run).output.until.at, db.now());
  hold('pull request 49 is open and not merged');
  assert.equal(releaseOldLandingHolds(db), 0, 'a second hold of the same ticket stays');
});

test('an instruction of the owner ends a wait on a clock at once: the step runs again and reads it', async () => {
  const s = world([RUNS, RUNS, 'The export job ended and its output is in the new store. Tests: export 6/6.']), { db } = s;
  await s.turn();
  assert.ok(s.held(), 'it waits for its next look');
  const before = s.starts['W-1'];
  await s.turn();
  assert.equal(s.starts['W-1'], before, 'nothing ends the wait while the clock has not run');
  db.addEntry({ ticket: 'W-1', kind: 'instruction', key: 'n:W-1:said1', body: { text: 'The job was stopped on purpose. Finish now.' } });
  await s.turn();
  assert.ok(s.starts['W-1'] > before, 'the step ran again with no time passed');
  assert.match(s.told.at(-1), /The job was stopped on purpose/);
});
