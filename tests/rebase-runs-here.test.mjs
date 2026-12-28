// A build told to rewrite its branch (a rebase on main after a conflict, one commit on top of main) needs a force push. The job
// service on the other machine refuses every force push by design, so that step fails there and the run goes to the next place: with
// no Railway cell, a local cell, and it waits for one when none is free. A step that does not rewrite its branch keeps its place.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { cellView, placeRun, rewriteDue } from '../src/place.mjs';
import { landingFault, LAND } from '../src/landing.mjs';
import { remoteOf, PLACE } from '../adapters/agent/remote.mjs';
import { failedAt } from '../adapters/agent/cells.mjs';

const remote = remoteOf({ cmd: ['runner'], slots: 2, repos: ['x'] }), total = 3; // 2 remote cells, 1 local cell
const build = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'merged', kind: 'wait', until: 'merged', onConflict: 'make' }] };
const until = async (fn, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await new Promise(r => setTimeout(r, 10)); } return false; };

// The agent says where each of its steps runs, as the real adapter reads it (adapters/agent/cli.mjs): the run's place at that time.
// `breaks`: what stands in the way of the landing (src/landing.mjs) the first time it reads each ticket's pull request.
function rig(breaks, github) {
  let t = 1000;
  const db = open(':memory:', { now: () => ++t });
  const ran = [], told = [], blocks = new Map(), broke = new Set(), logs = [];
  const agent = { name: 'x', remoteSlots: remote, finish: async () => {}, async run({ run, ticket, instructions = [] }) {
    const at = db.kv(`${PLACE}${run}`);
    ran.push(`${ticket.id} ${at === 'remote' ? 'there' : 'here'}`);
    told.push(...instructions);
    if (ticket.id === 'L-1') await new Promise(ok => blocks.set(ticket.id, ok)); // holds its cell until the test lets it go
    return { status: 'done', result: 'ok' };
  } };
  const waits = { merged: async ({ ticket }) => {
    if (ticket.id === 'L-1' || broke.has(ticket.id)) return true;
    broke.add(ticket.id);
    throw landingFault({ on: breaks, pr: 4, p: { head: 'h1', checks: { failing: ['gate'], pending: [] } }, branch: 'of/r-1' }, { text: LAND({ branch: 'of/r-1' }), free: true });
  } };
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: total }], slots: total, runbooks: { build }, adapters: { agent, ...(github && { github }) }, code: {}, waits, rules: {}, minFreeGb: 0, disk: () => 1e12, log: l => logs.push(l) });
  const cellsNow = () => { const v = cellView(db, { remote, total }); return { local: v.local.filter(Boolean).map(c => c.ticket), remote: v.remote.filter(Boolean).map(c => c.ticket) }; };
  return { db, ctl, ran, told, blocks, logs, cellsNow };
}
const T = (id, repo) => ({ id, source: 'test', title: id, job: 'build', intent: 'open', repo });
// A run that failed on the other machine, so only this machine is left to it: it takes the one local cell on the next pass.
const hereRun = (db, id) => {
  db.upsertTicket(T(id, 'other'));
  assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'm', ttl: 60_000, runbook: build }));
  db.setStep(`${id}#1`, 'build/make', 'waiting', { until: { kind: 'time', at: db.now() } });
  assert.ok(db.moveRun(`${id}#1`, ['running'], 'waiting'));
  db.kvJson(`failedat:${id}#1`, [{ at: 'other', why: 'its job was refused' }]);
};

test('a conflict in a repository that allows rebase merges only is settled by a merge of main too: the run keeps its place on the other machine', async () => {
  const w = rig('conflict', { rebaseOnly: async () => true });
  hereRun(w.db, 'L-1'); // holds the one local cell
  w.db.upsertTicket(T('R-1', 'x'));
  await w.ctl.tick();
  assert.ok(await until(() => w.db.runsIn('waiting').some(r => r.ticket === 'R-1')), 'the conflict sends the build back');
  const run = w.db.runsOf('R-1')[0].id;
  assert.equal(rewriteDue(w.db, 'R-1'), false);
  assert.equal(w.db.entries('R-1', 'instruction').some(e => e.body.rewrites), false);
  assert.equal(w.db.kv(`${PLACE}${run}`), 'remote');
  await w.ctl.tick();
  assert.ok(await until(() => w.db.run(run).state === 'done'), w.logs.join('\n'));
  assert.deepEqual(w.ran.filter(l => l.startsWith('R-1')), ['R-1 there', 'R-1 there']);
  assert.ok(w.told.some(i => /merge origin\/main into this branch.*never a rebase and never a force push/.test(i)), w.told.join('\n'));
  assert.ok(!w.told.some(i => /rebase this branch on origin\/main/.test(i)));
  w.blocks.get('L-1')();
  await w.ctl.settle();
});

test('a conflict with main is settled by a merge of main: no rewrite mark, so the build runs on the other machine while this machine has 0 free local cells', async () => {
  const w = rig('conflict');
  hereRun(w.db, 'L-1'); // holds the one local cell for the whole test
  w.db.upsertTicket(T('R-1', 'x'));
  await w.ctl.tick();
  assert.ok(await until(() => w.db.runsIn('waiting').some(r => r.ticket === 'R-1')), 'the conflict sends the build back');
  const run = w.db.runsOf('R-1')[0].id;
  assert.equal(rewriteDue(w.db, 'R-1'), false, 'the instruction carries no rewrites');
  assert.equal(w.db.entries('R-1', 'instruction').some(e => e.body.rewrites), false);
  assert.equal(w.db.kv(`${PLACE}${run}`), 'remote', 'the run keeps its place');
  assert.deepEqual(w.cellsNow().local, ['L-1']);
  await w.ctl.tick();
  assert.ok(await until(() => w.db.run(run).state === 'done'), w.logs.join('\n'));
  assert.deepEqual(w.ran.filter(l => l.startsWith('R-1')), ['R-1 there', 'R-1 there'], 'both builds ran on the other machine');
  assert.ok(w.told.some(i => /merge origin\/main into this branch.*never a rebase and never a force push/.test(i)), w.told.join('\n'));
  assert.ok(!w.told.some(i => /rebase this branch on origin\/main/.test(i)));
  w.blocks.get('L-1')();
  await w.ctl.settle();
});

test('a build sent back for failed checks does not rewrite its branch: it keeps its place on the other machine', async () => {
  const w = rig('red');
  w.db.upsertTicket(T('R-1', 'x'));
  await w.ctl.tick();
  assert.ok(await until(() => w.db.runsIn('waiting').some(r => r.ticket === 'R-1')), 'the failed checks send the build back');
  const run = w.db.runsOf('R-1')[0].id;
  assert.equal(w.db.kv(`${PLACE}${run}`), 'remote');
  assert.equal(rewriteDue(w.db, 'R-1'), false);
  await w.ctl.tick();
  assert.ok(await until(() => w.db.run(run).state === 'done'), w.logs.join('\n'));
  assert.deepEqual(w.ran, ['R-1 there', 'R-1 there'], 'both builds ran on the other machine');
  assert.ok(w.told.some(i => /checks of pull request 4 failed: gate/.test(i)));
  await w.ctl.settle();
});

test('a new run of a ticket whose old rebase instruction no build has taken is placed on the other machine, as the instruction now reads as a merge', () => {
  const db = open(':memory:');
  db.upsertTicket(T('R-1', 'x'));
  assert.equal(placeRun(db, db.ticket('R-1'), { remote, total }), 'remote');
  db.addEntry({ ticket: 'R-1', kind: 'instruction', key: 'redo:R-1#1:build/merged:1', body: { text: 'Fetch origin, rebase this branch on origin/main.', conflict: true, rewrites: true, rebase: true } });
  assert.equal(placeRun(db, db.ticket('R-1'), { remote, total }), 'remote');
  assert.equal(rewriteDue(db, 'R-1'), false);
  db.addEntry({ ticket: 'R-1', kind: 'instruction', key: 'g:redo:R-1#1:build/merged:1', body: { given: 'redo:R-1#1:build/merged:1', run: 'R-1#2', step: 'build/make' } });
  assert.equal(placeRun(db, db.ticket('R-1'), { remote, total }), 'remote');
});

test('a run that failed on the other machine after a refused push of a rewritten branch takes a local cell for its next try, never a remote one', async () => {
  const w = rig({});
  w.db.upsertTicket(T('R-1', 'x'));
  const run = 'R-1#1';
  assert.ok(w.db.startRun({ id: run, ticket: 'R-1', job: 'build', lane: 'm', ttl: 60_000, runbook: build }));
  // As the adapter leaves it (adapters/agent/cli.mjs): the run failed on the other machine, and the step waits to go on.
  w.db.kvJson(`failedat:${run}`, [{ at: 'other', why: 'its branch is rewritten' }]);
  w.db.setStep(run, 'build/make', 'waiting', { retryAt: w.db.now(), tries: 1, faults: 1, kind: 'transient', remote: true, error: 'the push of the other machine to the branch of/R-1 was refused: the job rewrote the branch', until: { kind: 'time', at: w.db.now() } });
  assert.ok(w.db.moveRun(run, ['running'], 'waiting'));
  await w.ctl.tick();
  assert.ok(await until(() => w.ran.length === 1), w.logs.join('\n'));
  assert.deepEqual(w.ran, ['R-1 here']);
  assert.deepEqual(failedAt(w.db, run).map(f => f.at), ['other']);
  assert.ok(w.logs.some(l => l.startsWith(`${run} resumes from waiting local`)), w.logs.join('\n'));
  await w.ctl.settle();
});
