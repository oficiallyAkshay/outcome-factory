// The owner's check of one proof now (POST /api/tickets/:id/lines/:line/check, src/proof-read.mjs checkNow): code reads a command
// proof at once; any other proof is queued and the next tick starts one proof check run for it, in a paused stream too. Its check-in
// is stored manual: shown, never counted, and it closes no line, files nothing and moves no schedule.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { createApi } from '../src/api.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { parseResult } from '../adapters/agent/result.mjs';
import { PROOF_JOB, PROOF_RUNBOOK } from '../src/proof-read.mjs';
import { dueProofs, scheduleProofs } from '../src/proof-schedule.mjs';
import { filed } from './fixtures/filed.mjs';
import { typedProof } from './fixtures/proof.mjs';
import { pressesOf } from '../src/check-presses.mjs';

const MIN = 60_000, HOUR = 60 * MIN, T0 = Date.UTC(2026, 11, 22, 15);
const LINES = '## Done when\n- Posts have 3 reads [reads]\n- Errors stay at 0 [errors]\n- Free disk stays over 10 percent [disk]\n- Ship the editor';
const READS = typedProof({ target: { comparison: '>=', number: 3, unit: 'count' }, source: { type: 'judged-text', text: 'the desk reads page', question: 'How many reads?' } });
const ERRORS = typedProof({ target: { comparison: '<=', number: 0, unit: 'count' }, source: { type: 'judged-text', text: 'the desk errors page', question: 'How many errors?' } });
const DISK = typedProof({ target: { comparison: '>=', number: 10, unit: 'percent' }, trigger: { type: 'clock', every: 5, unit: 'minutes' },
  source: { type: 'command', command: 'printf 42', read: 'the free disk percent', select: 'number' }, readOn: 'engine Mac' });
const REVIEW = { id: 'review', steps: [{ id: 'wait', kind: 'wait', until: 'never' }] };

async function world({ slots = 2, mode = 'live', answer = () => ({ checkIns: [] }), enginePaused = false, fail = null } = {}) {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', created: 0, title: 'Desk goal', body: LINES });
  [READS, ERRORS, DISK].forEach((p, i) => db.setTypedProof('G', i + 1, p));
  filed(db, 'G');
  const calls = [], said = [];
  const adapters = { tracker: local({ db }), agent: { run: async a => { calls.push(a); if (fail) throw new Error(fail); return { ...parseResult(`RESULT: ${JSON.stringify({ status: 'done', result: 'read', ...answer(a) })}`), proof: { sessionId: `s${calls.length}`, turns: 2 } }; } } };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: [{ id: 'main', catchAll: true, slots, mode }], slots: Math.max(slots, 1), runbooks: { [PROOF_JOB]: structuredClone(PROOF_RUNBOOK), review: REVIEW }, code, waits: { ...waits, never: async () => false }, adapters, log: t => said.push(t) });
  const srv = createApi(db, { paused: () => (enginePaused ? 'paused by the owner' : false) }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const check = async line => { const r = await fetch(`${base}/api/tickets/G/lines/${line}/check`, { method: 'POST' }); return { status: r.status, body: await r.json() }; };
  const pass = async (n = 3) => { for (let i = 0; i < n; i++) { await c.tick(); await c.settle(); } };
  return { db, clock, c, calls, said, srv, check, pass, base };
}
// The background read of a press ends it: wait for the press records of the store to have ended.
const ended = async db => { for (let i = 0; i < 400 && pressesOf(db).some(r => !r.end); i++) await new Promise(r => setTimeout(r, 10)); };
const runs = db => db.runsOf('G').filter(r => r.job === PROOF_JOB);
const metEvents = db => db.eventsOf(['G']).filter(e => e.type === 'proof.met');
const schedule = db => [...db.kvPrefixed('proofsched:')].filter(([k]) => !k.startsWith('proofsched:asked:') && !k.startsWith('proofsched:pending:'));

test('a check on a command proof is read by code at once: a manual check-in, no run, and a met value changes no state', async t => {
  const w = await world();
  t.after(() => w.srv.close());
  await w.pass();
  const before = schedule(w.db);
  const r = await w.check('disk');
  assert.equal(r.status, 202, JSON.stringify(r.body));
  assert.equal(r.body.read, 'code');
  assert.deepEqual(Object.keys(r.body).sort(), ['joined', 'press', 'proof', 'read'], 'the answer names the press, in its documented shape');
  await ended(w.db);
  r.body.proof = await (await fetch(`${w.base}/api/tickets/G/lines/3/proof`)).json();
  assert.equal(runs(w.db).length, 0, 'no proof check run');
  assert.deepEqual(w.calls, [], 'no model session');
  assert.deepEqual(w.db.checkIns('G', 3), [], 'no counting path reads it');
  assert.deepEqual(w.db.checkIns('G', 3, { manual: true }).map(c => [c.value, c.manual]), [[42, true]], 'it is stored');
  const shown = r.body.proof.checkIns;
  assert.deepEqual(shown.map(c => [c.kind, c.value, c.manual, c.counts]), [['value', 42, true, false]], 'shown, tagged manual, not counted');
  assert.notEqual(r.body.proof.state, 'met', '42 meets ">= 10", but a manual check-in never meets the target');
  await w.pass();
  assert.notEqual(w.db.lines('G')[2].state, 'met');
  assert.notEqual(w.db.lines('G')[2].mark?.state, 'met');
  assert.deepEqual(metEvents(w.db), [], 'no "proof met"');
  assert.deepEqual(schedule(w.db), before, 'the schedule did not move');
});

test('a check on any other proof starts one proof check run on the next tick', async t => {
  const w = await world({ slots: 1, answer: a => ({ checkIns: a.outputs.due.proofs.map(p => ({ line: p.line, value: 5 })) }) });
  t.after(() => w.srv.close());
  await w.pass();
  const r = await w.check('reads');
  assert.equal(r.status, 202);
  assert.equal(r.body.read, 'queued');
  assert.deepEqual([r.body.proof.next.kind, r.body.proof.next.manual], ['running', true]);
  assert.equal((await w.check('reads')).status, 202, 'a second ask while queued adds nothing');
  await w.pass();
  assert.equal(runs(w.db).length, 1, 'one proof check run');
  assert.deepEqual(w.calls.map(a => [a.step.id, a.outputs.due.proofs.map(p => p.line)]), [['read', [1]]], 'it reads only the asked line');
  assert.deepEqual(w.db.checkIns('G', 1, { manual: true }).map(c => [c.value, c.manual]), [[5, true]], 'a manual check-in, never "skipped"');
  assert.deepEqual(w.db.checkIns('G', 1), [], 'never counted');
  assert.notEqual(w.db.lines('G')[0].state, 'met', '5 meets ">= 3", but the line stays open');
  assert.deepEqual(metEvents(w.db), []);
  assert.deepEqual(dueProofs(w.db), [], 'the check ended');
});

test('a manual check-in is stored at the time it was read, so the fresh reading sorts newest, behind no earlier press', async t => {
  const w = await world({ answer: a => ({ checkIns: a.outputs.due.proofs.map(p => ({ line: p.line, value: 5, made: new Date(T0 - 3 * HOUR).toISOString() })) }) });
  t.after(() => w.srv.close());
  await w.pass();
  w.db.addCheckIns('G', 1, [{ value: 2, made: T0 - HOUR, manual: true }]);
  w.clock.now += 10 * MIN;
  assert.equal((await w.check('reads')).status, 202);
  await w.pass();
  const got = w.db.checkIns('G', 1, { manual: true });
  assert.deepEqual(got.map(c => c.value), [2, 5], 'the fresh reading is the last check-in');
  assert.equal(got.at(-1).made, w.clock.now, 'made is the read time, not the evidence time');
});

test('a manual check-in that misses its target or cannot be read files nothing: no why step and no ticket', async t => {
  const w = await world({ answer: a => ({ checkIns: a.outputs.due.proofs.map(p => (p.line === 2 ? { line: 2, value: 7 } : { line: p.line, unread: true, reason: 'the page timed out' })) }) });
  t.after(() => w.srv.close());
  await w.pass();
  const tickets = w.db.tickets().length;
  assert.equal((await w.check('errors')).status, 202);
  assert.equal((await w.check('reads')).status, 202);
  await w.pass();
  assert.deepEqual(w.calls.map(a => [a.step.id, a.outputs.due.proofs.map(p => p.line)]), [['read', [2, 1]]], '7 misses "<= 0", line 1 is unread, and no why step runs');
  assert.equal(w.db.lines('G')[1].mark?.state ?? 'waiting', 'waiting', 'the state does not move');
  assert.equal(w.db.tickets().length, tickets, 'no ticket is filed');
});

test('a line the scheduler already named is read by that check and counts as usual', async t => {
  const w = await world({ answer: a => ({ checkIns: a.outputs.due.proofs.map(p => ({ line: p.line, value: p.line === 1 ? 5 : 0 })) }) });
  t.after(() => w.srv.close());
  await w.pass();
  w.clock.now = T0 + HOUR;
  scheduleProofs(w.db);
  assert.ok(dueProofs(w.db)[0].lines.includes(1));
  assert.equal((await w.check('reads')).status, 202);
  await w.pass();
  assert.equal(runs(w.db).length, 1, 'one run, the scheduled one');
  assert.equal(w.db.checkIns('G', 1)[0].value, 5, 'counted');
  assert.equal(w.db.lines('G')[0].state, 'met');
});

test('a check on a command proof the pending check holds reads it at once and stores it as the scheduled read, counted', async t => {
  const w = await world();
  t.after(() => w.srv.close());
  await w.pass();
  w.clock.now = T0 + HOUR;
  scheduleProofs(w.db);
  assert.ok(dueProofs(w.db)[0].lines.includes(3));
  const r = await w.check('disk');
  assert.equal(r.status, 202, JSON.stringify(r.body));
  assert.equal(r.body.read, 'code');
  await ended(w.db);
  assert.equal(w.db.kv('proofsched:asked:G'), null, 'nothing more is queued');
  assert.deepEqual(w.db.checkIns('G', 3, { manual: true }).map(c => [c.value, c.manual]), [[42, undefined]], 'stored as the scheduled read, not manual');
  assert.ok(!(dueProofs(w.db)[0]?.lines ?? []).includes(3), 'the scheduled check no longer holds the line');
  await w.pass();
  assert.equal(w.db.checkIns('G', 3).length, 1, 'read once, not twice');
  assert.equal(w.db.checkIns('G', 3)[0].value, 42, 'counted');
});

test('a check is refused (409) for a line with no proof, a met or locked proof, a closed outcome; a run read while the engine is paused ends unread', async t => {
  const w = await world({ enginePaused: true });
  t.after(() => w.srv.close());
  await w.pass();
  const refused = async (line, code) => { const r = await w.check(line); assert.equal(r.status, 409, `${line}: ${JSON.stringify(r.body)}`); assert.equal(r.body.code, code); return r.body; };
  await refused(4, 'no_proof');
  const paused = await w.check('reads');
  assert.equal(paused.status, 202, 'a press while the engine is paused ends at once as unread');
  await ended(w.db);
  const press = pressesOf(w.db).find(r => r.line === 1);
  assert.deepEqual([press.end.kind, press.end.uncounted], ['unread', true]);
  assert.match(press.end.reason, /owner paused/);
  assert.equal((await w.check('disk')).status, 202, 'code reads it while the engine is paused: no run starts');
  await ended(w.db);
  w.db.upsertTicket({ id: 'G-b', source: 's', parent: 'G', outcome: 'G', job: 'build', intent: 'open', repo: 'r', line: 2, title: 'Fix errors' });
  w.db.upsertTicket({ id: 'G-c', source: 's', parent: 'G', outcome: 'G', job: 'build', intent: 'open', repo: 'r', line: 2, title: 'Fix more errors' });
  assert.match((await refused('errors', 'locked')).error, /2 build tickets/);
  w.db.judgeLines('G', null, [{ line: 1, state: 'met', value: '3', evidence: 'met', method: null }]);
  await refused('reads', 'met');
  w.db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'closed', title: 'Desk goal', body: LINES });
  await refused('disk', 'closed');
  assert.equal((await w.check(9)).status, 404, 'no such line');
});

test('a check that needs a run ends unread at once, with the reason, while the capacity wait or the guard holds the engine', async t => {
  const w = await world();
  t.after(() => w.srv.close());
  await w.pass();
  w.db.setCapacityUntil(T0 + HOUR);
  let r = await w.check('reads');
  assert.equal(r.status, 202, JSON.stringify(r.body));
  const pressOf = res => pressesOf(w.db).find(p => p.id === res.body.press); // two presses can share one millisecond: pick by id, never by order
  assert.equal(pressOf(r).end.kind, 'unread');
  assert.match(pressOf(r).end.reason, /capacity/);
  w.db.setCapacityUntil(null);
  w.db.setGuardReason('the guard holds new starts');
  r = await w.check('reads');
  assert.match(pressOf(r).end.reason, /the guard holds new starts/);
  assert.equal(w.db.kv('proofsched:asked:G'), null, 'nothing is queued');
  assert.equal(runs(w.db).length, 0);
});

test('a check on a line an open question watches is refused (409 held) and starts no run', async t => {
  const w = await world({ answer: a => ({ checkIns: a.outputs.due.proofs.map(p => ({ line: p.line, value: 7 })) }) });
  t.after(() => w.srv.close());
  await w.pass();
  w.db.addEntry({ ticket: 'G', kind: 'question', round: 1, body: { text: 'Keep watching?', choices: [{ label: 'Keep watching' }], watch: [1] } });
  const r = await w.check('reads');
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, 'held');
  assert.equal((await w.check('errors')).status, 202, 'a question on another line stops nothing');
  await w.pass();
  assert.deepEqual(w.calls.map(a => a.outputs.due.proofs.map(p => p.line)), [[2]], 'no run reads the held line');
  assert.deepEqual(w.db.checkIns('G', 1, { manual: true }), []);
  w.clock.now += MIN;
  assert.equal((await w.check('errors')).status, 202);
  w.db.addEntry({ ticket: 'G', kind: 'question', round: 2, body: { text: 'Keep watching errors?', choices: [{ label: 'Keep watching' }], watch: [1, 2] } });
  await w.pass();
  assert.equal(w.calls.length, 1, 'a question that came after the ask: no model reads the line');
  assert.deepEqual(w.db.checkIns('G', 2, { manual: true }).map(c => [c.value, c.unread]), [[7, undefined], [null, true]], 'its card says why it was not read');
  assert.match(w.db.checkIns('G', 2, { manual: true }).at(-1).reason, /open question/);
});

test('a manual run that fails leaves one unread manual check-in with its reason, that does not count', async t => {
  const w = await world({ fail: 'the model refused the read' });
  t.after(() => w.srv.close());
  await w.pass();
  assert.equal((await w.check('reads')).status, 202);
  await w.pass(4);
  assert.equal(runs(w.db).length, 1);
  assert.equal(runs(w.db)[0].state, 'failed');
  const got = w.db.checkIns('G', 1, { manual: true });
  assert.equal(got.length, 1, JSON.stringify(got));
  assert.deepEqual([got[0].unread, got[0].manual], [true, true]);
  assert.match(got[0].reason, /the model refused the read/);
  assert.deepEqual(w.db.checkIns('G', 1), [], 'it does not count');
  assert.deepEqual(dueProofs(w.db), [], 'the check ended');
  await w.pass();
  assert.equal(w.db.checkIns('G', 1, { manual: true }).length, 1, 'stored once');
});

test('two checks at once on one command proof store one manual check-in (409 busy for the second)', async t => {
  const w = await world();
  t.after(() => w.srv.close());
  await w.pass();
  const both = await Promise.all([w.check('disk'), w.check('disk')]);
  assert.deepEqual(both.map(r => r.status), [202, 202], JSON.stringify(both.map(r => r.body)));
  assert.deepEqual(both.map(r => r.body.joined).sort(), [false, true], 'the second press joins the first');
  assert.equal(both[0].body.press, both[1].body.press);
  await ended(w.db);
  assert.equal(w.db.checkIns('G', 3, { manual: true }).length, 1, 'one read');
  assert.equal((await w.check('disk')).status, 202, 'the next check after it reads again');
  await ended(w.db);
  assert.equal(w.db.checkIns('G', 3, { manual: true }).length, 1, 'a read in the same second stores the same check-in');
});
