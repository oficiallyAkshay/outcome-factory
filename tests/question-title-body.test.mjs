// A question is a short whole title and a body: the title is one whole question of at most 120 characters,
// never cut and never ending in "...", and the detail is in `body`, where the app shows it as part of the question.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { ask, titled, titleBody, cleared, rewriteQuestion, TITLE_CHARS, ANSWER_BELOW } from '../src/questions.mjs';
import { failureQuestion } from '../src/failure.mjs';
import { pickQuestion } from '../src/picks.mjs';
import { createController } from '../src/controller.mjs';
import { createApi } from '../src/api.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';

const word = 'stream ';
const LONG = `Switching the streams moves two tickets from the off catch-all into the live ${word.repeat(20)}lane today. May they move?`;
const SENTENCE = `This one sentence runs on and on about ${word.repeat(30)}with no stop at all`;
const whole = (text, where) => {
  assert.ok(text.length > 0 && text.length <= TITLE_CHARS, `${where}: ${text.length} characters`);
  assert.ok(!text.includes('\n'), `${where}: one line`);
  assert.ok(!text.endsWith('...'), `${where}: never cut`);
};
const stored = q => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T', source: 's', job: 'build', intent: 'open' });
  ask(db, 'T', { need: { kind: 'ticket' }, suggestion: 's', evidence: ['e'], ...q });
  return db.openQuestion('T').body;
};

test('no stored question title ends in "..." or runs past 120 characters, and every one has a body, from any question writer', () => {
  const stops = [{ rule: 'protected', lines: Array.from({ length: 8 }, (_, i) => ({ path: `deploy/f${i}.conf`, sign: '+', text: `a = ${i}` })) }];
  let screen; try { cleared(open(':memory:'), 'T', stops); } catch (e) { screen = e.question; }
  const findings = Array.from({ length: 30 }, (_, i) => ({ key: `k${i}`, title: `Finding ${i}`, text: `Text ${i}.` }));
  const writers = {
    'agent paragraph': titled({ text: LONG }),
    'agent long sentence': titled({ text: SENTENCE }),
    'agent long sentence and question': titled({ text: `${SENTENCE}. ${SENTENCE}?` }),
    'agent failure': failureQuestion({ failed: { reason: SENTENCE } }),
    'run failure': failureQuestion({ error: SENTENCE }),
    'short agent failure': failureQuestion({ failed: { reason: 'no such endpoint' } }),
    'short run failure': failureQuestion({ error: 'gh exited 1', ticket: 'T' }),
    'pick': pickQuestion(findings.slice(0, 2)),
    'engine long ask': titleBody(LONG, 'May the tickets move?'),
    'outbound screen': screen,
    'pick asked again': pickQuestion(findings, { again: true, repo: 'acme/outcome-factory-engine' }),
  };
  for (const [where, q] of Object.entries(writers)) {
    const b = stored({ choices: [], quoted: true, ...q, picks: undefined, multi: false });
    whole(b.text, where);
    assert.ok(typeof b.body === 'string' && b.body.trim(), `${where}: a body above the choices`);
  }
  assert.equal(screen.text, 'Let this change go out?');
  assert.match(screen.body, /The 8 lines in 8 files are in the app\./);
  assert.equal(screen.code.length, 8);
});

test('a split keeps every word: the first whole question is the title and the rest is the body', () => {
  const q = titled({ text: LONG, body: 'Each answer changes the lane.' });
  assert.equal(q.text, 'May they move?');
  assert.match(q.body, /^Switching the streams moves .* lane today\.\nEach answer changes the lane\.$/);
  assert.equal(q.asked, LONG);
  const none = titled({ text: SENTENCE });
  assert.equal(none.text, ANSWER_BELOW);
  assert.equal(none.body, SENTENCE);
});

const line = r => `RESULT: ${JSON.stringify({ status: 'blocked', suggestion: 'Yes', evidence: ['two tickets wait'], choices: [{ label: 'Yes', description: 'They move to the live lane.' }, { label: 'No', description: 'They stay off.' }], ...r })}`;
async function build(replies) {
  const db = open();
  const seen = [];
  const base = cliAgent({ preset: 'codex', run: async () => line(replies[Math.min(seen.length, replies.length) - 1]) });
  const agent = { run: async ctx => { seen.push(ctx.instructions ?? []); return base.run(ctx); } };
  const runbook = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] };
  const c = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: runbook }, adapters: { agent } });
  db.addEvent({ key: 'e1', source: 'tracker', type: 'ticket.upsert', payload: { id: 'L-1', source: 'test', job: 'build', outcome: 'a' } });
  await c.tick(); await c.settle();
  return { db, seen };
}

test('a long agent question is sent back once, and the stored question has the whole title and body the agent wrote again', async () => {
  const { db, seen } = await build([{ result: LONG }, { result: 'May the two tickets move to the live lane?', body: 'They wait in the off catch-all. Yes moves them; No keeps them off.' }]);
  assert.equal(seen.length, 2);
  assert.match(seen[1].join('\n'), /Your question was refused: the title has \d+ characters, more than 120.*"body"/);
  const q = db.openQuestion('L-1').body;
  assert.equal(q.text, 'May the two tickets move to the live lane?');
  assert.equal(q.body, 'They wait in the off catch-all. Yes moves them; No keeps them off.');
  assert.deepEqual(q.evidence, ['two tickets wait']);
});

test('a long agent question sent back once and still long is split at a sentence, never cut', async () => {
  const { db, seen } = await build([{ result: LONG }]);
  assert.equal(seen.length, 2, 'sent back once only');
  assert.equal(db.entries('L-1', 'question').length, 1);
  const q = db.openQuestion('L-1').body;
  assert.equal(q.text, 'May they move?');
  assert.match(q.body, /^Switching the streams moves/);
});

test('GET /api/questions returns the body', async () => {
  const db = open();
  db.upsertTicket({ id: 'T', source: 's', job: 'build', intent: 'open' });
  ask(db, 'T', { need: { kind: 'ticket' }, text: 'May they move?', body: 'Two tickets wait.', choices: [], suggestion: 'Yes', evidence: ['e'] });
  const srv = createApi(db, {}).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const { address, port } = srv.address();
  const rows = await (await fetch(`http://${address}:${port}/api/questions`)).json();
  srv.close();
  assert.equal(rows[0].text, 'May they move?');
  assert.equal(rows[0].body, 'Two tickets wait.');
});

test('a question written again in long words keeps a whole short title and puts the rest in the body', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T', source: 's', job: 'build', intent: 'open' });
  ask(db, 'T', { need: { kind: 'ticket' }, text: 'Move them?', choices: [{ label: 'Yes', description: 'They move.' }, { label: 'No', description: 'They stay.' }], suggestion: 'Yes', evidence: ['e'] });
  rewriteQuestion(db, 'T', { round: 1, text: LONG, body: 'Yes moves them now.', choices: [{ label: 'Yes', description: 'They move.' }, { label: 'No', description: 'They stay.' }] });
  const v = db.questionView('T', 1);
  whole(v.text, 'rewrite');
  assert.equal(v.text, 'May they move?');
  assert.match(v.body, /^Switching the streams moves .*\nYes moves them now\.$/);
});
