// Proof checks beside builds and busy Railway cells. A check takes one slot of this machine and one of its work stream. A run on a
// Railway cell holds a slot of its stream and none of a machine. A check due for more than 15 minutes says on its card what holds it.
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
import { sideRoom, sideRuns } from '../src/router.mjs';
import { PLACE } from '../adapters/agent/remote.mjs';
import { CELL } from '../src/burst.mjs';
import { filed } from './fixtures/filed.mjs';
import { typedProof } from './fixtures/proof.mjs';

const MIN = 60_000, HOUR = 60 * MIN, T0 = Date.UTC(2026, 11, 23, 8);
const READS = typedProof({ target: { comparison: '>=', number: 3, unit: 'count' }, source: { type: 'judged-text', text: 'the desk reads page', question: 'How many reads?' }, trigger: { type: 'clock', every: 1, unit: 'hours' } });
const REVIEW = { id: 'review', steps: [{ id: 'wait', kind: 'wait', until: 'never' }] };
const BUILD = { id: 'build', steps: [{ id: 's', kind: 'code', run: 'hold' }] };

// `cells` runs on Railway cells and `here` builds on the machines (total 4), and `due` outcomes whose proof falls due an hour on.
function world({ cells, here, due, hot = false, disk = () => 1e12 }) {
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
  const ctl = createController(db, { lanes: [{ id: 'main', catchAll: true, slots: 9 }, { id: 'spare', slots: 1 }], slots: 4, minFreeGb: 1, disk, heatFile: () => heat, heatRiseMs: 0, heatStopMs: 3_600_000, remoteMeter: () => null,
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

test('two due proof checks start with 5 runs on Railway cells and 2 on the machines, total 4: a cell takes no machine slot', async () => {
  const w = world({ cells: 5, here: 2, due: 2 });
  await w.ctl.tick();
  w.builds();
  w.clock.now = T0 + HOUR + MIN;
  await w.ctl.tick();
  assert.equal(w.checks().length, 2, 'both proof checks start');
});

test('12 due checks take the free slots only, and none is a side job', async () => {
  const w = world({ cells: 5, here: 2, due: 12 });
  await w.ctl.tick();
  w.builds();
  w.clock.now = T0 + HOUR + MIN;
  await w.ctl.tick();
  assert.equal(w.checks().length, 2);
  assert.equal(sideRuns(w.db).length, 0);
  assert.equal(sideRoom(w.db, 3), 3);
});

test('a check whose work stream has every slot in use waits, and its card names the stream', async () => {
  const w = world({ cells: 5, here: 4, due: 1 });
  await w.ctl.tick();
  w.builds();
  w.clock.now = T0 + HOUR + MIN;
  await w.ctl.tick();
  w.clock.now += 16 * MIN;
  await w.ctl.tick();
  assert.equal(w.checks().length, 0);
  assert.equal(nextCheckOf(w.db, 'G1', w.db.lines('G1')[0]).holds, 'waits: no free slot in the work stream main');
});

// A full disk stops every start: the only kind of thing that still holds a check.
test('the card of a proof due for more than 15 minutes names what holds it, and its run records the wait', async () => {
  let free = 1e12;
  const w = world({ cells: 0, here: 2, due: 2, disk: () => free });
  await w.ctl.tick();
  w.builds();
  const taken = T0 + HOUR + MIN, line = () => w.db.lines('G1')[0];
  w.clock.now = taken;
  free = 1;
  await w.ctl.tick();
  assert.equal(w.checks().length, 0);
  assert.equal(nextCheckOf(w.db, 'G1', line()).holds, undefined, 'not 15 minutes yet');
  w.clock.now = taken + 16 * MIN;
  await w.ctl.tick();
  assert.match(nextCheckOf(w.db, 'G1', line()).holds, /^waits: .*free/);
  free = 1e12;
  await w.ctl.tick();
  assert.equal(w.checks().length, 2);
  const mine = proofWaits(w.db).find(x => x.outcome === 'G1');
  assert.equal(mine.waited_ms, 16 * MIN, 'the wait counts from the time the check was taken');
  assert.match(mine.held, /free/);
});

test('a check that started at once waited 0 and names nothing that held it', async () => {
  const w = world({ cells: 0, here: 4, due: 1 });
  await w.ctl.tick();
  w.clock.now = T0 + HOUR + MIN;
  await w.ctl.tick();
  const [x] = proofWaits(w.db);
  assert.deepEqual([x.waited_ms, x.held], [0, undefined]);
});

test('a hot machine that has no free slot holds a check, and its card names the machine', async () => {
  const w = world({ cells: 0, here: 4, due: 2, hot: true });
  await w.ctl.tick();
  w.builds();
  w.clock.now = T0 + HOUR + MIN;
  await w.ctl.tick();
  assert.equal(w.checks().length, 0);
  assert.equal(w.db.kv('proofsched:heldon:G1'), 'no free slot on this machine');
});
