// A due check in which code reads a proof is read at once, with no slot of the machine: seven proofs sat held with
// "waits: no free slot on this machine" while their commands, run by hand, had met their targets). A proof an agent reads still waits.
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
import { dueProofs, nextCheckOf } from '../src/proof-schedule.mjs';
import { filed } from './fixtures/filed.mjs';
import { typedProof } from './fixtures/proof.mjs';

const MIN = 60_000, HOUR = 60 * MIN, T0 = Date.UTC(2026, 11, 28, 8);
const CMD = (command, more = {}) => typedProof({ target: { comparison: '>=', number: 3, unit: 'count' }, source: { type: 'command', command, read: 'the count', select: 'number' }, readOn: 'engine Mac', trigger: { type: 'clock', every: 5, unit: 'minutes' }, ...more });
const JUDGED = typedProof({ target: { comparison: '>=', number: 3, unit: 'count' }, source: { type: 'judged-text', text: 'the desk reads page', question: 'How many reads?' }, trigger: { type: 'clock', every: 5, unit: 'minutes' } });
const REVIEW = { id: 'review', steps: [{ id: 'wait', kind: 'wait', until: 'never' }] };
const BUILD = { id: 'build', steps: [{ id: 's', kind: 'code', run: 'hold' }] };

// Every slot of the machine (4) is held by a build; the goal G has the given proofs, each due 5 minutes on.
function world(proofs) {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal G', body: `## Done when\n${proofs.map((_, i) => `- Line ${i + 1}`).join('\n')}` });
  proofs.forEach((p, i) => db.setTypedProof('G', i + 1, p));
  filed(db, 'G');
  const adapters = { tracker: local({ db }) }, calls = [];
  adapters.agent = { run: async a => { calls.push(a); return { status: 'done', result: 'read', proof: { sessionId: 's', turns: 1 }, checkIns: a.outputs.due.proofs.map(p => ({ line: p.line, value: 1, made: new Date(clock.now).toISOString(), method: 'GET /r' })) }; } };
  const { code, waits } = builtins(adapters);
  const hold = new Promise(() => {}), heat = join(mkdtempSync(join(tmpdir(), 'proof-heat-')), 'verdict');
  writeFileSync(heat, 'cool\n');
  const ctl = createController(db, { lanes: [{ id: 'main', catchAll: true, slots: 4 }], slots: 4, minFreeGb: 1, disk: () => 1e12, heatFile: () => heat, heatRiseMs: 0, heatStopMs: 3_600_000, remoteMeter: () => null,
    runbooks: { [PROOF_JOB]: structuredClone(PROOF_RUNBOOK), review: REVIEW, build: BUILD }, code: { ...code, hold: () => hold }, waits: { ...waits, never: async () => false }, adapters });
  const builds = () => { for (let i = 0; i < 4; i++) {
    db.upsertTicket({ id: `b${i}`, source: 's', job: 'build', intent: 'open', title: `b${i}` });
    assert.ok(db.startRun({ id: `b${i}#1`, ticket: `b${i}`, job: 'build', lane: 'main', ttl: 3600_000, runbook: BUILD }));
  } };
  // The commands run in a real shell: wait until no code read is left (the check is ended or holds only a proof an agent reads).
  const settle = async () => { for (let i = 0; i < 200; i++) { await new Promise(r => setTimeout(r, 25)); if (dueProofs(db).every(d => d.lines.every(n => db.lines('G')[n - 1].proof.source.type === 'judged-text'))) break; } };
  return { db, clock, ctl, calls, builds, settle, checks: () => db.runsOf('G').filter(r => r.job === PROOF_JOB) };
}

test('with every slot of the machine in use, a due command proof is read at once and its value stored', async () => {
  const w = world([CMD('printf 9'), CMD('printf 1')]);
  await w.ctl.tick();
  w.builds();
  w.clock.now = T0 + 6 * MIN;
  await w.ctl.tick();
  await w.settle();
  assert.equal(w.checks().length, 0, 'no proof check run took a slot');
  assert.equal(w.db.checkIns('G', 1)[0].value, 9, 'the value the command printed is stored');
  assert.equal(w.db.checkIns('G', 2)[0].value, 1);
  assert.equal(w.db.lines('G')[0].state, 'met', 'it counts as a scheduled check: 9 meets "at least 3"');
  assert.deepEqual(dueProofs(w.db), [], 'the check ended');
  assert.deepEqual(w.calls, [], 'no agent session');
});

test('a proof that an agent reads still waits for a slot, and a command proof beside it is read at once', async () => {
  const w = world([CMD('printf 9'), JUDGED]);
  await w.ctl.tick();
  w.builds();
  w.clock.now = T0 + 6 * MIN;
  await w.ctl.tick();
  await w.settle();
  assert.equal(w.db.checkIns('G', 1)[0].value, 9, 'the command proof is read with no slot');
  assert.equal(w.checks().length, 0, 'the judged proof starts no run while every slot is in use');
  assert.deepEqual(dueProofs(w.db).map(d => d.lines), [[2]], 'it stays pending, alone');
  assert.equal(w.db.checkIns('G', 2).length, 0);
  assert.equal(nextCheckOf(w.db, 'G', w.db.lines('G')[1]).kind, 'running');
});

test('a judged proof alone waits for a slot and no code reads it', async () => {
  const w = world([JUDGED]);
  await w.ctl.tick();
  w.builds();
  w.clock.now = T0 + 6 * MIN;
  await w.ctl.tick();
  await w.settle();
  assert.equal(w.checks().length, 0);
  assert.equal(w.db.checkIns('G', 1).length, 0);
  assert.equal(dueProofs(w.db).length, 1);
});

test('a red command proof is stored at once, and its why step waits for a slot', async () => {
  const w = world([CMD('printf 1', { trigger: { type: 'clock', every: 5, unit: 'minutes' } })]);
  await w.ctl.tick();
  w.builds();
  for (let i = 1; i <= 4; i++) { w.clock.now = T0 + i * 6 * MIN; await w.ctl.tick(); await w.settle(); }
  assert.ok(w.db.checkIns('G', 1).length >= 3, 'each reading was stored with every slot in use');
  assert.equal(w.checks().length, 0, 'a why step needs an agent: no run without a slot');
  assert.equal(dueProofs(w.db)[0]?.carry?.[0]?.line, 1, 'the red proof waits for its why step, carrying what code read');
});
