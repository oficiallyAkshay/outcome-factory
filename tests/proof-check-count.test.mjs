// Check and count (POST /api/tickets/:id/lines/:line/check with count: true, src/proof-read.mjs checkNow): the owner's check that is stored
// as a scheduled reading is: it can meet the target, a bad one can reset it, and it moves no schedule. Without count nothing changes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { createApi } from '../src/api.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { parseResult } from '../adapters/agent/result.mjs';
import { PROOF_JOB, PROOF_RUNBOOK } from '../src/proof-read.mjs';
import { dueProofs } from '../src/proof-schedule.mjs';
import { filed } from './fixtures/filed.mjs';
import { typedProof } from './fixtures/proof.mjs';
import { pressesOf } from '../src/check-presses.mjs';

const MIN = 60_000, HOUR = 60 * MIN, T0 = Date.UTC(2026, 11, 22, 15);
const LINES = '## Done when\n- Posts have 3 reads [reads]\n- Free disk stays over 10 percent [disk]\n- Disk holds for 2 hours [held]';
const READS = typedProof({ target: { comparison: '>=', number: 3, unit: 'count' }, source: { type: 'judged-text', text: 'the desk reads page', question: 'How many reads?' } });
const DISK = typedProof({ target: { comparison: '>=', number: 10, unit: 'percent' }, trigger: { type: 'clock', every: 5, unit: 'minutes' },
  source: { type: 'command', command: 'printf 42', read: 'the free disk percent', select: 'number' }, readOn: 'engine Mac' });
const REVIEW = { id: 'review', steps: [{ id: 'wait', kind: 'wait', until: 'never' }] };

const ended = async db => { for (let i = 0; i < 600 && pressesOf(db).some(r => !r.end); i++) await new Promise(r => setTimeout(r, 10)); };
async function world({ slots = 2, enginePaused = false, answer = () => ({ checkIns: [] }) } = {}) {
  const clock = { now: T0 }, dir = mkdtempSync(join(tmpdir(), 'count-')), file = join(dir, 'free');
  writeFileSync(file, '42');
  const HELD = typedProof({ target: { comparison: '>=', number: 10, unit: 'percent' }, window: { count: 2, unit: 'hours', reason: 'the limit must keep holding' }, trigger: { type: 'clock', every: 5, unit: 'minutes' },
    source: { type: 'command', command: `cat ${file}`, read: 'the free disk percent', select: 'number' }, readOn: 'engine Mac' });
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Desk goal', body: LINES });
  [READS, DISK, HELD].forEach((p, i) => db.setTypedProof('G', i + 1, p));
  filed(db, 'G');
  const calls = [];
  const adapters = { tracker: local({ db }), agent: { run: async a => { calls.push(a); return { ...parseResult(`RESULT: ${JSON.stringify({ status: 'done', result: 'read', ...answer(a) })}`), proof: { sessionId: `s${calls.length}`, turns: 2 } }; } } };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: [{ id: 'main', catchAll: true, slots, mode: 'live' }], slots: Math.max(slots, 1), runbooks: { [PROOF_JOB]: structuredClone(PROOF_RUNBOOK), review: REVIEW }, code, waits: { ...waits, never: async () => false }, adapters, log: () => {} });
  const srv = createApi(db, { tracker: adapters.tracker, paused: () => (enginePaused ? 'paused by the owner' : false) }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const check = async (line, b) => { const r = await fetch(`${base}/api/tickets/G/lines/${line}/check`, { method: 'POST', ...(b ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) } : {}) }); const out = { status: r.status, body: await r.json() };
    if (out.status === 202 && out.body.read === 'code') { await ended(db); out.body.proof = await (await fetch(`${base}/api/tickets/G/lines/${line}/proof`)).json(); } // the read runs in the background
    return out; };
  const pass = async (n = 3) => { for (let i = 0; i < n; i++) { await c.tick(); await c.settle(); } clock.now += MIN; };
  return { db, clock, c, calls, srv, check, pass, file };
}
const schedule = db => [...db.kvPrefixed('proofsched:')].filter(([k]) => !k.startsWith('proofsched:asked') && !k.startsWith('proofsched:pending:'));
const metEvents = db => db.eventsOf(['G']).filter(e => e.type === 'proof.met');

test('a good counted check on a command proof is stored as a scheduled reading is: it counts, meets the target, and says who asked', async t => {
  const w = await world();
  t.after(() => w.srv.close());
  await w.pass();
  const before = schedule(w.db);
  const r = await w.check('disk', { count: true });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  assert.equal(r.body.read, 'code');
  assert.deepEqual(w.db.checkIns('G', 2, { manual: true }).map(c => [c.value, c.manual, c.by]), [[42, undefined, 'owner']], 'one reading, not manual');
  assert.deepEqual(w.db.checkIns('G', 2).map(c => c.value), [42], 'a counting path reads it');
  const shown = r.body.proof.checkIns;
  assert.deepEqual(shown.map(c => [c.kind, c.value, c.manual, c.counts, c.by]), [['value', 42, undefined, true, 'owner']], 'the history shows who asked and that it counted');
  assert.equal(r.body.proof.state, 'met');
  assert.equal(w.db.lines('G')[1].state, 'met');
  assert.equal(metEvents(w.db).length, 1, 'one "proof met"');
  assert.deepEqual(schedule(w.db), before, 'the schedule did not move');
  assert.deepEqual(w.calls, [], 'no model session');
});

test('a bad counted check resets a held count: a good reading after it starts the window again', async t => {
  const w = await world();
  t.after(() => w.srv.close());
  await w.pass();
  assert.equal((await w.check('held', { count: true })).status, 202);
  assert.equal(w.db.lines('G')[2].mark.state, 'waiting', 'held 2 hours, not met yet');
  w.clock.now += 30 * MIN;
  writeFileSync(w.file, '3');
  const bad = await w.check('held', { count: true });
  assert.equal(bad.status, 202, JSON.stringify(bad.body));
  assert.deepEqual(bad.body.proof.checkIns.map(c => [c.value, c.counts, c.by]), [[42, true, 'owner'], [3, true, 'owner']], 'the miss is stored and counted');
  assert.equal(bad.body.proof.waitsOn, 'target', 'the newest reading misses');
  writeFileSync(w.file, '42');
  w.clock.now += 30 * MIN;
  assert.equal((await w.check('held', { count: true })).status, 202);
  w.clock.now += 100 * MIN; // 2h10m after the first reading, 100 minutes after the restart
  const last = await w.check('held', { count: true });
  assert.equal(last.body.proof.state, 'waiting', 'the miss reset the window: 100 minutes since it is not 2 hours');
  w.clock.now += 30 * MIN;
  assert.equal((await w.check('held', { count: true })).body.proof.state, 'met', 'a window held 2 hours after the miss is met');
  assert.equal(metEvents(w.db).length, 1);
});

test('without count a check still counts for nothing, also with count false', async t => {
  const w = await world();
  t.after(() => w.srv.close());
  await w.pass();
  for (const b of [undefined, {}, { count: false }]) {
    const r = await w.check('disk', b);
    assert.equal(r.status, 202);
    assert.deepEqual(r.body.proof.checkIns.map(c => [c.manual, c.counts]).at(-1), [true, false]);
  }
  assert.deepEqual(w.db.checkIns('G', 2), []);
  assert.deepEqual(metEvents(w.db), []);
  assert.equal((await w.check('disk', { count: 'yes' })).status, 400, 'count is true or false');
});

test('a counted check on any other proof is queued, read by a proof check run, and counted as a scheduled reading is', async t => {
  const w = await world({ slots: 1, answer: a => ({ checkIns: a.outputs.due.proofs.map(p => ({ line: p.line, value: 5 })) }) });
  t.after(() => w.srv.close());
  await w.pass();
  const r = await w.check('reads', { count: true });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  assert.equal(r.body.read, 'queued');
  assert.deepEqual([r.body.proof.next.kind, r.body.proof.next.phase, r.body.proof.next.manual], ['running', 'queued', undefined], 'counts: not a manual check');
  const again = await w.check('reads', { count: true });
  assert.equal(again.status, 409, 'a second press while it is queued is refused');
  assert.equal(again.body.code, 'busy');
  await w.pass();
  assert.equal(w.calls.length, 1, 'one read');
  assert.deepEqual(w.db.checkIns('G', 1).map(c => [c.value, c.by]), [[5, 'owner']], 'stored once, counted, with who asked');
  assert.equal(w.db.lines('G')[0].state, 'met');
  assert.equal(metEvents(w.db).length, 1);
  assert.deepEqual(dueProofs(w.db), [], 'the check ended');
});

test('a counted check is refused for the same cases and with the same words as Check now', async t => {
  const w = await world({ enginePaused: true });
  t.after(() => w.srv.close());
  await w.pass();
  // While the engine is paused an agent read ends at once as unread (202); every other refusal stays a 409.
  const both = async (line, code) => {
    const a = await w.check(line), b = await w.check(line, { count: true });
    if (code === 'engine_paused') { assert.deepEqual([a.status, b.status], [202, 202]); return; }
    assert.equal(b.status, 409, JSON.stringify(b.body));
    assert.deepEqual([b.status, b.body.code, b.body.error], [a.status, a.body.code, a.body.error]);
    assert.equal(b.body.code, code);
  };
  await both('reads', 'engine_paused');
  w.db.upsertTicket({ id: 'G-b', source: 's', parent: 'G', outcome: 'G', job: 'build', intent: 'open', repo: 'r', line: 1, title: 'Fix reads' });
  await both('reads', 'locked');
  w.db.addEntry({ ticket: 'G', kind: 'question', round: 1, body: { text: 'Keep watching?', choices: [{ label: 'Keep watching' }], watch: [2] } });
  await both('disk', 'held');
  assert.deepEqual(w.db.checkIns('G', 2, { manual: true }), [], 'a refused check stores nothing');
  assert.equal((await w.check(9, { count: true })).status, 404);
  w.db.judgeLines('G', null, [{ line: 3, state: 'met', value: '42', evidence: 'met', method: null }]);
  await both('held', 'met');
  w.db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'closed', title: 'Desk goal', body: LINES });
  await both('disk', 'closed');
});

test('two counted checks at once on one command proof store one reading', async t => {
  const w = await world();
  t.after(() => w.srv.close());
  await w.pass();
  // a read that takes a moment, so the second press always arrives while the first still runs
  w.db.setTypedProof('G', 2, typedProof({ target: { comparison: '>=', number: 10, unit: 'percent' }, trigger: { type: 'clock', every: 5, unit: 'minutes' },
    source: { type: 'command', command: 'sleep 1; printf 42', read: 'the free disk percent', select: 'number' }, readOn: 'engine Mac' }));
  const both = await Promise.all([w.check('disk', { count: true }), w.check('disk', { count: true })]);
  assert.deepEqual(both.map(r => r.status), [202, 202], JSON.stringify(both.map(r => r.body)));
  assert.equal(both[0].body.press, both[1].body.press, 'the second press joins the first: one read');
  assert.equal(w.db.checkIns('G', 2).length, 1, 'counted once');
});
