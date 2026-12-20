// A proof look is its own small LLM run (src/proof-look.mjs), apart from the outcome review: a Clock line gets its reading on time
// while the review fails and an owner question is open. An answer missing "next" is filled by the engine. A late line has one heal
// ticket for each line and source, opened again instead of filed again, joined by another outcome only on the same source.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { proofLooks } from '../src/proof-watch.mjs';
import { dueLooks, lookLine, readLook, lastLook, lookMethod, MAX_LOOKS } from '../src/proof-look.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { filed } from './fixtures/filed.mjs';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR, T0 = Date.UTC(2026, 11, 20, 15);
const LINE = (source, every = '1 hours') => `- Post 20 has 3 readings [post-reads]\n  Proof: Reach >= 3; ${source}; Clock every ${every}`;
const BODY = `## Done when\n${LINE('desk GET /api/proof/readings')}\n- Ship the editor`;
const fixes = (db, id = 'G') => db.children(id).filter(c => /^Fix:/.test(c.title));

function world(body = BODY) {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Desk goal', body });
  filed(db, 'G');
  db.judgeLines('G', 'r0', [{ line: 1, state: 'wait', next: T0, value: '0', method: 'desk' }, { line: 2, state: 'wait', next: T0 + DAY, value: 'no', method: 'look' }]);
  return { db, clock, adapters: { tracker: local({ db }) } };
}

const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: '/review.md' },
  { id: 'apply', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 1 }] };

test('a Clock line gets its reading each period while the review fails on its answer shape and an owner question is open', async () => {
  const { db, clock, adapters } = world();
  let reviews = 0, looks = 0;
  adapters.agent = {
    // Every review answers line 2 with a result the engine cannot read: it goes back once, then the step asks the owner.
    run: () => { reviews++; return { status: 'done', result: 'r', verdict: 'wait', lines: [{ line: 1, readings: [], next: 60 }, { line: 2, result: 'maybe' }] }; },
    look: async () => { looks++; return { text: `{"readings":[{"value":${looks},"made":"${new Date(clock.now).toISOString()}"}],"method":"curl the desk"}`, session: 's1' }; },
  };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 2 }], slots: 2, runbooks: { review: REVIEW }, code, waits, adapters });
  const pass = async () => { for (let i = 0; i < 4; i++) { await c.tick(); await c.settle(); } };
  await pass();
  assert.ok(reviews >= 2, 'the review ran and was sent back');
  assert.ok(db.openQuestion('G'), 'the review failed and an owner question is open');
  for (let p = 1; p <= 2; p++) { clock.now = T0 + p * HOUR; await pass(); }
  const got = db.checkIns('G', 1).filter(x => x.unread !== true);
  assert.equal(got.length, 3, 'one reading in each of 3 periods');
  assert.deepEqual(got.map(x => x.made), [T0, T0 + HOUR, T0 + 2 * HOUR]);
  assert.ok(db.openQuestion('G'), 'the question is still open');
  assert.equal(db.lines('G')[0].mark.state, 'met', 'the third reading meets the line');
  assert.equal(lookMethod(db, 'G', db.lines('G')[0]), 'curl the desk', 'the method note is kept');
  assert.equal(fixes(db).length, 0, 'the line never turned late');
});

test('a proof line answer missing "next" is filled from its Clock row, with no send back and no owner question', async () => {
  const { db, adapters } = world();
  const apply = builtins(adapters).code['outcome.apply'];
  const review = { verdict: 'wait', result: 'r', lines: [{ line: 1, readings: [{ value: 1, made: new Date(T0).toISOString() }] }, { line: 2, result: 'wait', next: 60, value: 'no', method: 'look' }] };
  await apply({ db, run: 'G#1', ticket: db.ticket('G'), step: {}, outputs: { review } });
  assert.equal(db.lines('G')[0].next, T0 + HOUR, 'the next look is the Clock row\'s next time');
  assert.equal(db.checkIns('G', 1).length, 1, 'the reading is kept');
  assert.equal(db.entries('G', 'question').length, 0, 'the owner is asked nothing');
});

test('an answer the engine cannot read goes back to the same session, and a look that brings none is due again soon', async () => {
  const { db, clock } = world();
  const l = db.lines('G')[0], calls = [];
  const said = ['I read 2 readings.', '{"readings":[{"value":"2"}],"method":"GET the endpoint"}'];
  const rec = await lookLine(db, { look: async (prompt, o) => { calls.push(o.session ?? null); return { text: said.shift(), session: 'sess' }; } }, 'G', l);
  assert.deepEqual(calls, [null, 'sess'], 'the correction goes to the session that answered');
  assert.equal(rec.refusals.length, 1);
  assert.equal(db.checkIns('G', 1)[0].value, 2, 'a number given as text and a missing time are filled');
  assert.equal(db.checkIns('G', 1)[0].made, T0);
  assert.equal(dueLooks(db).length, 0, 'the next look waits for its slot');
  clock.now = T0 + HOUR;
  assert.equal(dueLooks(db).length, 1);
  await lookLine(db, { look: async () => { throw new Error('agent stopped: overloaded'); } }, 'G', l);
  assert.match(lastLook(db, 'G', l).error, /overloaded/);
  clock.now = T0 + HOUR + 10 * MIN;
  assert.equal(dueLooks(db).length, 1, 'a failed look tries again 10 minutes later');
  assert.throws(() => readLook('{"readings":[]}', T0), /no "readings"/);
});

test('a second gap of a line while its heal ticket is closed opens that ticket again and files none; its brief holds the engine record', async () => {
  const { db, clock, adapters } = world();
  await proofLooks(db, adapters);
  clock.now = T0 + HOUR + 13 * MIN;
  await lookLine(db, { look: async () => ({ text: 'no json', session: null }) }, 'G', db.lines('G')[0]);
  await proofLooks(db, adapters);
  const [heal] = fixes(db);
  assert.ok(heal, 'the gap files a heal ticket');
  assert.match(heal.body, /last proof look: 2026-12-20 16:13 UTC, no answer the engine could read; its answer was refused 1 time/);
  assert.match(heal.body, /Open owner question on G: none/);
  db.upsertTicket({ id: heal.id, source: db.ticket(heal.id).source, intent: 'closed' });
  // A reading ends the gap; a later gap of the same line and source opens the closed ticket again.
  db.addCheckIns('G', 1, [{ value: 1, made: T0 + 2 * HOUR }]);
  clock.now = T0 + 2 * HOUR;
  await proofLooks(db, adapters);
  clock.now = T0 + 3 * HOUR + 13 * MIN;
  await proofLooks(db, adapters);
  assert.equal(fixes(db).length, 1, 'no second ticket is filed');
  assert.notEqual(db.ticket(heal.id).stage, 'done', 'the heal ticket opens again');
  assert.match(db.entries(heal.id, 'finding').map(e => e.body.text).join('\n'), /opens again: the line is late again/);
});

test('a gap at the same time in another outcome with another source does not join its heal ticket', async () => {
  const { db, clock, adapters } = world();
  db.upsertTicket({ id: 'N', source: 's', job: 'review', intent: 'open', title: 'Errands goal', body: `## Done when\n${LINE('errands event log')}` });
  db.judgeLines('N', 'r0', [{ line: 1, state: 'wait', next: T0, value: '0', method: 'log' }]);
  await proofLooks(db, adapters);
  clock.now = T0 + HOUR + 13 * MIN;
  await proofLooks(db, adapters);
  assert.equal(fixes(db, 'G').length, 1);
  assert.equal(fixes(db, 'N').length, 1, 'each source has its own heal ticket');
  assert.notEqual(fixes(db, 'G')[0].id, fixes(db, 'N')[0].id);
  // The same source in a third outcome joins.
  db.upsertTicket({ id: 'H', source: 's', job: 'review', intent: 'open', title: 'Desk two', body: `## Done when\n${LINE('desk GET /api/proof/readings')}` });
  db.judgeLines('H', 'r0', [{ line: 1, state: 'wait', next: T0 + HOUR, value: '0', method: 'desk' }]);
  await proofLooks(db, adapters);
  clock.now = T0 + 2 * HOUR + 30 * MIN;
  await proofLooks(db, adapters);
  assert.equal(db.lines('H')[0].mark.state, 'late');
  assert.equal(fixes(db, 'H').length, 0, 'the same source joins the open ticket');
  assert.ok(db.entries('H', 'note').some(e => e.body.text.includes(`waits on ${fixes(db, 'G')[0].id}`)));
});

test('at most MAX_LOOKS looks run at once, a paused work stream starts none, a look whose follow-up fails is logged, and the timer wakes for the next look', async () => {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  const ids = ['A', 'B', 'C', 'D'];
  for (const id of ids) {
    db.upsertTicket({ id, source: 's', job: 'review', intent: 'open', title: id, body: `## Done when\n${LINE(`source ${id}`)}` });
    db.judgeLines(id, 'r0', [{ line: 1, state: 'wait', next: T0 + DAY, value: '0', method: 'm' }]);
  }
  const held = [], said = [];
  const adapters = { tracker: local({ db }), agent: { run: () => ({ status: 'done', result: 'r', verdict: 'wait', lines: [] }), look: () => new Promise(ok => held.push(ok)) } };
  const make = slots => createController(db, { lanes: [{ id: 'l', catchAll: true, slots }], slots, runbooks: {}, adapters, log: t => said.push(t) });
  await make(0).tick();
  assert.equal(held.length, 0, 'a paused work stream starts no look');
  const c = make(2);
  await c.tick();
  await c.tick();
  assert.equal(held.length, MAX_LOOKS, `${MAX_LOOKS} looks at once, and no look twice`);
  const markLine = db.markLine;
  db.markLine = () => { throw new Error('the store is locked'); };
  for (const ok of held.splice(0)) ok({ text: '{"readings":[{"value":5}],"method":"m"}', session: null });
  await c.settle();
  assert.ok(said.some(t => /proof look: the store is locked/.test(t)), 'the failure is logged');
  assert.equal(dueLooks(db).length, 1, 'the looks that ran wait for their next slot');
  db.markLine = markLine;
  await c.tick();
  for (const ok of held.splice(0)) ok({ text: '{"readings":[{"value":1}],"method":"m"}', session: null });
  await c.settle();
  assert.equal(c.nextDue(), HOUR, 'the timer wakes at the next look');
});

test('a Hold look asks for the newest value, not the worst of its window, and its first look starts from the method of the review readings', async () => {
  const body = '## Done when\n- The watcher looks every 4 hours [looks]\n  Proof: Hold <= 4 hours between looks; 3 days; watcher run log; Clock every 4 hours\n- Ship the editor';
  const { db } = world(body);
  db.judgeLines('G', 'r1', [{ line: 1, state: 'wait', next: T0, value: '3.97', method: 'hours between start times of consecutive watcher runs' }]);
  const prompts = [];
  await lookLine(db, { look: async p => { prompts.push(p); return { text: '{"readings":[{"value":3.97}],"method":"runs table"}' }; } }, 'G', db.lines('G')[0]);
  assert.match(prompts[0], /newest data point/, 'one reading is the newest value');
  assert.match(prompts[0], /Never give the worst, the sum or the average over the 3 days/, 'the window is not a span to take the worst of');
  assert.match(prompts[0], /repeat it.*hours between start times of consecutive watcher runs/, 'the first look repeats the review readings\' method');
  await lookLine(db, { look: async p => { prompts.push(p); return { text: '{"readings":[{"value":3.97}],"method":"runs table"}' }; } }, 'G', db.lines('G')[0]);
  assert.match(prompts[1], /repeat it.*runs table/, 'a later look repeats its own last good method');
});
