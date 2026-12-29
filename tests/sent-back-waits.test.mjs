// A build sent back to work holds no slot until it is picked again. Its ticket then shows as waiting (not running), its card names
// the places the rule leaves it and why the last place failed, and it goes before any new build when a slot there is free.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { explainer } from '../src/router.mjs';
import { seats } from '../src/place.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { landingFault } from '../src/landing.mjs';
import { remoteOf, PLACE } from '../adapters/agent/remote.mjs';
import { failedAt } from '../adapters/agent/cells.mjs';

const remote = remoteOf({ cmd: ['runner'], slots: 1, repos: ['x'] }), total = 2; // 1 remote cell, 1 local cell
const lanes = [{ id: 'm', catchAll: true, slots: total }];
const build = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'merged', kind: 'wait', until: 'merged', onConflict: 'make' }] };
const until = async (fn, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await new Promise(r => setTimeout(r, 10)); } return false; };
const T = (id, repo) => ({ id, source: 'test', title: id, job: 'build', intent: 'open', repo });

// The check of the landing found the pull request red on the public scan: a refused commit, so the branch must be rewritten.
const refused = () => landingFault({ on: 'red', pr: 7, p: { head: 'h', checks: { failing: ['scan'] } }, branch: 'b' }, { text: 'land it', failure: { log: 'spillproof ci: refused: a word in a commit' } });

// `held`: the tickets whose build keeps its cell until the test lets it go. The first merge wait of R-1 reports a conflict.
function rig({ rebase = true } = {}) {
  let t = 1000;
  const db = open(':memory:', { now: () => ++t });
  const ran = [], blocks = new Map(), broke = new Set();
  const agent = { name: 'x', remoteSlots: remote, finish: async () => {}, async run({ run, ticket }) {
    ran.push(`${ticket.id} ${db.kv(`${PLACE}${run}`) === 'remote' ? 'there' : 'here'}`);
    if (ticket.id.startsWith('H')) await new Promise(ok => blocks.set(ticket.id, ok));
    return { status: 'done', result: 'ok' };
  } };
  const waits = { merged: async ({ ticket }) => {
    if (!ticket.id.startsWith('R') || broke.has(ticket.id)) return true;
    broke.add(ticket.id);
    throw refused();
  } };
  const github = { rebaseOnly: async () => rebase };
  const ctl = createController(db, { lanes, slots: total, runbooks: { build }, adapters: { agent, github }, code: {}, waits, rules: {}, minFreeGb: 0, disk: () => 1e12, log: () => {} });
  const card = id => explainer(db, layoutOf(lanes, total, []), { seat: () => seats(db, { remote, total }), remote })(db.ticket(id));
  return { db, ctl, ran, blocks, card };
}

// R-1 ran on the other machine and was sent back for a rebase while H-1 holds the one local slot and H-2 the remote one.
async function sentBack() {
  const w = rig();
  // H-1 failed on the other machine, so only this machine is left to it: it holds the local slot.
  w.db.upsertTicket(T('H-1', 'other'));
  assert.ok(w.db.startRun({ id: 'H-1#1', ticket: 'H-1', job: 'build', lane: 'm', ttl: 60_000, runbook: build }));
  w.db.setStep('H-1#1', 'build/make', 'waiting', { until: { kind: 'time', at: w.db.now() } });
  assert.ok(w.db.moveRun('H-1#1', ['running'], 'waiting'));
  w.db.kvJson('failedat:H-1#1', [{ at: 'other', why: 'its job was refused' }]);
  w.db.upsertTicket(T('R-1', 'x'));
  await w.ctl.tick();
  assert.ok(await until(() => w.db.runsIn('waiting').some(r => r.ticket === 'R-1')), 'the conflict sends the build back');
  return { ...w, run: w.db.runsOf('R-1')[0].id };
}

test('a sent-back run with no slot shows as waiting, and its card names the place left to it and why', async () => {
  const w = await sentBack();
  assert.deepEqual(failedAt(w.db, w.run).map(f => f.at), ['other'], 'the rewrite failed it on the other machine');
  assert.equal(w.db.ticket('R-1').stage, 'waiting', 'the ticket waits, it does not run');
  const card = w.card('R-1');
  assert.match(card, /^waits for a free slot on this machine/);
  assert.match(card, /the other machine could not run it \(its branch is rewritten/, 'it says why the other machine failed');
  assert.doesNotMatch(card, /^not running|^running/);
  w.blocks.get('H-1')?.();
  await w.ctl.settle();
});

test('with one free slot on this machine, a sent-back run takes it before a new build that may run on the other machine', async () => {
  const w = await sentBack();
  w.db.upsertTicket(T('H-2', 'x')); // takes the one remote slot, so a new build of x could only take the local one
  await w.ctl.tick();
  assert.ok(await until(() => w.blocks.has('H-2')), 'H-2 runs on the other machine');
  w.db.upsertTicket(T('N-1', 'x')); // a new build that may run on the other machine
  w.blocks.get('H-1')(); // the local slot frees
  assert.ok(await until(() => w.db.run(w.db.runsOf('H-1')[0].id).state === 'done'));
  await w.ctl.tick();
  assert.ok(await until(() => w.db.run(w.run).state !== 'waiting'), 'the sent-back run goes on');
  assert.equal(w.db.runsOf('N-1').length, 0, 'the new build waits');
  assert.equal(w.ran.filter(l => l.startsWith('R-1')).at(-1), 'R-1 here');
  w.blocks.get('H-2')();
  await w.ctl.settle();
});

test('a card whose look is past due says what it waits for now, not the old time', async () => {
  const w = rig();
  w.db.upsertTicket(T('W-1', 'other'));
  const run = 'W-1#1';
  assert.ok(w.db.startRun({ id: run, ticket: 'W-1', job: 'build', lane: 'm', ttl: 60_000, runbook: build }));
  w.db.setStep(run, 'build/make', 'waiting', { look: { reason: 'the job still runs' }, until: { kind: 'time', at: w.db.now() + 600_000 } });
  assert.ok(w.db.moveRun(run, ['running'], 'waiting'));
  assert.match(w.card('W-1'), /^looks again at \d{1,2}:\d{2} [AP]M /, 'before its time it names the time');
  w.db.setStep(run, 'build/make', 'waiting', { look: { reason: 'the job still runs' }, until: { kind: 'time', at: w.db.now() - 1 } });
  const card = w.card('W-1');
  assert.doesNotMatch(card, /looks again at/);
  assert.match(card, /^starts when its turn in the line comes, on the other machine/, 'the other machine has a free slot');
});

test('an old conflict instruction marked as a rewrite goes on at another machine', async () => {
  const w = rig({ rebase: false });
  w.db.upsertTicket(T('R-1', 'x'));
  // As an engine from before the merge change stored it: a conflict instruction with the rewrites mark, not yet taken.
  w.db.addEntry({ ticket: 'R-1', kind: 'instruction', key: 'redo:R-1#1:build/merged:1', body: { text: 'Fetch origin, rebase this branch on origin/main.', conflict: true, rewrites: true } });
  const { rewriteDue } = await import('../src/place.mjs');
  assert.equal(rewriteDue(w.db, 'R-1'), false, 'a conflict instruction is read as a merge of main, on any machine');
  // A rewrite for another cause (a refused commit) still stays here.
  w.db.addEntry({ ticket: 'R-1', kind: 'instruction', key: 'cleared:1', body: { text: 'Squash.', rewrites: true } });
  assert.equal(rewriteDue(w.db, 'R-1'), true);
});

test('an old conflict instruction is handed to the build as a merge of main, never a rebase', async () => {
  const { takeInstructions } = await import('../src/questions.mjs');
  const db = open(':memory:');
  db.upsertTicket(T('R-1', 'x'));
  db.addEntry({ ticket: 'R-1', kind: 'instruction', key: 'redo:R-1#1:build/merged:1', body: { text: 'The pull request conflicts with main. Fetch origin, rebase this branch on origin/main and resolve each conflict.', conflict: true, rewrites: true } });
  const [text] = takeInstructions(db, 'R-1', 'R-1#2', 'build/make');
  assert.match(text, /merge origin\/main into this branch.*never a rebase and never a force push/);
  assert.doesNotMatch(text, /rebase this branch on origin\/main/);
});
