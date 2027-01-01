// The why step of the proof check (src/proof-why.mjs): only when the count leaves a proof red, the same session finds out why and
// picks one of four; the engine acts on the pick. At most one open ticket filed by a proof exists under a line at a time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { PROOF_JOB, PROOF_RUNBOOK } from '../src/proof-read.mjs';
import { explainRed, readWhy, LOOSEN, PROOF_TICKET_RULE } from '../src/proof-why.mjs';
import { answer } from '../src/questions.mjs';
import { UNREAD_FIX_AFTER } from '../src/proof-unread.mjs';
import { filed } from './fixtures/filed.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { parseResult } from '../adapters/agent/result.mjs';
import { clock as said } from '../src/time.mjs';

const MIN = 60_000, HOUR = 60 * MIN, T0 = Date.UTC(2026, 11, 20, 15);
const LINES = '## Done when\n- Posts have 3 reads [reads]\n- Errors stay at 0 [errors]';
const REVIEW = { id: 'review', steps: [{ id: 'wait', kind: 'wait', until: 'never' }] };
const SRC = { type: 'judged-text', text: 'the desk reads', question: 'How many reads?', evidence: [{ type: 'github-query', repo: 'web', query: 'pulls', select: 'count:' }] };
const typed = number => ({ target: { comparison: '>=', number, unit: 'count' }, window: null, trigger: { type: 'clock', every: 1, unit: 'hours' }, source: SRC, readOn: 'anywhere' });
const ERRORS = { target: { comparison: '<=', number: 0, unit: 'count' }, window: null, trigger: { type: 'clock', every: 1, unit: 'hours' }, source: { type: 'metric', provider: 'posthog', name: 'desk errors', select: 'field:count' }, readOn: 'anywhere' };

// One open outcome; the read step reads line 1 as `read1` gives it (line 2 meets its target), and the why step answers `why`.
function world({ read1, why }) {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal G', body: LINES });
  db.setTypedProof('G', 1, typed(3));
  db.setTypedProof('G', 2, ERRORS);
  filed(db, 'G');
  const calls = [];
  const adapters = { tracker: local({ db }) };
  adapters.agent = {
    run: async a => {
      calls.push(a);
      const n = calls.length, made = new Date(clock.now).toISOString();
      // Each answer goes through the agent adapter's RESULT reader, as it does live.
      const said = a.step.id === 'read' ? { status: 'done', result: 'read', checkIns: a.outputs.due.proofs.map(p => (p.line === 1 ? { line: 1, made, ...read1(n) } : { line: p.line, value: 0, made })) }
        : { status: 'done', result: 'why', why: why(a, n) };
      return { ...parseResult(`RESULT: ${JSON.stringify(said)}`), proof: { sessionId: `s${n}`, turns: 2 } };
    },
  };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: [{ id: 'main', catchAll: true, slots: 2 }], slots: 2, runbooks: { [PROOF_JOB]: structuredClone(PROOF_RUNBOOK), review: REVIEW }, code, waits: { ...waits, never: async () => false }, adapters, log: () => {} });
  const pass = async (n = 3) => { for (let i = 0; i < n; i++) { await c.tick(); await c.settle(); } };
  const hour = async () => { clock.now += HOUR; await pass(); };
  return { db, clock, calls, pass, hour, adapters };
}
const down = () => ({ unread: true, reason: 'the desk answered 503' });
const whys = w => w.calls.filter(a => a.step.id === 'why');
const work = db => db.children('G').filter(t => t.job === 'build' && !/-s\d+$/.test(t.id));
const notes = db => db.entries('G', 'note').filter(e => e.key.startsWith('proofwhy:')).map(e => e.body.text);

test('no red proof: the why step does not run', async () => {
  const w = world({ read1: () => ({ value: 1 }), why: () => { throw new Error('no why'); } });
  await w.pass();
  await w.hour();
  assert.equal(w.calls.length, 1, 'one session read both proofs, and no why ran: 1 of 3 is not red');
});

test('not yet: the same session, on the build model, explains the red proof, and nothing is filed', async () => {
  const w = world({ read1: down, why: () => [{ line: 1, pick: 'not-yet', reason: 'the desk restarts at the top of the hour' }] });
  await w.pass();
  await w.hour();
  const [why] = whys(w);
  assert.ok(why, 'the why step ran');
  assert.equal(why.follows, 's1', 'it goes on in the read step\'s session');
  assert.equal(why.step.purpose, undefined, 'no check purpose: it runs on the work stream\'s build model');
  assert.deepEqual(why.outputs.count.red.map(r => [r.line, r.state]), [[1, 'unread']], 'only the red proof');
  assert.equal(work(w.db).length, 0, 'nothing is filed');
  assert.equal(w.db.entries('G', 'question').length, 0);
  assert.match(notes(w.db).join('\n'), /not yet met: the desk restarts/);
  assert.equal(w.db.lines('G')[0].mark.lock, undefined, 'the proof is not locked');
});

test('work: one build ticket under the line and a locked proof; a second red files nothing more; done unlocks and checks again at once', async () => {
  const w = world({ read1: down, why: () => [{ line: 1, pick: 'work', reason: 'the reads route was removed', ticket: { title: 'Bring back the reads route', body: 'The reads route is gone.\n\nDone when:\n- GET /api/reads answers' } }] });
  await w.pass();
  await w.hour();
  const [t, ...more] = work(w.db).filter(x => x.line === 1); // the coded line 2 files its own unread fix
  assert.ok(t, 'one build ticket is filed');
  assert.equal(more.length, 0);
  assert.equal(t.line, 1, 'under the red line');
  assert.match(t.title, /Bring back the reads route/);
  assert.ok(String(t.body ?? t.text ?? '').includes(PROOF_TICKET_RULE), 'the body carries the shared sentence');
  assert.doesNotMatch(JSON.stringify(t), /locked until this\s+ticket/, 'the body does not say the proof is locked');
  assert.equal(w.db.lines('G')[0].mark.lock, 1, 'the proof is locked until the ticket is done');
  assert.match(notes(w.db).join('\n'), new RegExp(`${t.id} is filed under the line\\. ${PROOF_TICKET_RULE.slice(0, 30)}`), 'the note carries the shared sentence');
  assert.doesNotMatch(notes(w.db).join('\n') + JSON.stringify(t) + PROOF_TICKET_RULE, /locked until|locks until/, 'no note, body or rule says the proof is locked');
  await w.hour();
  assert.equal(whys(w).length, 1, 'a locked proof is not checked, so no second why');
  // A second red on the same line while its ticket is open files nothing more.
  const red = [{ line: 1, state: 'unread', reason: 'the desk answered 503', source: 'desk GET /api/reads' }];
  const again = await explainRed(w.db, 'G#again', w.db.ticket('G'), { count: { red }, why: { why: [{ line: 1, pick: 'work', reason: 'still gone', ticket: { title: 'Again', body: 'x' } }] } }, w.adapters, {}, 0);
  assert.equal(again.explained[0].filed, null);
  assert.equal(work(w.db).length, 1, 'still one ticket');
  assert.match(notes(w.db).join('\n'), new RegExp(`${t.id} is still open under the line, so nothing more is filed`));
  // The ticket is done: the proof unlocks and is checked again at once, not at its next clock time.
  w.db.upsertTicket({ id: t.id, source: t.source, intent: 'closed' });
  const reads = w.calls.filter(a => a.step.id === 'read').length;
  w.clock.now += MIN;
  await w.pass();
  assert.equal(w.calls.filter(a => a.step.id === 'read').length, reads + 1, 'checked again a minute after the ticket is done');
});

test('cannot read: an unread check-in with the reason; a ticket only after the same count as every unread proof', async () => {
  const w = world({ read1: down, why: () => [{ line: 1, pick: 'unread', reason: `the desk answered 503 at ${new Date(w.clock.now).toISOString()}` }] });
  const unreadReads = () => w.db.checkIns('G', 1).filter(x => x.unread === true).length;
  const mine = () => work(w.db).filter(x => x.line === 1); // the coded line 2 files its own unread fix
  await w.pass();
  await w.hour();
  assert.equal(whys(w).length, 1);
  assert.deepEqual(w.db.checkIns('G', 1).map(x => [x.unread, x.reason]), [[true, 'the desk answered 503']], 'the check-in is unread, with the reason');
  assert.equal(mine().length, 0, 'the first time files nothing');
  assert.match(notes(w.db).join('\n'), /The next trigger tries again/);
  // Two unread reads in a row used to file a ticket; it waits for UNREAD_FIX_AFTER now.
  for (let i = 0; i < 40 && unreadReads() < 2; i++) { w.clock.now += 25 * HOUR; await w.pass(); }
  assert.ok(unreadReads() >= 2, 'two unread reads happened');
  assert.equal(mine().length, 0, 'two unread reads file nothing');
  for (let i = 0; i < 80 && !mine().length; i++) { assert.ok(unreadReads() < UNREAD_FIX_AFTER + 1, 'the ticket came by the sixth unread read'); w.clock.now += 25 * HOUR; await w.pass(); }
  assert.ok(mine().length >= 1, 'the same reason, read unread enough times, files a ticket');
  assert.ok(unreadReads() >= UNREAD_FIX_AFTER, `it came at ${unreadReads()} unread reads, not before ${UNREAD_FIX_AFTER}`);
  assert.equal(mine().length, 1);
});

test('proof is wrong: a corrected judged-text proof must be a "yes", which cannot be compared, so it is one question to the owner', async () => {
  const better = { ...typed(4), target: 'yes', source: { type: 'judged-text', text: 'the desk reads', question: 'Were the reads counted the new way enough?', evidence: [{ type: 'github-query', repo: 'web', query: 'pulls', select: 'count:' }] } };
  const w = world({ read1: down, why: () => [{ line: 1, pick: 'wrong', reason: 'the metric was renamed', proof: better }] });
  await w.pass();
  await w.hour();
  assert.equal(typeof w.db.lines('G')[0].proof.target, 'object', 'the old proof stays, unchanged');
  const qs = w.db.entries('G', 'question');
  assert.equal(qs.length, 1, 'a looser proof is one question');
  assert.match(qs[0].body.text, /Loosen the proof of line 1/);
  answer(w.db, 'G', { round: qs[0].round, choice: LOOSEN });
  await w.pass(1);
  const l = w.db.lines('G')[0];
  assert.equal(l.proof.target, 'yes', 'his "Loosen it" saves it');
  assert.equal(l.proof.source.question, 'Were the reads counted the new way enough?');
  assert.equal(l.edits.at(-1).by, 'owner');
});

test('a why answer the engine cannot read names its fault', () => {
  const red = [{ line: 1 }];
  assert.throws(() => readWhy({}, red), /no "why" list/);
  assert.throws(() => readWhy({ why: [{ line: 1, pick: 'maybe', reason: 'x' }] }, red), /give one of not-yet, work, unread, wrong/);
  assert.throws(() => readWhy({ why: [{ line: 1, pick: 'work', reason: 'x' }] }, red), /no "ticket"/);
  assert.throws(() => readWhy({ why: [{ line: 1, pick: 'wrong', reason: 'x', proof: {} }] }, red), /the edit route refuses/);
  assert.throws(() => readWhy({ why: [] }, red), /no pick for line 1/);
});

test('a why answer that never reads: sent back while sends are left, then each red proof waits for its next trigger', async () => {
  const w = world({ read1: down, why: () => [] });
  const red = [{ line: 1, state: 'unread', reason: 'down', source: 's' }];
  await assert.rejects(explainRed(w.db, 'G#x', w.db.ticket('G'), { count: { red }, why: {} }, w.adapters, {}, 1), e => /no "why" list/.test(e.message) && /Send the whole RESULT line again/.test(e.reask));
  const out = await explainRed(w.db, 'G#x', w.db.ticket('G'), { count: { red }, why: {} }, w.adapters, {}, 0);
  assert.deepEqual(out.explained, [{ line: 1, pick: 'not-yet' }]);
  assert.match(notes(w.db).join('\n'), /could not read the why answer/);
  assert.equal(work(w.db).length, 0);
});

test('the CLI sends a step that follows an earlier step\'s session its whole prompt in that session', async () => {
  const ok = `${JSON.stringify({ type: 'result', subtype: 'success', result: 'RESULT: {"status":"done","result":"why"}', session_id: 's1', total_cost_usd: 0, usage: {} })}\n`;
  const calls = [];
  const a = cliAgent({ run: async (cmd, args, opts) => { calls.push({ args, input: opts.input }); return ok; } });
  await a.run({ step: { id: 'why', session: 'read' }, ticket: { id: 'G', title: 'g' }, outputs: {}, follows: 's1' });
  assert.deepEqual(calls[0].args.slice(-4), ['--resume', 's1', '--model', 'default'], 'on the build model, never the read step\'s small one');
  assert.match(calls[0].input, /Work on ticket G/, 'the whole prompt, in the read step\'s session');
  calls.length = 0;
  await cliAgent({ models: { build: 'opus', check: 'haiku' }, run: async (cmd, args) => { calls.push({ args }); return ok; } })
    .run({ step: { id: 'why', session: 'read' }, ticket: { id: 'G', title: 'g' }, outputs: {}, follows: 's1' });
  assert.deepEqual(calls[0].args.slice(-2), ['--model', 'opus'], 'the configured build model');
  calls.length = 0;
  await cliAgent({ run: async (cmd, args) => { calls.push({ args }); return ok; } })
    .run({ step: { id: 'why', session: 'read' }, ticket: { id: 'G', title: 'g' }, outputs: {}, resume: 's1', instructions: ['Send the whole RESULT line again.'] });
  assert.deepEqual(calls[0].args.slice(-4), ['--resume', 's1', '--model', 'default'], 'a send-back stays on the build model');
});

// The answer of run OSS-3325#proof-1797874184586-5 (2026-12-21), as its session gave it: the RESULT line goes through the real reader.
const LIVE_WHY = 'RESULT: {"status":"done","result":"The digest route is missing, so line 8 cannot reach its target.","why":[{"line":8,"pick":"work","reason":"No route serves the weekly digest: the read found a 404 at each check.","ticket":{"title":"Serve the weekly digest route","body":"The proof of line 8 reads the weekly digest route, and it answers 404.\\n\\nDone when:\\n- The weekly digest route answers 200 with the digest"}}]}';

test('a why answer read through the real RESULT reader files one ticket under the line', async () => {
  const got = parseResult(LIVE_WHY);
  assert.ok(Array.isArray(got.why), 'the RESULT reader keeps "why"');
  const db = open(':memory:', { now: () => T0 });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal G', body: `## Done when\n${Array.from({ length: 8 }, (_, i) => `- Line ${i + 1}`).join('\n')}` });
  db.setTypedProof('G', 8, typed(3));
  const red = [{ line: 8, state: 'unread', reason: 'the route answered 404', source: 's' }];
  const out = await explainRed(db, 'G#x', db.ticket('G'), { count: { red }, why: got }, { tracker: local({ db }) }, {}, 0);
  assert.equal(out.explained.length, 1);
  assert.equal(out.explained[0].pick, 'work');
  const filed = db.children('G').filter(t => t.job === 'build');
  assert.equal(filed.length, 1, 'one ticket under the line');
  assert.equal(filed[0].line, 8);
});

test('red is a check-in that misses after the one before met, or unread; a first miss is not yet red', async () => {
  const { redOf } = await import('../src/proof-why.mjs');
  const db = open(':memory:', { now: () => T0 });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal G', body: LINES });
  db.setTypedProof('G', 1, { ...typed(3), window: { count: 2, unit: 'hours', reason: 'reads must hold' } });
  const got = c => new Map([[1, c]]);
  db.addCheckIns('G', 1, [{ value: 1, made: T0 - 3 * HOUR }]);
  assert.deepEqual(redOf(db, 'G', got({ value: 1 })), [], 'a first miss: not yet met, not red');
  db.addCheckIns('G', 1, [{ value: 4, made: T0 - 2 * HOUR }, { value: 2, made: T0 - HOUR }]);
  assert.deepEqual(redOf(db, 'G', got({ value: 2 })).map(r => [r.line, r.state]), [[1, 'broke']], 'a miss after a met check-in breaks the window');
  assert.deepEqual(redOf(db, 'G', got({ unread: true, reason: 'down' })).map(r => [r.state, r.reason]), [['unread', 'down']]);
  db.markLine('G', 1, { state: 'not met', reason: 'the due date passed' });
  assert.deepEqual(redOf(db, 'G', got({ value: 2 })).map(r => r.state), ['broke'], 'a mark of the old state "not met" is no red of its own');
  db.markLine('G', 1, { state: 'locked', reason: 'waits', lock: 1 });
  assert.deepEqual(redOf(db, 'G', got({ unread: true })), [], 'a locked proof is never red');
});

test('a miss on a chained proof whose "proof met" already happened is red: nothing would check it again', async () => {
  const { redOf } = await import('../src/proof-why.mjs');
  const db = open(':memory:', { now: () => T0 });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal G', body: LINES });
  db.setTypedProof('G', 2, { ...ERRORS, trigger: { type: 'event', event: 'proof-met', line: 'reads' } });
  const got = new Map([[2, { value: 10 }]]);
  assert.deepEqual(redOf(db, 'G', got), [], 'its event has not come: it can still wake the proof');
  db.addEvent({ key: 'engine:proof.met:G:reads', source: 'engine', type: 'proof.met', ticket: 'G', payload: { line: 1, key: 'reads' } }, { handled: true });
  const [r, ...more] = redOf(db, 'G', got);
  assert.equal(more.length, 0);
  assert.equal(r.state, 'missed');
  assert.match(r.reason, /gave 10, which misses the target, and its trigger \("proof met" of reads\) cannot come again/);
  assert.deepEqual(redOf(db, 'G', new Map([[2, { value: 0 }]])), [], 'a check-in that meets is not red');
});

test('a Clock proof that misses 3 check-ins in a row and never met is red; a work pick files one ticket under its line', async () => {
  const { redOf } = await import('../src/proof-why.mjs');
  const db = open(':memory:', { now: () => T0 });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal G', body: LINES });
  db.setTypedProof('G', 2, ERRORS);
  filed(db, 'G');
  const at = (value, n) => { db.addCheckIns('G', 2, [{ value, made: T0 - n * HOUR }]); return new Map([[2, { value }]]); };
  assert.deepEqual(redOf(db, 'G', at(93, 3)), [], 'a single early miss is not red');
  assert.deepEqual(redOf(db, 'G', at(56, 2)), [], 'two misses are not red');
  const red = redOf(db, 'G', at(38, 1));
  assert.deepEqual(red.map(r => [r.line, r.state]), [[2, 'never met']], 'the third miss in a row, with no met value, is red');
  assert.match(red[0].reason, /last 3 check-ins gave 93, 56, 38, and no check-in has met the target/);
  const why = [{ line: 2, pick: 'work', reason: 'the error route throws', ticket: { title: 'Stop the desk errors', body: 'The desk errors.\n\nDone when:\n- Errors stay at 0' } }];
  await explainRed(db, 'G#x', db.ticket('G'), { count: { red }, why: { why } }, { tracker: local({ db }) }, {}, 0);
  const made = work(db);
  assert.deepEqual(made.map(t => t.line), [2], 'one ticket under the line');
  assert.deepEqual(redOf(db, 'G', at(40, 0)), [], 'a locked line is not red');
  db.markLine('G', 2, { state: 'waiting', reason: 'no lock' });
  assert.deepEqual(redOf(db, 'G', at(41, 0)).map(r => r.state), ['missed after fix'], 'a fix that landed under the line and still misses wakes it once');
  assert.deepEqual(redOf(db, 'G', at(42, 0)), [], 'a line with an open proof ticket is not red again for the same landed fix');
  await explainRed(db, 'G#y', db.ticket('G'), { count: { red }, why: { why } }, { tracker: local({ db }) }, {}, 0);
  assert.equal(work(db).length, 1, 'a second work pick while the ticket is open files nothing more');
});

test('a 0 of the old question ("no") never counts as "none left" for the new one, also after the line is reworded', async () => {
  const { redOf } = await import('../src/proof-why.mjs');
  const { proveLines } = await import('../src/proof-watch.mjs');
  const clock = { now: T0 }, db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal G', body: LINES });
  // The line asked yes or no first, and "no" was stored as 0. Then it became a count of files whose target is 0.
  db.setTypedProof('G', 2, { ...ERRORS, target: 'yes', source: { ...SRC, question: 'Is the old name gone everywhere?' } });
  db.addCheckIns('G', 2, [0, 0].map((value, i) => ({ value, made: T0 - (2 - i) * HOUR })));
  clock.now += MIN; db.setTypedProof('G', 2, ERRORS);
  const changed = clock.now;
  clock.now += MIN; db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal G', body: LINES.replace('Errors stay at 0', 'No file uses the old name') });
  const line = () => db.lines('G').find(l => l.key === 'errors');
  assert.equal(line().text.includes('old name'), true, 'the line is reworded');
  await proveLines(db, 'G');
  assert.equal(line().mark.from, changed, 'the restart of the count outlives the new words');
  let red = [];
  for (let i = 0; i < 3; i++) { clock.now += HOUR; db.addCheckIns('G', 2, [{ value: 1, made: clock.now }]); red = redOf(db, 'G', new Map([[2, { value: 1 }]])); }
  assert.deepEqual(red.map(r => [r.line, r.state]), [[2, 'never met']], 'three misses of the new question are red');
});

test('a proof that met once and then misses 3 check-ins in a row is red; an event proof is not', async () => {
  const { redOf } = await import('../src/proof-why.mjs');
  const db = open(':memory:', { now: () => T0 });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal G', body: LINES });
  filed(db, 'G');
  db.setTypedProof('G', 2, { ...ERRORS, trigger: { type: 'event', event: 'proof-met', line: 'reads' } });
  db.addCheckIns('G', 2, [5, 6, 7].map((value, i) => ({ value, made: T0 - (3 - i) * HOUR })));
  assert.deepEqual(redOf(db, 'G', new Map([[2, { value: 7 }]])), [], 'an event proof waits for its event');
  db.setTypedProof('G', 1, typed(3));
  const look = (value, n) => { db.addCheckIns('G', 1, [{ value, made: T0 - n * HOUR }]); return redOf(db, 'G', new Map([[1, { value }]])); };
  assert.deepEqual(look(3, 9), [], 'it met');
  assert.deepEqual(look(1, 8).map(r => r.state), ['broke'], 'the first miss after it');
  assert.deepEqual(look(1, 7), [], 'the second miss waits');
  const red = look(1, 6);
  assert.deepEqual(red.map(r => r.state), ['still missed'], 'the third miss in a row is red again');
  assert.match(red[0].reason, /last 3 check-ins gave 1, 1, 1, and none met the target, though an earlier one did/);
  // A not-yet verdict holds while the value stays, and ends when the target is met again.
  await explainRed(db, 'G#x', db.ticket('G'), { count: { red }, why: { why: [{ line: 1, pick: 'not-yet', reason: 'reads come in slowly', wait: { for: 'next week of reads', minutes: 10000 } }] } }, { tracker: local({ db }) }, {}, 0);
  assert.deepEqual(look(1, 5), [], 'the same value starts no second session');
  look(3, 4); look(1, 3); look(1, 2);
  assert.deepEqual(look(1, 1).map(r => r.state), ['still missed'], 'the same misses after a good reading are new');
});

const REPOS = ['api-core', 'web-app', 'docs-site'];
const RED = [{ line: 1, state: 'unread', reason: 'the desk answered 503', source: 'desk GET /api/reads' }];
const pick = repo => ({ why: [{ line: 1, pick: 'work', reason: 'gone', ticket: { title: 'Bring back the reads route', body: 'api-core, web-app and docs-site all mention it.\n\nDone when:\n- GET /api/reads answers', ...(repo ? { repo } : {}) } }] });

test('work: a ticket whose text names three repositories is filed with the repository the answer gives, and nothing is asked', async () => {
  const w = world({ read1: down, why: () => [] });
  await w.pass();
  const r = await explainRed(w.db, 'G#repo', w.db.ticket('G'), { count: { red: RED, repos: REPOS }, why: pick('web-app') }, w.adapters, { repos: REPOS }, 2);
  assert.ok(r.explained[0].filed, 'one ticket is filed');
  assert.equal(w.db.ticket(r.explained[0].filed).repo, 'web-app');
  assert.equal(w.db.entries('G', 'question').length, 0, 'the owner is asked nothing');
});

test('an answer with no "repo" goes back once with the list of repositories; after the sends it is filed with none', async () => {
  const w = world({ read1: down, why: () => [] });
  await w.pass();
  const out = { count: { red: RED, repos: REPOS }, why: pick(null) };
  await assert.rejects(() => explainRed(w.db, 'G#r1', w.db.ticket('G'), out, w.adapters, {}, 2), e => /api-core, web-app, docs-site/.test(e.reask) && /no "repo"/.test(e.reask));
  const r = await explainRed(w.db, 'G#r2', w.db.ticket('G'), out, w.adapters, {}, 0);
  assert.ok(r.explained[0].filed, 'still filed after the sends are used');
});

test('an unknown repository is refused with a reason that lists the known ones', () => {
  const red = [{ line: 1 }];
  assert.throws(() => readWhy(pick('elsewhere'), red, { repos: REPOS }), /"elsewhere", which is not a known repository.*api-core, web-app, docs-site/);
  assert.equal(readWhy(pick('docs-site'), red, { repos: REPOS }).get(1).ticket.repo, 'docs-site');
});

test('a miss on an event proof whose fix tickets are all done is red, so a wrong proof is not left waiting for an event', async () => {
  const { redOf } = await import('../src/proof-why.mjs');
  const db = open(':memory:', { now: () => T0 });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal G', body: LINES });
  db.setTypedProof('G', 2, { ...ERRORS, trigger: { type: 'event', event: 'pr-merged' } });
  const got = new Map([[2, { value: 1 }]]);
  assert.deepEqual(redOf(db, 'G', got), [], 'no fix ticket yet: not red');
  db.upsertTicket({ id: 'G-f', source: 's', job: 'build', intent: 'open', parent: 'G', line: 2, title: 'Fix' });
  assert.deepEqual(redOf(db, 'G', got), [], 'a fix is open: the line is locked, not red');
  db.upsertTicket({ id: 'G-f', source: 's', job: 'build', intent: 'closed', parent: 'G', line: 2, title: 'Fix' });
  assert.deepEqual(redOf(db, 'G', got).map(r => [r.line, r.state]), [[2, 'missed']], 'every fix is done and the check-in still misses');
});

// ---- Only the gap the open fixes leave -----------------------------------------------------------------------------------
function gapWorld() {
  const db = open(':memory:', { now: () => T0 });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal G', body: LINES });
  db.setTypedProof('G', 1, { ...typed(3), window: { count: 2, unit: 'hours', reason: 'reads must hold' } });
  db.upsertTicket({ id: 'G-f', source: 's', job: 'build', intent: 'open', parent: 'G', line: 1, title: 'Bring back the reads route', body: 'The route is gone.\n\nDone when:\n- GET /api/reads answers' });
  return db;
}

test('ten bad readings in a row with an open build ticket wake no agent and file nothing', async () => {
  const { redOf } = await import('../src/proof-why.mjs');
  const db = gapWorld();
  db.addCheckIns('G', 1, [{ value: 4, made: T0 - 3 * HOUR }]);
  for (let i = 0; i < 10; i++) {
    db.addCheckIns('G', 1, [{ value: 1, made: T0 - 2 * HOUR + i * MIN }]);
    const red = redOf(db, 'G', new Map([[1, { value: 1 }]]));
    // The one break (the proof held, then missed) goes once; every reading after it is quiet.
    assert.equal(red.length, i === 0 ? 1 : 0, `reading ${i + 1}`);
  }
  assert.equal(work(db).length, 1, 'only the open fix, nothing new');
  // A reading that never held and misses ten times: nothing wakes.
  const db2 = gapWorld();
  for (let i = 0; i < 10; i++) { db2.addCheckIns('G', 1, [{ value: 1, made: T0 - 3 * HOUR + i * MIN }]); assert.deepEqual(redOf(db2, 'G', new Map([[1, { value: 1 }]])), []); }
});

test('a fix that lands and leaves a miss wakes the line once, with the open tickets and the fixes done', async () => {
  const { redOf } = await import('../src/proof-why.mjs');
  const db = gapWorld();
  db.upsertTicket({ id: 'G-g', source: 's', job: 'build', intent: 'closed', parent: 'G', line: 1, title: 'Earlier fix' });
  db.addCheckIns('G', 1, [{ value: 1, made: T0 - HOUR }]);
  const [r, ...more] = redOf(db, 'G', new Map([[1, { value: 1 }]]));
  assert.equal(more.length, 0);
  assert.equal(r.state, 'missed after fix');
  assert.deepEqual(r.open.map(t => t.id), ['G-f']);
  assert.match(r.open[0].text, /The route is gone/);
  assert.deepEqual(r.fixesDone, ['G-g']);
  assert.deepEqual(redOf(db, 'G', new Map([[1, { value: 1 }]])), [], 'the same landed fix wakes nothing a second time');
});

test('a work pick that leaves out an open ticket under the line, or states no gap, is sent back', () => {
  const red = [{ line: 1, state: 'broke', reason: 'x', open: [{ id: 'G-f', title: 'Fix' }, { id: 'G-h', title: 'Other' }] }];
  const pick = extra => ({ why: [{ line: 1, pick: 'work', reason: 'r', ticket: { title: 'T', body: 'B' }, ...extra }] });
  assert.throws(() => readWhy(pick({ read: ['G-f'], gap: 'the cache' }), red), /missing G-h/);
  assert.throws(() => readWhy(pick({ gap: 'the cache' }), red), /missing G-f, G-h/);
  assert.throws(() => readWhy(pick({ read: ['G-f', 'G-h'], gap: '  ' }), red), /no "gap"/);
  const ok = readWhy(pick({ read: ['g-f', 'G-h'], gap: 'the cache' }), red).get(1);
  assert.deepEqual([ok.read, ok.gap], [['G-f', 'G-h'], 'the cache']);
  assert.doesNotThrow(() => readWhy(pick({}), [{ line: 1, state: 'broke', reason: 'x', open: [] }]), 'no open ticket: no reading to prove');
});

test('a stated gap files one ticket while an earlier fix is open, and the same gap on the next wake files nothing', async () => {
  const db = gapWorld();
  const red = [{ line: 1, state: 'broke', reason: 'x', source: 'desk', open: [{ id: 'G-f', title: 'Bring back the reads route' }] }];
  const why = (gap, title) => ({ why: [{ line: 1, pick: 'work', reason: 'the route is back but the cache is cold', read: ['G-f'], gap, ticket: { title, body: 'The cache stays cold.\n\nDone when:\n- The first read after a restart is served from the cache' } }] });
  const run = (n, gap, title) => explainRed(db, `G#${n}`, db.ticket('G'), { count: { red }, why: why(gap, title) }, { tracker: local({ db }) }, {}, 0);
  const a = await run(1, 'the cache is cold after a restart', 'Warm the reads cache after a restart');
  assert.ok(a.explained[0].filed, 'one ticket for the gap');
  assert.equal(work(db).length, 2);
  const b = await run(2, 'The cache is cold after a restart.', 'Stop the cold cache when the desk boots');
  assert.equal(b.explained[0].filed, null, 'the same gap files nothing');
  assert.equal(work(db).length, 2);
  assert.match(notes(db).join('\n'), /already holds this gap/);
});

test('a review that filed for the line after the count read its open tickets leaves nothing for the why step to file', async () => {
  const db = gapWorld();
  db.upsertTicket({ id: 'G-f', source: 's', intent: 'closed' });
  const red = [{ line: 1, state: 'not met', reason: 'x', source: 'desk', open: [] }];
  db.upsertTicket({ id: 'G-r', source: 's', job: 'build', intent: 'open', parent: 'G', line: 1, title: 'Store the reads' });
  const why = { why: [{ line: 1, pick: 'work', reason: 'no reads are kept', ticket: { title: 'Keep a record of each view', body: 'None is kept.' } }] };
  const { explained } = await explainRed(db, 'G#1', db.ticket('G'), { count: { red }, why }, { tracker: local({ db }) }, {}, 0);
  assert.equal(explained[0].filed, null);
  assert.deepEqual(work(db).filter(t => t.stage !== 'done').map(t => t.id), ['G-r'], 'one ticket serves the line');
  assert.match(notes(db).join('\n'), /G-r was filed under the line after this check/);
});

test('the why prompt and the ticket body carry one shared sentence and never say the proof locks until the ticket is done', async () => {
  const { readFileSync } = await import('node:fs');
  const md = readFileSync(new URL('../template/index/proof-why.md', import.meta.url), 'utf8');
  assert.ok(md.includes(PROOF_TICKET_RULE.replace(/^The/, 'the')));
  assert.doesNotMatch(md, /locks until that ticket is done/);
});

test('the why step source never says the proof is locked', async () => {
  const { readFileSync } = await import('node:fs');
  assert.doesNotMatch(readFileSync(new URL('../src/proof-why.mjs', import.meta.url), 'utf8'), /locked until|locks until/);
});

test('an event proof that never met and has not moved for 14 days is red, so it does not wait for ever', async () => {
  const { redOf } = await import('../src/proof-why.mjs');
  const DAY = 24 * HOUR, clock = { now: T0 }, db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal G', body: LINES });
  db.setTypedProof('G', 1, { ...typed(3), trigger: { type: 'event', event: 'pr-merged' } });
  const at = (value, day) => { clock.now = T0 + day * DAY; db.addCheckIns('G', 1, [{ value, made: clock.now }]); return redOf(db, 'G', new Map([[1, { value }]])).map(r => r.state); };
  assert.deepEqual([at(0, 0), at(1, 1), at(1, 5), at(1, 14)], [[], [], [], []], 'the same value for 13 days is not yet stuck');
  assert.deepEqual(at(1, 15), ['never met']);
  assert.deepEqual(at(2, 16), [], 'a value that moves is progress');
});

test('a never-met proof whose value is unchanged since its not-yet verdict starts no why; a changed value does', async () => {
  const { redOf } = await import('../src/proof-why.mjs');
  const db = open(':memory:', { now: () => T0 });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal G', body: LINES });
  db.setTypedProof('G', 2, ERRORS);
  filed(db, 'G');
  [93, 56, 38].forEach((value, i) => db.addCheckIns('G', 2, [{ value, made: T0 - (3 - i) * HOUR }]));
  const red = redOf(db, 'G', new Map([[2, { value: 38 }]]));
  assert.deepEqual(red.map(r => r.state), ['never met']);
  assert.throws(() => readWhy({ why: [{ line: 2, pick: 'not-yet', reason: 'still falling' }] }, red), /picks not-yet with no "wait"/);
  const why = [{ line: 2, pick: 'not-yet', reason: 'still falling', wait: { for: 'the next drill run', minutes: 60 } }];
  await explainRed(db, 'G#n', db.ticket('G'), { count: { red }, why: { why } }, { tracker: local({ db }) }, {}, 0);
  assert.deepEqual(redOf(db, 'G', new Map([[2, { value: 38 }]])), [], 'same value: no why session');
  assert.deepEqual(redOf(db, 'G', new Map([[2, { value: 38, made: T0 + 61 * 60000 }]])).map(r => r.state), ['never met'], 'the same value after the awaited run wakes it');
  db.addCheckIns('G', 2, [{ value: 30, made: T0 }]);
  assert.deepEqual(redOf(db, 'G', new Map([[2, { value: 30 }]])).map(r => r.state), ['never met'], 'a changed value wakes it');
});

// ---- A red proof after a merge names the merge ----------------------------------------------------------------------------
test('a fix filed for a red proof after a merge names the last merged ticket and its pull request; with no merge the body stays', async () => {
  const { redOf } = await import('../src/proof-why.mjs');
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal G', body: LINES });
  db.setTypedProof('G', 2, { ...ERRORS, trigger: { type: 'event', event: 'pr-merged' } });
  db.upsertTicket({ id: 'G-a', source: 's', job: 'build', intent: 'closed', parent: 'G', line: 2, title: 'First change' });
  db.upsertTicket({ id: 'G-b', source: 's', job: 'build', intent: 'closed', parent: 'G', line: 2, title: 'Second change' });
  const got = new Map([[2, { value: 1 }]]);
  // Done tickets with no stored merge: nothing to name, and no number is made up.
  const [plain] = redOf(db, 'G', got);
  assert.equal(plain.merged, undefined, 'no merge event: no merged ticket');
  clock.now = T0 - 2 * HOUR;
  db.addEvent({ key: 'gh:a', source: 'github', type: 'pr.merged', ticket: 'G-a', payload: { repo: 'acme/web', number: 41 } });
  clock.now = T0 - HOUR;
  db.addEvent({ key: 'gh:b', source: 'github', type: 'pr.merged', ticket: 'G-b', payload: { repo: 'acme/web', number: 42 } });
  clock.now = T0 + HOUR;
  db.addEvent({ key: 'gh:late', source: 'github', type: 'pr.merged', ticket: 'G-a', payload: { repo: 'acme/web', number: 43 } });
  clock.now = T0;
  const [r] = redOf(db, 'G', new Map([[2, { value: 1, made: T0 }]]));
  assert.deepEqual(r.merged, { ticket: 'G-b', number: 42, repo: 'acme/web', at: new Date(T0 - HOUR).toISOString() }, 'the last merge before the red read; one after it does not count');
  const why = { why: [{ line: 2, pick: 'work', reason: 'the new handler throws', ticket: { title: 'Stop the handler error', body: 'The handler throws.\n\nDone when:\n- The handler returns 200' } }] };
  const { explained: [e] } = await explainRed(db, 'G#m', db.ticket('G'), { count: { red: [r] }, why }, { tracker: local({ db }) }, {}, 0);
  assert.ok(e.filed, 'one fix is filed');
  assert.match(db.ticket(e.filed).body, new RegExp(`The last change under this line was G-b \\(pull request acme/web #42\\), merged ${said(T0 - HOUR, { day: true })}\\. This failure may come from it\\.`));
  // The same red with no merge files the body as before.
  const db2 = open(':memory:', { now: () => T0 });
  db2.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal G', body: LINES });
  db2.setTypedProof('G', 2, ERRORS);
  const { explained: [e2] } = await explainRed(db2, 'G#n', db2.ticket('G'), { count: { red: [{ ...plain, merged: undefined }] }, why }, { tracker: local({ db: db2 }) }, {}, 0);
  assert.ok(e2.filed);
  assert.doesNotMatch(db2.ticket(e2.filed).body, /last change under this line/);
});
