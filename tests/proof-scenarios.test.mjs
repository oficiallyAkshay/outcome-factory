// `outcome-factory proof scenarios` (src/proof-scenarios.mjs): every proof case on a scratch engine, one line each, then yes or no.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CASES, runScenarios, scenarioLines, scratch } from '../src/proof-scenarios.mjs';
import { legacyOf } from '../src/proof-typed.mjs';
import { triggerOf } from '../src/proof-schedule.mjs';

const BIN = fileURLToPath(new URL('../bin/of.mjs', import.meta.url));

test('the command runs every case on a scratch engine, prints one line for each, and ends with yes', () => {
  let out, code = 0;
  try { out = execFileSync(process.execPath, ['--no-warnings', BIN, 'proof', 'scenarios'], { encoding: 'utf8', stdio: 'pipe', cwd: fileURLToPath(new URL('.', import.meta.url)) }); }
  catch (e) { out = e.stdout; code = e.status; }
  const lines = out.trim().split('\n');
  assert.equal(lines.at(-1), 'yes', lines.filter(l => l.startsWith('fail')).join('\n'));
  assert.equal(code, 0);
  assert.equal(lines.length, CASES.length + 1, 'one line for each case, then the verdict');
  assert.ok(lines.slice(0, -1).every(l => l.startsWith('pass\t')));
  const names = CASES.map(c => c.name).join('\n');
  for (const want of [/locked while a build ticket/, /clock trigger/, /"ticket-done"/, /"pr-merged"/, /"ci-finished"/, /"release-published"/, /"run-ended"/, /"report-landed"/,
    /paused work stream/, /full work stream/, /question on another line/, /not yet/, /work missing/, /cannot read/, /proof is wrong/, /edit route counts again/, /chained proof/]) assert.match(names, want);
});

test('breaking any one case makes the command end with no, naming that case', async () => {
  for (const k of CASES) {
    const broken = CASES.map(c => (c === k ? { ...c, run: async make => { const w = await c.run(make); w.db.close(); throw new Error('planted fault'); } } : c));
    const lines = scenarioLines(await runScenarios(broken));
    assert.equal(lines.at(-1), 'no', k.name);
    assert.deepEqual(lines.filter(l => l.startsWith('fail')), [`fail\t${k.name}: planted fault`]);
  }
  assert.deepEqual(scenarioLines([]), ['no'], 'no case run is no proof');
});

test('a scratch engine broken where a real fault would be makes the cases that need it fail', async () => {
  // The read step's session gives every proof 0 and the why step picks nothing: the cases that need a reading or a pick fail.
  const zero = scenarioLines(await runScenarios(CASES, { make: o => scratch({ ...o, read: () => ({ value: 0 }), why: () => [] }) }));
  assert.equal(zero.at(-1), 'no');
  for (const k of [/chained proof/, /clock trigger/, /work missing/, /proof is wrong/]) assert.ok(zero.some(l => l.startsWith('fail\t') && k.test(l)), `${k} still passes`);
  // Every work stream paused: no case that needs a check run passes.
  const paused = scenarioLines(await runScenarios(CASES, { make: o => scratch({ ...o, slots: 0 }) }));
  assert.equal(paused.at(-1), 'no');
  assert.ok(paused.filter(l => l.startsWith('fail\t')).length >= CASES.length - 3, paused.join('\n'));
});

test('a typed chained proof keeps the line it waits for, so "proof met" can wake it', () => {
  const p = { target: 'yes', window: null, trigger: { type: 'event', event: 'proof-met', line: 'reads' }, source: { type: 'board-query', query: 'q' }, readOn: 'anywhere' };
  assert.deepEqual(triggerOf({ proof: legacyOf(p) }), { event: 'proof-met', line: 'reads' });
  assert.deepEqual(triggerOf({ proof: legacyOf({ ...p, trigger: { type: 'event', event: 'pr-merged' } }) }), { event: 'pr-merged' });
  // A line stored before the fix: its Proof row shape has no line, and the typed trigger is read first.
  assert.deepEqual(triggerOf({ typed: p, proof: { ...legacyOf(p), trigger: { type: 'Event', event: 'proof-met' } } }), { event: 'proof-met', line: 'reads' });
});
