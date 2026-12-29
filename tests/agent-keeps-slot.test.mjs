// The agent takes its ticket through to the merge and keeps its slot until then (src/runner.mjs, src/landing.mjs KEEP_ON_PR).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { branchFor } from '../adapters/agent/worktree.mjs';
import { MERGE_WAIT, KEEP_ON_PR } from '../src/landing.mjs';

const SHIPPED = JSON.parse(readFileSync(new URL('../template/runbooks/build.json', import.meta.url), 'utf8'));
const MIN = 60_000, checks = (more = {}) => ({ failing: [], pending: [], cancelled: [], ...more });

function world({ turns }) {
  let t = 1_800_000_000_000, n = 0;
  const w = { prs: {}, calls: [], engine: [], others: [] };
  const db = w.db = open(':memory:', { now: () => t });
  const hub = { slug: 'o/r', findPr: async b => (w.prs[7]?.state === 'open' && w.prs[7].branch === b ? { number: 7 } : null), pr: async k => (w.prs[k] ? { ...w.prs[k] } : null),
    prState: async k => w.prs[k]?.state ?? null, checks: async () => ({}), changed: async at => at.ticket === 'A-1' && w.prs[7]?.state !== 'merged', localHead: async () => null,
    branchFacts: async () => ({ tip: null, prs: [] }), failedTests: async () => [], failedLog: async () => 'expected 4, got 5', deleteBranch: async () => {},
    mergePr: async () => { w.engine.push('merge'); }, rerunFailed: async () => { w.engine.push('rerun'); }, enableAutoMerge: async () => { w.engine.push('auto'); } };
  const agent = { limitMs: () => 7_200_000, run: async call => {
    if (call.ticket.id !== 'A-1') { w.others.push(call.ticket.id); return { status: 'done', noChange: true, result: 'x', met: [{ line: 1, evidence: 'read back' }], leftOut: [], proof: { sessionId: 'o' } }; }
    w.calls.push(call);
    const end = await turns[Math.min(w.calls.length, turns.length) - 1](w);
    if (end === 'done') return { status: 'done', result: 'added the sum', met: [{ line: 1, evidence: 'read back' }], leftOut: [], proof: { sessionId: 's1' } };
    if (end === 'lost') throw Object.assign(new Error('the agent process was lost'), { kind: 'transient', proof: { sessionId: 's1' } });
    throw Object.assign(new Error('agent waiting'), { kind: 'fatal', proof: { sessionId: 's1' }, waiting: { on: [], reason: 'pushed', condition: MERGE_WAIT } });
  } };
  const adapters = { github: hub, agent, tracker: { name: 'linear', comment: async () => {} } }, steps = builtins(adapters);
  const T = (id, more) => db.upsertTicket({ id, source: 'linear', job: 'build', intent: 'open', repo: 'r', title: 'Add a sum', body: 'Done when:\n- it adds', ...more });
  w.ticket = T;
  T('A-1');
  const c = createController(db, { lanes: [{ id: 'main', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: SHIPPED }, ...steps, adapters });
  w.go = async (ms = 0) => { t += ms; for (let i = 0; i < 8; i++) { await c.tick(); await c.settle(); } };
  w.push = (more = {}) => { w.prs[7] = { state: 'open', conflicting: false, behind: false, branch: branchFor('A-1'), head: `h${++n}`, checks: checks({ pending: ['gate'] }), ...more }; };
  w.run = () => db.runsOf('A-1')[0];
  w.told = i => w.calls[i].instructions.join('\n');
  return w;
}
const push = more => w => w.push(more), merge = w => { w.prs[7].state = 'merged'; return 'done'; };

test('checks that fail once and then pass end merged by the same agent session, with no second agent', async () => {
  const w = world({ turns: [push({ checks: checks({ failing: ['gate'] }) }), w => { w.push({ checks: checks() }); return merge(w); }] });
  await w.go(MIN);
  assert.equal(w.run().state, 'done');
  assert.equal(w.prs[7].state, 'merged');
  assert.equal(w.calls.length, 2, 'the agent ended its turn once and was sent back');
  assert.equal(w.calls[1].resume, 's1', 'the same session goes on, no new agent');
  assert.match(w.told(1), /Stay on it/);
});

test('the run holds its slot from its start to the merge: other work waits', async () => {
  let before = null;
  const w = world({ turns: [push(), w => { before = [...w.others]; return merge(w); }] });
  w.ticket('B-1');
  await w.go(MIN);
  assert.deepEqual(before, [], 'no other work took the one slot while the pull request was not merged');
  assert.equal(w.run().state, 'done');
  w.ticket('B-2');
  await w.go(MIN);
  assert.ok(w.others.length > 0, 'the slot is free once merged');
});

test('the engine starts no rerun, no merge and no auto-merge while the agent of the run is alive', async () => {
  const w = world({ turns: [push({ checks: checks({ cancelled: ['gate'], cancelledAt: 1_800_000_000_000 }) }), merge] });
  await w.go(30 * MIN);
  assert.equal(w.run().state, 'done');
  assert.deepEqual(w.engine, []);
});

test('an agent whose process is lost while it waits gets an agent again on the same branch and pull request', async () => {
  const w = world({ turns: [push(), () => 'lost', merge] });
  await w.go(MIN); await w.go(30 * MIN); await w.go(60 * MIN);
  assert.equal(w.run().state, 'done');
  assert.ok(w.calls.length >= 3);
  assert.equal(w.prs[7].state, 'merged');
  assert.deepEqual(w.calls.map(c => c.branch ?? branchFor('A-1')).filter((b, i, a) => b !== a[0]), [], 'one branch');
  assert.equal(Object.keys(w.prs).length, 1, 'no second pull request');
});

test('the text sent to an agent that ends its turn for checks tells it to stay on the pull request', () => {
  assert.match(KEEP_ON_PR, /merge it yourself/);
});
