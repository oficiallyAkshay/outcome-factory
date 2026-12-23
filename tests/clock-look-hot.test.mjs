// A due Clock look runs at its due time while the Mac is hot. Live, 2026-12-20: an outcome's every-6-hours Clock look was due at
// 03:23 Eastern and no look ran for hours: the heat cap held the factory at 1 and a build held that one slot. A proof check of a
// Clock proof is a short run: it starts in a live stream with a free slot as Settings set it (the heat cap does not hold it back),
// and the heat withdraw keeps it, as it keeps a watcher's look in its apply step.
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
import { filed } from './fixtures/filed.mjs';
import { typedProof } from './fixtures/proof.mjs';

const MIN = 60_000, HOUR = 60 * MIN, T0 = Date.UTC(2026, 11, 20, 8, 23);
const LINES = '## Done when\n- Posts have 3 reads [reads]';
const READS = typedProof({ target: { comparison: '>=', number: 3, unit: 'count' }, trigger: { type: 'clock', every: 6, unit: 'hours' } });
const REVIEW = { id: 'review', steps: [{ id: 'wait', kind: 'wait', until: 'never' }] };
const until = async (fn, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await new Promise(r => setTimeout(r, 5)); } return false; };

test('a due Clock look starts within one tick of its due time and finishes while the heat cap is at 1 and a build holds it', async () => {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal G', body: LINES }); db.setTypedProof('G', 1, READS); filed(db, 'G');
  db.upsertTicket({ id: 'B', source: 's', job: 'review', intent: 'open', title: 'Goal B', body: '## Done when\n- The editor ships\n' });
  db.upsertTicket({ id: 'b1', source: 's', parent: 'B', outcome: 'B', job: 'build', intent: 'open', repo: 'r', line: 1, title: 'Build the editor' });
  const heat = join(mkdtempSync(join(tmpdir(), 'heat-')), 'verdict');
  writeFileSync(heat, 'hot\n'); // Virama: the Mac is hot
  const adapters = { tracker: local({ db }) };
  adapters.agent = { run: async a => ({ status: 'done', result: 'read', proof: { sessionId: 's1', turns: 1 }, checkIns: a.outputs.due.proofs.map(p => ({ line: p.line, value: 1, made: new Date(clock.now).toISOString(), method: 'GET /api/reads' })) }) };
  const { code, waits } = builtins(adapters);
  let free; const gate = new Promise(ok => { free = ok; });
  const ctl = createController(db, { lanes: [{ id: 'main', catchAll: true, slots: 2 }], slots: 2, minFreeGb: 0, disk: () => 1e12, heatFile: () => heat,
    runbooks: { [PROOF_JOB]: structuredClone(PROOF_RUNBOOK), review: REVIEW, build: { id: 'build', steps: [{ id: 's', kind: 'code', run: 'hold' }] } },
    code: { ...code, hold: async () => { await gate; return { ok: true }; } }, waits: { ...waits, never: async () => false }, adapters });
  // The outcome's own review starts and waits (it holds no slot); then the build takes the one slot.
  for (let i = 0; i < 5 && !db.runsOf('b1').some(r => r.state === 'running'); i++) { await ctl.tick(); await until(() => db.runsOf('G').some(r => r.state === 'waiting')); }
  assert.ok(db.runsOf('b1').some(r => r.state === 'running'), 'the build holds the one slot');
  assert.deepEqual((({ total, reason }) => ({ total, reason }))(db.heat()), { total: 1, reason: 'hot' }, 'the heat cap is at 1');
  clock.now = T0 + 6 * HOUR; // the look is due
  await ctl.tick();
  const look = db.runsOf('G').find(r => r.job === PROOF_JOB);
  assert.ok(look, 'the Clock look starts on the tick it falls due');
  await ctl.tick(); // the withdraw plan runs again with the look at work
  assert.ok(await until(() => db.run(look.id).state === 'done'), `the look finishes (it is ${db.run(look.id).state}, ${db.run(look.id).end_reason ?? 'no reason'})`);
  assert.equal(db.checkIns('G', 1)[0]?.value, 1, 'the line gets its reading');
  assert.equal(db.runsOf('b1').at(-1).state, 'running', 'the build keeps its slot');
  assert.deepEqual((({ total, reason }) => ({ total, reason }))(db.heat()), { total: 1, reason: 'hot' }, 'the heat cap is still at 1');
  free(); await ctl.settle();
});
