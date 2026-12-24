// One rule for every wrong-shape agent answer, from any stage: it goes back to the same agent session with the reason, so nothing
// is redone. Only a repeat becomes an owner question, on that ticket's own question. A send-back that started a fresh agent lost
// all the earlier context and could redo hours of work (the RESULT line fix of pull request 319 covered only the line itself).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob, executeRun } from '../src/runner.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';

const proof = session => ({ sessionId: session, turns: 3 });
const bare = session => Object.assign(new Error('agent blocked: Which one?'), { kind: 'fatal', proof: proof(session), blocked: true, question: { text: 'Which one should ship first?', choices: [] } });

test('a question without its recommendation goes back to the same session, with only the reason', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'test', title: 't', job: 'build', intent: 'open' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  const calls = [];
  const agent = { run: async a => { calls.push(a); if (calls.length === 1) throw bare('s1'); return { status: 'done', result: 'ok', proof: proof('s1') }; } };
  const r = await runJob(db, { run: 'T-1#1', runbook: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/r.md' }] }, ticket: db.ticket('T-1'), code: {}, waits: {}, adapters: { agent }, rules: {} });
  assert.equal(r.state, 'done', JSON.stringify(r));
  assert.equal(calls.length, 2);
  assert.equal(calls[0].resume, undefined, 'the first answer starts its own session');
  assert.equal(calls[1].resume, 's1', 'the send-back resumes the session that answered');
  assert.match(calls[1].instructions.join('\n'), /left out a recommendation/);
});

test('a code step that refuses a review answer sends it back to the session that gave it', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open' });
  db.startRun({ id: 'G#1', ticket: 'G', job: 'review' });
  const RB = { id: 'review', steps: [{ id: 'review', kind: 'agent', index: '/r.md' }, { id: 'apply', kind: 'code', run: 'apply', onFail: 'review' }] };
  let n = 0;
  const code = { apply: () => { if (n++ === 0) throw Object.assign(new Error('the review gave no verdict'), { reask: 'Give a verdict.' }); return 'ok'; } };
  const calls = [];
  const agent = { run: async a => { calls.push(a); return { status: 'done', result: 'r', proof: proof(`r${calls.length}`) }; } };
  const go = () => runJob(db, { run: 'G#1', runbook: RB, ticket: db.ticket('G'), code, waits: {}, adapters: { agent }, rules: {} });
  let r;
  for (let i = 0; i < 4 && (!r || r.redo); i++) r = await go();
  assert.equal(r.state, 'done', JSON.stringify(r));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].resume, 'r1');
});

test('a send-back mixed with other news (an owner answer, a changed ticket) starts a fresh session', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-2', source: 'test', title: 't', job: 'build', intent: 'open' });
  db.startRun({ id: 'T-2#1', ticket: 'T-2', job: 'build' });
  db.addEntry({ ticket: 'T-2', kind: 'instruction', key: 'note:1', body: { text: 'A person said: use the blue one.' } });
  db.addEntry({ ticket: 'T-2', kind: 'instruction', key: 'ask-lacks:x', body: { text: 'Add a suggestion.', session: 's9' } });
  const calls = [];
  const agent = { run: async a => { calls.push(a); return { status: 'done', result: 'ok' }; } };
  await runJob(db, { run: 'T-2#1', runbook: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/r.md' }] }, ticket: db.ticket('T-2'), code: {}, waits: {}, adapters: { agent }, rules: {} });
  assert.equal(calls[0].resume, undefined);
});

test('a repeat of a refused answer holds on its own ticket, never joins another ticket\'s question', async () => {
  const db = open(':memory:');
  const build = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/r.md' }] };
  const agent = { run: async () => { throw bare('s1'); } };
  const res = [];
  for (const id of ['A', 'B']) {
    db.upsertTicket({ id, source: 'test', title: id, job: 'build', intent: 'open' });
    db.startRun({ id: `${id}#1`, ticket: id, job: 'build' });
    res.push(await executeRun(db, `${id}#1`, { runbooks: { build }, adapters: { agent } }));
  }
  assert.equal(res[1].state, 'waiting');
  assert.equal(res[1].joins, undefined, JSON.stringify(res[1]));
  assert.equal(db.openQuestion('B'), null, 'a failure of no owner class asks no one');
  assert.ok(db.alarms().some(a => a.key.startsWith('engine:stuck:B:')), 'B holds on its own alarm');
});

test('the CLI resumes the named session with only the send-back, and starts fresh when that session is gone', async () => {
  const line = (o) => `${JSON.stringify(o)}\n`;
  const ok = line({ type: 'result', subtype: 'success', result: 'RESULT: {"status":"done","result":"fixed"}', session_id: 's1', total_cost_usd: 0, usage: {} });
  const gone = line({ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0, result: '', session_id: 's1', usage: {} });
  for (const [first, total] of [[ok, 1], [gone, 2]]) {
    const calls = [];
    const a = cliAgent({ run: async (cmd, args, opts) => { calls.push({ args, input: opts.input }); if (calls.length === 1 && first === gone) throw Object.assign(new Error('exit 1'), { out: gone }); return ok; } });
    const r = await a.run({ step: { id: 'make' }, ticket: { id: 'T-1', title: 't' }, outputs: {}, instructions: ['Add a suggestion.'], resume: 's1' });
    assert.equal(r.result, 'fixed');
    assert.equal(calls.length, total);
    assert.deepEqual(calls[0].args.slice(-2), ['--resume', 's1']);
    assert.match(calls[0].input, /Add a suggestion\./);
    assert.doesNotMatch(calls[0].input, /Work on ticket/, 'the session already holds the ticket');
    if (total === 2) { assert.ok(!calls[1].args.includes('--resume')); assert.match(calls[1].input, /Work on ticket T-1/); }
  }
});
