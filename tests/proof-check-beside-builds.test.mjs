// Proof checks start while builds hold every slot and Railway cells are busy. A run on a Railway cell holds no slot of a machine for
// a check; at most two checks run at once (one less than sideJobs); a check due for more than 15 minutes says on its card what holds it.
// Live, 2026-12-23: the total was 4, 5 of 9 runs sat on Railway cells, and no proof check started for hours.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { PROOF_JOB, PROOF_RUNBOOK } from '../src/proof-read.mjs';
import { nextCheckOf, proofWaits } from '../src/proof-schedule.mjs';
import { PLACE } from '../adapters/agent/remote.mjs';
import { CELL } from '../src/burst.mjs';
import { filed } from './fixtures/filed.mjs';
import { typedProof } from './fixtures/proof.mjs';

const MIN = 60_000, HOUR = 60 * MIN, T0 = Date.UTC(2026, 11, 23, 8);
const READS = typedProof({ target: { comparison: '>=', number: 3, unit: 'count' }, source: { type: 'judged-text', text: 'the desk reads page', question: 'How many reads?' }, trigger: { type: 'clock', every: 1, unit: 'hours' } });
const REVIEW = { id: 'review', steps: [{ id: 'wait', kind: 'wait', until: 'never' }] };
const BUILD = { id: 'build', steps: [{ id: 's', kind: 'code', run: 'hold' }] };

// `cells` runs on Railway cells and `here` builds on the machines (total 4), and `due` outcomes whose proof falls due an hour on.
function world({ cells, here, due, hot = false }) {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  const ids = Array.from({ length: due }, (_, i) => `G${i + 1}`);
  for (const id of ids) { db.upsertTicket({ id, source: 's', job: 'review', intent: 'open', title: `Goal ${id}`, body: '## Done when\n- Posts have 3 reads' }); db.setTypedProof(id, 1, READS); filed(db, id); }
  const adapters = { tracker: local({ db }) };
  const release = [];
  adapters.agent = { burst: true, run: async a => { await new Promise(ok => release.push(ok)); return { status: 'done', result: 'read', proof: { sessionId: 's', turns: 1 }, checkIns: a.outputs.due.proofs.map(p => ({ line: p.line, value: 1, made: new Date(clock.now).toISOString(), method: 'GET /r' })) }; } };
  const { code, waits } = builtins(adapters);
  const hold = new Promise(() => {}), heat = join(mkdtempSync(join(tmpdir(), 'proof-heat-')), 'verdict');
  writeFileSync(heat, hot ? 'hot\n' : 'cool\n');
  const ctl = createController(db, { lanes: [{ id: 'main', catchAll: true, slots: 9 }, { id: 'spare', slots: 1 }], slots: 4, minFreeGb: 0, disk: () => 1e12, heatFile: () => heat, heatRiseMs: 0, heatStopMs: 3_600_000, remoteMeter: () => null,
    runbooks: { [PROOF_JOB]: structuredClone(PROOF_RUNBOOK), review: REVIEW, build: BUILD }, code: { ...code, hold: () => hold }, waits: { ...waits, never: async () => false }, adapters });
  const builds = () => { for (let i = 0; i < cells + here; i++) {
    const id = `b${i}`;
    db.upsertTicket({ id, source: 's', job: 'build', intent: 'open', title: id });
    const r = `${id}#1`;
    assert.ok(db.startRun({ id: r, ticket: id, job: 'build', lane: 'main', ttl: 3600_000, runbook: BUILD }));
    if (i < cells) { db.kv(`${PLACE}${r}`, `burst:cell${i}`); db.kv(`${CELL}cell${i}`, JSON.stringify({ id: `cell${i}`, state: 'up', url: `c${i}.example.invalid`, startedAt: db.now(), upAt: db.now(), idleSince: null, run: r })); }
  } };
  return { builds, db, clock, ctl, ids, release, checks: () => ids.flatMap(id => db.runsOf(id).filter(r => r.job === PROOF_JOB)) };
}

test('two due proof checks start with 5 runs on Railway cells and 4 on the machines, total 4', async () => {
  const w = world({ cells: 5, here: 4, due: 2 });
  await w.ctl.tick();
  w.builds();
  w.clock.now = T0 + HOUR + MIN;
  await w.ctl.tick();
  assert.equal(w.checks().length, 2, 'both proof checks start');
});

test('a third due check waits until one of the two ends', async () => {
  const w = world({ cells: 5, here: 4, due: 3 });
  await w.ctl.tick();
  w.builds();
  w.clock.now = T0 + HOUR + MIN;
  await w.ctl.tick();
  assert.equal(w.checks().length, 2, 'two checks run beside the builds');
  await w.ctl.tick();
  assert.equal(w.checks().length, 2, 'the third waits');
  for (let i = 0; i < 100 && !w.release.length; i++) await new Promise(r => setTimeout(r, 10));
  w.release.shift()();
  for (let i = 0; i < 20 && w.checks().length < 3; i++) { await new Promise(r => setTimeout(r, 10)); await w.ctl.tick(); }
  assert.equal(w.checks().length, 3, 'the third starts once one ended');
});

test('the card of a proof due for more than 15 minutes names what holds it', async () => {
  const w = world({ cells: 0, here: 4, due: 3 });
  await w.ctl.tick();
  w.builds();
  w.clock.now = T0 + HOUR + MIN;
  await w.ctl.tick();
  const held = w.ids.find(id => !w.db.runsOf(id).some(r => r.job === PROOF_JOB));
  assert.ok(held, 'one check waits');
  const line = () => w.db.lines(held)[0];
  assert.equal(nextCheckOf(w.db, held, line()).holds, undefined, 'not 15 minutes yet');
  w.clock.now += 16 * MIN;
  await w.ctl.tick();
  assert.match(nextCheckOf(w.db, held, line()).holds, /^waits: 2 proof checks run now, the most at once \(the setting sideJobs is 3\)/);
});

test('each proof check run records how long its check waited and what held it', async () => {
  const w = world({ cells: 0, here: 4, due: 3 });
  await w.ctl.tick();
  w.builds();
  const taken = T0 + HOUR + MIN;
  w.clock.now = taken;
  await w.ctl.tick();
  const held = w.ids.find(id => !w.db.runsOf(id).some(r => r.job === PROOF_JOB));
  w.clock.now = taken + 5 * MIN;
  for (let i = 0; i < 100 && !w.release.length; i++) await new Promise(r => setTimeout(r, 10));
  w.release.shift()();
  for (let i = 0; i < 20 && !w.db.runsOf(held).some(r => r.job === PROOF_JOB); i++) { await new Promise(r => setTimeout(r, 10)); await w.ctl.tick(); }
  const waits = proofWaits(w.db), mine = waits.find(x => x.outcome === held);
  assert.equal(waits.length, 3);
  assert.equal(mine.waited_ms, 5 * MIN, 'the wait counts from the time the check was taken');
  assert.equal(mine.held, '2 proof checks run now, the most at once (the setting sideJobs is 3)');
  assert.equal(waits.find(x => x.outcome !== held).waited_ms, 0, 'a check that started at once waited 0');
  assert.equal(waits.find(x => x.outcome !== held).held, undefined);
});

test('two due checks start on a hot machine while builds hold every slot', async () => {
  const w = world({ cells: 0, here: 4, due: 2, hot: true });
  await w.ctl.tick();
  w.builds();
  w.clock.now = T0 + HOUR + MIN;
  await w.ctl.tick();
  assert.equal(w.checks().length, 2, 'a hot machine holds no proof check');
});
