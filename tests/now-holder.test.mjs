// A ticket's `now` names who holds its current step: engine, agent (with the run's own preset), github, spillproof or owner.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';

const runbook = { id: 'build', steps: [
  { id: 'make', label: 'Writing the change', kind: 'agent', index: 'b.md' },
  { id: 'merged', label: 'Waiting for the merge', kind: 'wait', until: 'github.pr.merged' },
  { id: 'deployed', label: 'Waiting for the deploy', kind: 'wait', until: 'github.deploy.done' },
  { id: 'report', label: 'Writing the report', kind: 'code', run: 'tracker.comment' },
  { id: 'ask', label: 'Asking', kind: 'code', run: 'question.ask' }] };

async function serve(db) {
  const srv = createApi(db, { token: undefined }).listen(0);
  await new Promise(r => srv.once('listening', r));
  return { srv, base: `http://127.0.0.1:${srv.address().port}` };
}

test('each kind of active step names its holder, in the list and in the one-ticket read', async () => {
  const db = open();
  const cases = [
    ['E', 'build/report', 'running', 'engine'],
    ['A', 'build/make', 'running', 'agent'],
    ['S', 'build/make', 'running', 'spillproof'],
    ['G', 'build/merged', 'waiting', 'github'],
    ['D', 'build/deployed', 'waiting', 'github'],
    ['O', 'build/ask', 'waiting', 'owner'],
    ['N', 'build/unknown', 'running', 'engine'],
    ['L', 'build/make', 'waiting', 'owner'], // a look nothing approved: no question is open
  ];
  for (const [id, step, state] of cases) {
    db.upsertTicket({ id, source: 't', job: 'build', title: id });
    db.startRun({ id: `${id}#1`, ticket: id, job: 'build', runbook });
    db.setStep(`${id}#1`, step, state, state === 'waiting' ? { until: { kind: 'event', events: [] } } : undefined);
    if (state === 'waiting') db.moveRun(`${id}#1`, ['running'], 'waiting');
  }
  db.setStep('L#1', 'build/make', 'waiting', { unapproved: 1, until: { kind: 'event', events: [] } });
  db.noteRun('A#1', { agent: 'codex' });
  db.noteRun('S#1', { agent: 'gemini-cli' });
  db.noteAct('S#1', 'Pushing the branch');
  db.addEntry({ ticket: 'O', kind: 'question', key: 'q1', body: { text: 'Go on?', choices: [] } });
  const { srv, base } = await serve(db);
  try {
    const list = await (await fetch(`${base}/api/tickets`)).json();
    for (const [id, , , holder] of cases) {
      assert.equal(list.find(t => t.id === id).now.holder, holder, `list: ${id}`);
      const one = (await (await fetch(`${base}/api/tickets/${id}`)).json()).now;
      assert.equal(one.holder, holder, `one: ${id}`);
    }
    assert.equal(list.find(t => t.id === 'A').now.agent, 'codex', 'the agent is the run\'s own preset');
    assert.equal(list.find(t => t.id === 'S').now.agent, undefined, 'only the agent holder names an agent');
    assert.equal((await (await fetch(`${base}/api/tickets/A`)).json()).now.agent, 'codex');
  } finally { srv.close(); }
});

test('every step of the engine\'s own jobs names the engine, also an agent step; a build keeps the agent and its preset', async () => {
  const db = open();
  for (const [id, job] of [['R', 'review'], ['P', 'proof-check'], ['T', 'report'], ['B', 'build']]) {
    db.upsertTicket({ id, source: 't', job: 'build', title: id });
    db.startRun({ id: `${id}#1`, ticket: id, job, runbook });
    db.setStep(`${id}#1`, 'build/make', 'running');
    db.noteRun(`${id}#1`, { agent: 'codex' });
  }
  const { srv, base } = await serve(db);
  try {
    const list = await (await fetch(`${base}/api/tickets`)).json();
    for (const id of ['R', 'P', 'T']) {
      assert.equal(list.find(t => t.id === id).now.holder, 'engine', id);
      assert.equal(list.find(t => t.id === id).now.agent, undefined, id);
    }
    assert.equal(list.find(t => t.id === 'B').now.holder, 'agent');
    assert.equal(list.find(t => t.id === 'B').now.agent, 'codex');
  } finally { srv.close(); }
});
