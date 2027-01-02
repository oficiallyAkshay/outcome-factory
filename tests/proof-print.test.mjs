// A judged-text proof names the evidence it reads, and an agent reads it only when the fingerprint of that evidence changed
// (src/proof-print.mjs, src/proof-read.mjs readDue).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { parseResult } from '../adapters/agent/result.mjs';
import { PROOF_JOB, PROOF_RUNBOOK } from '../src/proof-read.mjs';
import { fingerprint, normalize } from '../src/proof-print.mjs';
import { nextCheckOf } from '../src/proof-schedule.mjs';
import { lastLook } from '../src/proof-look.mjs';
import { proofFaults } from '../src/proof-typed.mjs';
import { proofsFaults, writeProofs } from '../src/proof-write.mjs';
import { shapeFaults } from '../src/watch.mjs';
import { filed } from './fixtures/filed.mjs';
import { typedProof } from './fixtures/proof.mjs';
import { clock } from '../src/time.mjs';

const MIN = 60_000, HOUR = 60 * MIN, T0 = Date.UTC(2026, 11, 24, 9);
const run = (id, at, conclusion = 'success') => JSON.stringify({ workflow_runs: [{ id, run_number: id + 1, conclusion, head_sha: 'abc', created_at: at, updated_at: at, html_url: `https://x.test/runs/${id}` }] });
const ctxOf = text => ({ gh: async () => text(), onEngine: true });
const CI = { type: 'ci-check', repo: 'org/web', workflow: 'ci', branch: 'main', select: 'field:workflow_runs.0.conclusion' };

test('the same source state under a new run and a later time gives the same fingerprint; a changed state gives another', async () => {
  const src = { type: 'judged-text', text: 't', question: 'Is the build plain?', evidence: [CI] };
  const a = await fingerprint(src, ctxOf(() => run(100, '2026-12-24T09:00:00Z')));
  const b = await fingerprint(src, ctxOf(() => run(207, '2026-12-25T17:45:10Z')));
  const c = await fingerprint(src, ctxOf(() => run(207, '2026-12-25T17:45:10Z', 'failure')));
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(a, b, 'a new run id and a later time change nothing');
  assert.notEqual(a, c, 'a new conclusion does');
  assert.equal(normalize('built at 2026-12-24T09:00:00Z, run 55: ok'), normalize('built at 2026-12-26 11:30:02, run 91: ok'));
  assert.equal(await fingerprint({ ...src, evidence: undefined }, ctxOf(() => '')), null, 'no evidence: no fingerprint');
  assert.equal(await fingerprint(src, { gh: async () => { throw new Error('down'); } }), null, 'a source that cannot be read: no fingerprint');
});

const EVIDENCE = [{ type: 'command', command: 'cat state.json', read: 'the state', select: 'field:n' }];
const judged = (evidence, readOn = 'engine Mac') => typedProof({ target: { comparison: '>=', number: 3, unit: 'count' }, readOn, source: { type: 'judged-text', text: 'the page', question: 'How many pages are open now?', ...(evidence ? { evidence } : {}) } });

// One outcome, one judged line on a one-hour clock, and an agent that gives value 1 and is counted.
function world(proof) {
  const clock = { now: T0 }, db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal', body: '## Done when\n- Pages stay open [pages]' });
  db.setTypedProof('G', 1, proof); filed(db, 'G');
  const calls = [], adapters = { tracker: local({ db }) };
  adapters.agent = { run: async a => { calls.push(a); return { ...parseResult(`RESULT: ${JSON.stringify({ status: 'done', result: 'read', checkIns: a.outputs.due.proofs.map(p => ({ line: p.line, value: 1 })) })}`), proof: { sessionId: `s${calls.length}`, turns: 1 } }; } };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: [{ id: 'main', catchAll: true, slots: 2, mode: 'live' }], slots: 2, runbooks: { [PROOF_JOB]: structuredClone(PROOF_RUNBOOK), review: { id: 'review', steps: [{ id: 'wait', kind: 'wait', until: 'never' }] } },
    code, waits: { ...waits, never: async () => false }, adapters, log: () => {} });
  const pass = async at => { clock.now = at; for (let i = 0; i < 3; i++) { await c.tick(); await c.settle(); } };
  const first = pass(T0);
  return { db, calls, pass: async at => { await first; await pass(at); } };
}

test('a judged proof whose evidence did not change starts no agent at its clock tick and stores no check-in; a changed one does', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'print-')), file = join(dir, 'state.json');
  const state = (n, stamp) => writeFileSync(file, JSON.stringify({ n, updated_at: stamp, run_id: stamp.length + n }));
  const w = world(judged([{ ...EVIDENCE[0], command: `cat ${file}` }]));
  state(2, '2026-12-24T09:00:00Z');
  await w.pass(T0 + HOUR);
  assert.equal(w.calls.length, 1, 'the first read starts an agent');
  assert.equal(w.db.checkIns('G', 1).length, 1);
  state(2, '2026-12-24T10:30:00Z');
  await w.pass(T0 + 2 * HOUR);
  await w.pass(T0 + 3 * HOUR);
  assert.equal(w.calls.length, 1, 'only times moved: no agent starts at the clock ticks');
  assert.equal(w.db.checkIns('G', 1).length, 1, 'a skipped read stores no check-in');
  assert.notEqual(w.db.lines('G')[0].state, 'not met');
  state(3, '2026-12-24T12:00:00Z');
  await w.pass(T0 + 4 * HOUR);
  assert.equal(w.calls.length, 2, 'the state changed: an agent reads');
  assert.equal(w.db.checkIns('G', 1).length, 2);
  t.diagnostic('ok');
});

test('a failed read waits as the back-off says, then reads again', async () => {
  const w = world(judged([{ ...EVIDENCE[0], command: 'printf {}' }]));
  w.db.kv('proofprint:G:pages', JSON.stringify({ print: null, at: T0 + HOUR - MIN, failed: 1 }));
  await w.pass(T0 + HOUR);
  const proofReads = () => w.calls.filter(a => a.outputs.due.proofs.length).length; // not the ask for what the line waits on
  assert.equal(proofReads(), 0, 'the failure is 1 minute old and the back-off is 5: no read');
  await w.pass(T0 + 2 * HOUR);
  assert.equal(proofReads(), 1, 'the back-off has passed: a read follows');
});

test('an old judged proof with no named evidence is read at most once a day', async () => {
  const w = world(judged(null));
  await w.pass(T0 + HOUR);
  await w.pass(T0 + 5 * HOUR);
  await w.pass(T0 + 20 * HOUR);
  assert.equal(w.calls.length, 1, 'a day has not passed');
  const look = lastLook(w.db, 'G', w.db.lines('G')[0]);
  assert.match(look.result, /read at most once a day/);
  assert.equal(look.result.split('next read is ')[1], clock(look.next, { day: true, now: T0 + 20 * HOUR }), 'the line gives the next read');
  assert.ok(look.next > T0 + 20 * HOUR && look.next <= T0 + 26 * HOUR);
  await w.pass(T0 + 26 * HOUR);
  assert.equal(w.calls.length, 2, 'a day later it is read again');
});

test('a new or changed judged proof with no evidence, or evidence code cannot fingerprint, is refused at each proof door', () => {
  const lines = [{ line: 1, text: 'Pages stay open' }];
  const bad = [[null, /source\.evidence: missing/], [[], /source\.evidence: missing/],
    [[{ type: 'judged-text', text: 'a', question: 'b' }], /code cannot fingerprint it/], [[{ type: 'nope' }], /code cannot fingerprint it/],
    [[{ type: 'web-page', url: 'https://example.com', read: 'x' }], /select/], [[{ type: 'file', path: '/x', read: 'x', select: 'count:' }], /engine Mac only/]];
  for (const [evidence, why] of bad) {
    const proof = judged(evidence, evidence?.[0]?.type === 'file' ? 'anywhere' : 'engine Mac');
    assert.match(proofFaults(proof, { select: true }).map(f => `${f.field}: ${f.reason}`).join('; '), why, JSON.stringify(evidence));
    assert.match(proofsFaults([{ line: 1, proof }], lines)[0], why, 'the draft and filing door');
    assert.match(shapeFaults({ lines: [{ line: 1, result: 'wait', addProof: proof }] }, 1)[0], why, 'a review\'s addProof');
    const db = open(':memory:');
    db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal', body: '## Done when\n- Pages stay open' });
    assert.throws(() => writeProofs(db, 'G', [{ line: 1, proof }]), why, 'the one writer');
  }
  assert.deepEqual(proofFaults(judged(EVIDENCE), { select: true }), [], 'named evidence is taken');
  assert.deepEqual(proofFaults(judged(null)), [], 'an old proof with none still loads');
});

test('a judged proof whose source changed is read on the next tick; a changed clock alone starts no extra read; next names a real time', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'print-')), file = join(dir, 'state.json');
  writeFileSync(file, JSON.stringify({ n: 2 }));
  const w = world(judged(null));
  await w.pass(T0 + HOUR);
  assert.equal(w.calls.length, 1, 'the old proof is read once');
  const l = () => w.db.lines('G')[0], now = () => w.db.now();
  const later = T0 + 2 * HOUR;
  assert.equal(nextCheckOf(w.db, 'G', l(), { now: later }).at >= T0 + HOUR + 24 * HOUR, true, 'a day-gated proof names a time a read can start');
  // Only the clock changes: the count stands and nothing is read sooner.
  const p = l().proof;
  w.db.setTypedProof('G', 1, { ...p, trigger: { ...p.trigger, clock: { ...(p.trigger.clock ?? {}), every: 2 } } });
  await w.pass(T0 + 3 * HOUR);
  await w.pass(T0 + 8 * HOUR);
  assert.equal(w.calls.length, 1, 'a changed clock alone starts no extra read');
  // A new source: the old read counted for the old proof, so the next tick reads.
  w.db.setTypedProof('G', 1, { ...l().proof, source: { ...p.source, evidence: [{ ...EVIDENCE[0], command: `cat ${file}` }] } });
  await w.pass(T0 + 9 * HOUR);
  assert.equal(w.calls.length, 2, 'a changed source is read on the next tick, not a day later');
  assert.ok(now() >= 0);
});
