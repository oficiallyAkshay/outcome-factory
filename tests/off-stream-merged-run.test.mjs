// A run that waits at its merge check with its pull request merged finishes while its work stream is off; an open pull request or
// an agent step starts nothing there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { branchFor } from '../adapters/agent/worktree.mjs';

const SHIPPED = JSON.parse(readFileSync(new URL('../template/runbooks/build.json', import.meta.url), 'utf8'));
const LIVE = [{ id: 'main', catchAll: true, slots: 1 }], OFF = [{ id: 'main', catchAll: true, slots: 1, mode: 'off' }];

// A build whose agent opens pull request 7 and ends done: the run then waits at build/landed.
function world() {
  let t = 1_800_000_000_000;
  const db = open(':memory:', { now: () => t });
  const prs = { 7: { state: 'open', conflicting: false, behind: false, branch: branchFor('A-1'), head: 'h1', checks: { failing: [], pending: [], cancelled: [] } } };
  const reads = [];
  const hub = { slug: 'o/r', findPr: async b => (prs[7].state === 'open' && prs[7].branch === b ? { number: 7 } : null), pr: async k => { reads.push(k); return prs[k] ? { ...prs[k] } : null; },
    prState: async k => prs[k]?.state ?? null, checks: async () => ({}), changed: async () => prs[7].state !== 'merged', localHead: async () => null, branchFacts: async () => ({ tip: null, prs: [] }),
    failedTests: async () => [], failedLog: async () => '', deleteBranch: async () => {} };
  const starts = [];
  const agent = { limitMs: () => 7_200_000, run: async call => { starts.push(call.ticket.id); return { status: 'done', result: 'added the sum', met: [{ line: 1, evidence: 'read back' }], leftOut: [], proof: { sessionId: 's1' } }; } };
  const adapters = { github: hub, agent, tracker: { name: 'linear', comment: async () => {} } };
  db.upsertTicket({ id: 'A-1', source: 'linear', job: 'build', intent: 'open', repo: 'r', title: 'Add a sum', body: 'Done when:\n- it adds' });
  const c = createController(db, { lanes: LIVE, slots: 1, runbooks: { build: SHIPPED }, ...builtins(adapters), adapters });
  const go = async (ms = 0) => { t += ms; for (let i = 0; i < 6; i++) { await c.tick(); await c.settle(); } };
  return { db, c, prs, go, starts, reads, run: () => db.runsOf('A-1')[0], later: ms => { t += ms; } };
}

async function atLanded(w) {
  await w.go();
  assert.equal(w.run().state, 'waiting');
  assert.equal(w.db.waitingStep(w.run().id)?.id.endsWith('landed'), true, w.db.waitingStep(w.run().id)?.id);
}

test('a merged pull request finishes its run and closes its ticket while the stream is off', async () => {
  const w = world();
  await atLanded(w);
  w.c.configure({ lanes: OFF, slots: 1 });
  w.prs[7].state = 'merged';
  w.db.addEvent({ key: 'm1', source: 'github', type: 'pr.merged', ticket: 'A-1', payload: { repo: 'o/r', prs: [7], number: 7 } });
  await w.go(60 * 60_000);
  assert.equal(w.run().state, 'done');
  assert.equal(w.db.ticket('A-1').stage, 'done');
});

test('an open pull request starts nothing while the stream is off', async () => {
  const w = world();
  await atLanded(w);
  w.c.configure({ lanes: OFF, slots: 1 });
  const reads = w.reads.length;
  await w.go(60 * 60_000);
  assert.equal(w.run().state, 'waiting');
  assert.equal(w.reads.length, reads, 'nothing is read');
});

test('a run whose next step is an agent step starts nothing while the stream is off, merged or not', async () => {
  const w = world();
  await atLanded(w);
  const id = w.run().id;
  // Send the run back to its agent step, with its pull request merged on record.
  const land = w.db.raw.prepare(`SELECT id FROM steps WHERE run=? AND id LIKE '%/land'`).get(id)?.id ?? 'build/land';
  w.db.raw.prepare(`DELETE FROM steps WHERE run=? AND id=?`).run(id, land);
  w.db.raw.prepare(`UPDATE steps SET id=? WHERE run=? AND state='waiting'`).run(land, id);
  assert.match(w.db.waitingStep(id)?.id ?? '', /\/land$/);
  w.c.configure({ lanes: OFF, slots: 1 });
  w.prs[7].state = 'merged';
  w.db.addEvent({ key: 'm1', source: 'github', type: 'pr.merged', ticket: 'A-1', payload: { repo: 'o/r', prs: [7], number: 7 } });
  const starts = w.starts.length;
  await w.go(60 * 60_000);
  assert.equal(w.run().state, 'waiting');
  assert.equal(w.starts.length, starts);
});
