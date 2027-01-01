// The proof check (src/proof-read.mjs): the scheduler names an outcome with due proofs, and the engine starts one run of the job
// `proof-check` for it in its work stream. One session reads every due proof; plain code counts the check-ins and sets each state.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { parseResult } from '../adapters/agent/result.mjs';
import { PROOF_JOB, PROOF_RUNBOOK, PROOF_SENDS, readCheckIns, proofsDue, countProofs } from '../src/proof-read.mjs';
import { dueProofs } from '../src/proof-schedule.mjs';
import { lookMethod, noteLook } from '../src/proof-look.mjs';
import { filed } from './fixtures/filed.mjs';
import { typedProof } from './fixtures/proof.mjs';

const MIN = 60_000, HOUR = 60 * MIN, T0 = Date.UTC(2026, 11, 20, 15);
const LINES = '## Done when\n- Posts have 3 reads [reads]\n- Errors stay at 0 [errors]';
const READS = { type: 'judged-text', text: 'the desk reads page', question: 'How many reads has the desk posted?' }, ERRORS = { type: 'judged-text', text: 'the desk errors page', question: 'How many errors has the desk shown?' };
const PROOFS = [typedProof({ target: { comparison: '>=', number: 3, unit: 'count' }, source: READS }), typedProof({ target: { comparison: '<=', number: 0, unit: 'count' }, source: ERRORS })];
// The outcome's own review waits (a watch, a merge): the proof check runs beside it.
const REVIEW = { id: 'review', steps: [{ id: 'wait', kind: 'wait', until: 'never' }] };
const proof = session => ({ sessionId: session, turns: 2 });

// Open outcomes (each with both proof lines, every line's build ticket done), and an agent whose answer `answer` gives.
function world({ ids = ['G'], slots = 2, answer, hold = false, proofs = PROOFS, lines = LINES, mode = 'live' } = {}) {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  for (const id of ids) { db.upsertTicket({ id, source: 's', job: 'review', intent: 'open', title: `Goal ${id}`, body: lines }); proofs.forEach((p, i) => db.setTypedProof(id, i + 1, p)); filed(db, id); }
  const calls = [], waiting = [];
  const adapters = { tracker: local({ db }) };
  adapters.agent = {
    run: async a => {
      calls.push(a);
      if (hold) await new Promise(ok => waiting.push(ok));
      return { ...parseResult(`RESULT: ${JSON.stringify({ status: 'done', result: 'read', ...answer(a, calls.length) })}`), proof: proof(`s${calls.length}`) };
    },
  };
  const { code, waits } = builtins(adapters);
  const said = [];
  const c = createController(db, { lanes: [{ id: 'main', catchAll: true, slots, mode }], slots: Math.max(slots, 1), runbooks: { [PROOF_JOB]: structuredClone(PROOF_RUNBOOK), review: REVIEW }, code, waits: { ...waits, never: async () => false }, adapters, log: t => said.push(t) });
  const pass = async (n = 3) => { for (let i = 0; i < n; i++) { await c.tick(); if (!hold) await c.settle(); } };
  return { db, clock, c, calls, waiting, said, pass };
}
const checks = (db, id = 'G') => db.runsOf(id).filter(r => r.job === PROOF_JOB);
const read = (values, made = T0 + HOUR) => a => ({ checkIns: a.outputs.due.proofs.map(p => ({ line: p.line, value: values[p.line], made: new Date(made).toISOString(), method: `GET line ${p.line}` })) });

test('one run per outcome reads every due proof, gives one check-in for each, and keeps its method for the next check', async () => {
  const w = world({ answer: read({ 1: 1, 2: 0 }) });
  await w.pass();
  assert.deepEqual(w.calls, [], 'no proof is due before its clock');
  w.clock.now = T0 + HOUR;
  await w.pass();
  assert.equal(checks(w.db).length, 1, 'one proof check run for the outcome');
  assert.ok(w.db.runsOf('G').some(r => r.job === 'review' && r.state !== 'done'), 'beside the outcome\'s own review run');
  assert.equal(w.calls.length, 1, 'one session read both proofs');
  assert.deepEqual(w.calls[0].outputs.due.proofs.map(p => [p.line, p.source, p.readOn, p.method]), [[1, READS, 'anywhere', null], [2, ERRORS, 'anywhere', null]]);
  assert.equal(w.calls[0].outputs.due.stronger, true, 'judged text: the stronger model reads');
  assert.equal(w.db.checkIns('G', 1)[0].value, 1);
  assert.equal(w.db.checkIns('G', 2)[0].value, 0);
  assert.deepEqual(dueProofs(w.db), [], 'the check ended');
  w.clock.now = T0 + 2 * HOUR;
  await w.pass();
  assert.equal(checks(w.db).length, 2, 'the next clock starts the next check');
  assert.equal(w.calls.length, 1, 'a judged proof with no named evidence is read at most once a day: this tick starts no agent');
  w.clock.now = T0 + 26 * HOUR;
  await w.pass();
  assert.equal(w.calls[1].outputs.due.proofs[0].method, 'GET line 1', 'the last good method goes to the next check');
});

test('a met proof closes its line and emits "proof met"; a proof short of its target keeps its line open', async () => {
  const w = world({ answer: read({ 1: 1, 2: 0 }) });
  await w.pass();
  w.clock.now = T0 + HOUR;
  await w.pass();
  const [one, two] = w.db.lines('G');
  assert.equal(two.state, 'met', 'Errors stay at 0 is met');
  assert.equal(two.mark.state, 'met');
  assert.notEqual(one.state, 'met', '1 read of 3 is not met');
  const met = w.db.eventsOf(['G']).filter(e => e.type === 'proof.met');
  assert.deepEqual(met.map(e => e.payload.key), ['errors'], 'one "proof met" event, for line 2');
  assert.ok(w.db.entries('G', 'ticked').some(e => e.body.line === 2), 'the tracker ticks the met line');
});

test('a paused work stream starts nothing, and each due proof gets the check-in "skipped: stream paused"', async () => {
  const w = world({ slots: 0, answer: read({ 1: 5, 2: 0 }) });
  await w.pass();
  w.clock.now = T0 + HOUR;
  await w.pass(1);
  assert.equal(checks(w.db).length, 0, 'no run starts');
  assert.equal(w.calls.length, 0);
  for (const n of [1, 2]) assert.deepEqual(w.db.checkIns('G', n).map(x => x.skipped), ['stream paused']);
  assert.deepEqual(dueProofs(w.db), [], 'the check ended');
  assert.ok(w.said.some(t => /G proof check skipped: its work stream is paused/.test(t)));
});

test('a paused work stream with slots still reads its proofs', async () => {
  const w = world({ mode: 'off', answer: read({ 1: 1, 2: 0 }) });
  await w.pass();
  w.clock.now = T0 + HOUR;
  await w.pass();
  assert.equal(checks(w.db).length, 1, 'the check runs');
  assert.equal(w.db.checkIns('G', 2)[0].value, 0);
});

test('due checks take the slots of their stream one at a time', async () => {
  const w = world({ ids: ['G', 'H', 'I'], slots: 1, hold: true, answer: read({ 1: 5, 2: 0 }) });
  await w.pass();
  w.clock.now = T0 + HOUR;
  await w.pass(2);
  assert.equal(['G', 'H', 'I'].flatMap(id => checks(w.db, id)).length, 1, 'one slot, one check');
  assert.equal(dueProofs(w.db).filter(d => !d.run).length, 2, 'two stay pending');
  for (let n = 0; n < 3; n++) {
    while (!w.waiting.length) await new Promise(ok => setTimeout(ok, 1));
    w.waiting.splice(0).forEach(ok => ok());
    await w.c.settle();
    await w.c.tick();
  }
  assert.deepEqual(['G', 'H', 'I'].map(id => w.db.checkIns(id, 1)[0].value), [5, 5, 5]);
});

test('an open question on another line stops nothing; a question on the proof\'s own line holds only that proof', async () => {
  const ask = (db, watch) => db.addEntry({ ticket: 'G', kind: 'question', round: 1, body: { text: 'Keep watching?', choices: [{ label: 'Keep watching' }], ...(watch ? { watch } : {}) } });
  const w = world({ answer: read({ 1: 1, 2: 0 }) });
  ask(w.db);
  await w.pass();
  w.clock.now = T0 + HOUR;
  await w.pass();
  assert.ok(w.db.openQuestion('G'), 'the question is open');
  assert.deepEqual(w.calls[0].outputs.due.proofs.map(p => p.line), [1, 2], 'a question on no proof line stops no check');
  const v = world({ answer: read({ 1: 1, 2: 0 }) });
  ask(v.db, [2]);
  await v.pass();
  v.clock.now = T0 + HOUR;
  await v.pass();
  assert.deepEqual(v.calls[0].outputs.due.proofs.map(p => p.line), [1], 'the proof of line 2 waits for the answer');
  assert.deepEqual(v.calls[0].outputs.due.held, [2]);
  assert.equal(v.db.checkIns('G', 2).length, 0);
  assert.equal(v.db.checkIns('G', 1).length, 1);
});

test('an answer the engine cannot read goes back to the same session with the reason, and is never asked of the owner', async () => {
  const w = world({ answer: (a, n) => (n === 1 ? { checkIns: [{ line: 1, value: 'many' }] } : read({ 1: 4, 2: 0 })(a)) });
  await w.pass();
  w.clock.now = T0 + HOUR;
  await w.pass(4);
  assert.equal(w.calls.length, 2);
  assert.equal(w.calls[1].resume, 's1', 'the send-back resumes the session that answered');
  assert.match(w.calls[1].instructions.join('\n'), /cannot read your answer: the check-in of line 1 has no number "value"/);
  assert.equal(w.db.checkIns('G', 1)[0].value, 4);
  assert.equal(w.db.entries('G', 'question').length, 0, 'the owner is asked nothing');
  // An answer that never reads: after the send-backs each proof is stored unread with the reason, still with no question.
  const v = world({ answer: () => ({}) }); // no list: the RESULT reader passes it, and the count refuses it
  await v.pass();
  v.clock.now = T0 + HOUR;
  await v.pass(6);
  assert.equal(v.calls.filter(a => a.step.id === 'read').length, PROOF_SENDS + 1, 'the read step is sent back, then each proof is stored unread (red: the why step reads them after)');
  assert.match(v.db.checkIns('G', 1)[0].reason, /could not read the answer: the answer has no "checkIns" list/);
  assert.equal(v.db.entries('G', 'question').length, 0, 'the owner is asked nothing');
  assert.equal(checks(v.db)[0].state, 'done');
  assert.throws(() => readCheckIns({ checkIns: [{ line: 1, value: 1 }] }, [{ line: 1 }, { line: 2 }], T0), /no check-in for line 2/);
});

test('a review judges work only: its answer shape has no readings, and its entry for a proof line changes nothing', async () => {
  const shape = JSON.parse(readFileSync(new URL('../schemas/result.json', import.meta.url), 'utf8'));
  assert.equal(shape.properties.lines.items.properties.readings, undefined, 'a review line has no readings');
  assert.doesNotMatch(readFileSync(new URL('../template/index/review.md', import.meta.url), 'utf8'), /"readings"|`readings`/, 'the review runbook asks for no readings');
  const { db } = world({ answer: () => ({}) });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal G', body: `${LINES}\n- Ship the editor` });
  filed(db, 'G');
  const apply = builtins({ tracker: local({ db }) }).code['outcome.apply'];
  const review = { verdict: 'wait', result: 'r', lines: [
    { line: 1, result: 'met', readings: [{ value: 9, made: new Date(T0).toISOString() }] },
    { line: 2, readings: 'garbage' },
    { line: 3, result: 'wait', next: 60, value: 'no', method: 'look' }] };
  await apply({ db, run: 'G#1', ticket: db.ticket('G'), step: {}, outputs: { review } });
  assert.deepEqual(db.checkIns('G', 1), [], 'no check-in comes from a review');
  assert.deepEqual(db.lines('G').map(l => l.state), ['wait', 'wait', 'wait'], 'a proof line keeps the engine\'s state, never the review\'s met');
  assert.equal(db.entries('G', 'instruction').length, 0, 'nothing about a proof line is sent back');
});

// A command proof whose remembered method runs an old engine by its versioned folder: that method is dropped, the session gets the
// proof's own command and no method, and the unmet proof is due at once on the first tick of the updated engine, not at its clock.
test('a stored method that names a versioned engine folder is dropped, and its unmet proof is due once at the next start', async () => {
  const AUDIT = { type: 'judged-text', text: 'the audit count', question: 'How many findings are open?' };
  const proofs = [typedProof({ target: { comparison: '<=', number: 0, unit: 'count' }, source: AUDIT, readOn: 'dev Mac', trigger: { type: 'clock', every: 1, unit: 'days' } }), PROOFS[1]];
  const OLD = 'node ~/.outcome-factory/engine/0.59.7/bin/of.mjs audit --count';
  const w = world({ answer: a => ({ checkIns: a.outputs.due.proofs.map(p => ({ line: p.line, value: 0, method: p.line === 1 ? 'outcome-factory audit --count' : 'GET errors' })) }), proofs });
  const line1 = () => w.db.lines('G').find(l => l.line === 1);
  w.db.kv('prooflook:method:G:reads', OLD); // as an older engine stored it
  w.clock.now = T0 + MIN;
  await w.pass();
  assert.equal(w.calls.length, 1, 'the unmet proof whose method was dropped is due at once, before its daily clock');
  const due = w.calls[0].outputs.due.proofs;
  assert.deepEqual(due.map(p => p.line), [1], 'only that proof');
  assert.equal(due[0].method, null, 'and never the old engine\'s path');
  assert.equal(lookMethod(w.db, 'G', line1()), 'outcome-factory audit --count', 'the old method is gone; the new good method is kept');
  w.clock.now = T0 + 2 * MIN;
  await w.pass();
  assert.equal(w.calls.length, 1, 'due once: the next tick starts nothing');
  noteLook(w.db, 'G', line1(), { at: T0, run: 'later', result: 'read 0', refusals: [] }, OLD);
  assert.equal(lookMethod(w.db, 'G', line1()), 'outcome-factory audit --count', 'a method that names a versioned engine folder is never stored');
});

test('a check that read a judged proof\'s old question is kept as history and never counts once the question changed', async () => {
  const ask = question => typedProof({ target: 'yes', source: { type: 'judged-text', text: 'the help page', question } });
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal G', body: LINES });
  db.setTypedProof('G', 1, ask('Is the page plain?'));
  db.kv('proofsched:pending:G', JSON.stringify({ at: T0, lines: [1] }));
  const due = proofsDue(db, db.ticket('G'));
  assert.equal(due.proofs[0].source.question, 'Is the page plain?', 'the read is asked the old question');
  clock.now = T0 + HOUR;
  db.setTypedProof('G', 1, ask('Is the page short?'));
  clock.now = T0 + 2 * HOUR;
  const r = await countProofs(db, 'G#proof-1', db.ticket('G'), { due, read: { checkIns: [{ line: 1, value: true, method: 'read the page' }] } });
  const [kept] = db.checkIns('G', 1);
  assert.equal(kept.source, 'judged-text the help page Is the page plain?', 'kept, with the question it answered');
  assert.ok(kept.made <= db.lines('G')[0].mark.from, 'it falls before the count restarted, so it does not count');
  assert.notEqual(db.lines('G')[0].mark.state, 'met', 'an answer to the old question does not meet the new one');
  assert.deepEqual(r.met, []);
  assert.equal(lookMethod(db, 'G', db.lines('G')[0]), null, 'the old question\'s method is not kept for the new one');
});

// A live limit (owner ticket, 2026-12-22: free disk fell under its floor and the hourly model read would have seen it hours late):
// a command proof with a number target, read on the engine's own Mac, is run and read by the engine's code, with no model session.
const FREE_DISK = (command, more = {}) => typedProof({ target: { comparison: '>=', number: 10, unit: 'percent' }, trigger: { type: 'clock', every: 5, unit: 'minutes' },
  source: { type: 'command', command, read: 'the free disk percent', select: 'number' }, readOn: 'engine Mac', ...more });

test('a due command proof with a number target is run and read by code: no model session, and its line is decided', async () => {
  const w = world({ answer: a => (a.step.id === 'why' ? { why: [{ line: 2, pick: 'not-yet', reason: 'a large download fills it', wait: { for: 'the download to end', minutes: 60 } }] } : { checkIns: [] }), proofs: [FREE_DISK("printf '42%%\\n'"), FREE_DISK('printf 3')] });
  await w.pass();
  w.clock.now = T0 + 5 * MIN;
  await w.pass();
  assert.deepEqual(w.calls.filter(a => a.step.id === 'read').map(a => a.outputs.due.proofs), [[]], 'no model session read a proof: the one read step names only what the lines wait on');
  assert.equal(w.db.checkIns('G', 1)[0].value, 42, 'the number the command printed, with its percent sign');
  assert.equal(w.db.checkIns('G', 2)[0].value, 3);
  assert.equal(w.db.lines('G')[0].state, 'met', '42 percent free meets "at least 10 percent": the line is met');
  assert.notEqual(w.db.lines('G')[1].mark.state, 'met', '3 percent free does not');
  assert.equal(lookMethod(w.db, 'G', w.db.lines('G')[0]), "printf '42%%\\n'", 'the command is kept as the method');
  assert.deepEqual(dueProofs(w.db), [], 'the check ended');
});

test('the model reads only judged text: a typed source code cannot read is stored unread with its reason, and no session starts', async () => {
  const web = typedProof({ trigger: { type: 'clock', every: 5, unit: 'minutes' }, source: { type: 'web-page', url: 'https://desk.example/n', read: 'the count', select: 'field:count' } });
  const judged = typedProof({ trigger: { type: 'clock', every: 5, unit: 'minutes' }, source: { type: 'judged-text', text: 'the page', question: 'Is it plain?' }, target: 'yes' });
  const proofs = [FREE_DISK('printf 50'), web, FREE_DISK('printf 50', { readOn: 'build Mac' }), FREE_DISK("printf 'Use: 50 percent'"), judged];
  const w = world({ answer: read({ 5: 1 }), proofs, lines: '## Done when\n- Disk here\n- Reads\n- Disk there\n- Disk in words\n- Plain' });
  await w.pass();
  w.clock.now = T0 + 5 * MIN;
  await w.pass();
  assert.equal(w.calls.length, 1, 'one model session');
  assert.deepEqual(w.calls[0].outputs.due.proofs.map(p => p.line), [5], 'it gets only the judged-text proof');
  assert.equal(w.db.checkIns('G', 1)[0].value, 50);
  for (const n of [2, 3, 4]) assert.equal(w.db.checkIns('G', n)[0].unread, true, `line ${n} is stored unread`);
  assert.match(w.db.checkIns('G', 3)[0].reason, /read on build Mac, not on this machine/);
  assert.match(w.db.checkIns('G', 4)[0].reason, /anything but one number/);
  assert.equal(w.db.checkIns('G', 5)[0].value, 1);
});

test('a live limit that breaks after it held: code reads it, and a model runs only for the waits and the why step', async () => {
  const held = FREE_DISK('cat "$FREE_FILE"', { window: { count: 1, unit: 'days', reason: 'free disk must keep holding' } });
  process.env.FREE_FILE = fileURLToPath(new URL('./fixtures/free-disk.txt', import.meta.url));
  const { writeFileSync, rmSync } = await import('node:fs');
  writeFileSync(process.env.FREE_FILE, '40\n');
  try {
    const w = world({ answer: a => (a.step.id === 'why' ? { why: [{ line: 1, pick: 'not-yet', reason: 'a large download fills it', wait: { for: 'the download to end', minutes: 60 } }] } : { checkIns: [] }), proofs: [held] });
    await w.pass();
    w.clock.now = T0 + 5 * MIN;
    await w.pass();
    assert.deepEqual(w.calls.map(a => [a.step.id, a.outputs.due.proofs.length]), [['read', 0]], 'the first read is code only: the model is asked only what the line waits on');
    writeFileSync(process.env.FREE_FILE, '6\n');
    w.clock.now = T0 + 10 * MIN;
    await w.pass();
    assert.deepEqual(w.db.checkIns('G', 1).map(c => c.value), [40, 6], 'read every 5 minutes by code');
    assert.deepEqual(w.calls.map(a => a.step.id), ['read', 'why'], 'the model is asked for the waits once, then for the why step');
    assert.deepEqual(w.calls[1].outputs.count.red.map(r => r.line), [1]);
  } finally { rmSync(process.env.FREE_FILE, { force: true }); delete process.env.FREE_FILE; }
});

test('a check-in whose reader says what it saw is stored with it, and the line it meets keeps the words', async () => {
  const saw = { 1: 'the reads page shows 1 read', 2: 'the error page shows 0 errors' };
  const w = world({ answer: a => ({ checkIns: read({ 1: 1, 2: 0 })(a).checkIns.map(c => ({ ...c, saw: saw[c.line] })) }) });
  await w.pass();
  w.clock.now = T0 + HOUR;
  await w.pass();
  assert.deepEqual(w.db.entries('G', 'instruction').filter(e => e.key.startsWith('redo:')), [], 'the answer is read the first time');
  assert.equal(w.db.checkIns('G', 1)[0].saw, saw[1]);
  assert.equal(w.db.checkIns('G', 2)[0].saw, saw[2]);
  assert.match(w.db.lines('G')[1].evidence, /the error page shows 0 errors/);
});
