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

test('a step a job runner starts through Pool Shark names poolshark until its session begins, then agent', async () => {
  const db = open();
  for (const id of ['P', 'W', 'Q', 'H']) {
    db.upsertTicket({ id, source: 't', job: 'build', title: id });
    db.startRun({ id: `${id}#1`, ticket: id, job: 'build', runbook });
    db.noteRun(`${id}#1`, { agent: 'codex' });
  }
  db.setStep('P#1', 'build/make', 'running');
  db.notePool('P#1', true);
  db.setStep('W#1', 'build/merged', 'waiting', { until: { kind: 'event', events: [] } });
  db.moveRun('W#1', ['running'], 'waiting');
  db.notePool('W#1', true);
  db.setStep('Q#1', 'build/make', 'running');
  db.notePool('Q#1', true);
  db.noteAct('Q#1', 'Pushing the branch');
  db.setStep('H#1', 'build/make', 'running'); // a step with no Pool Shark never sends it
  const { srv, base } = await serve(db);
  const holder = async id => (await (await fetch(`${base}/api/tickets/${id}`)).json()).now;
  try {
    assert.equal((await holder('P')).holder, 'poolshark');
    assert.equal((await holder('W')).holder, 'github', 'a step that waits on GitHub keeps its holder');
    assert.equal((await holder('Q')).holder, 'spillproof', 'a push keeps its place before poolshark');
    assert.equal((await holder('H')).holder, 'agent');
    const ac = new AbortController();
    const r = await fetch(`${base}/api/stream?since=${db.meta('change')}`, { signal: ac.signal });
    const reader = r.body.getReader();
    db.notePool('P#1', false); // the session began: the change reaches the page as it happens
    let text = '';
    while (!/event: run\ndata: [^\n]*"P#1"/.test(text)) text += new TextDecoder().decode((await reader.read()).value);
    ac.abort();
    const now = await holder('P');
    assert.equal(now.holder, 'agent'); assert.equal(now.agent, 'codex');
  } finally { srv.closeAllConnections(); await new Promise(done => srv.close(done)); }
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
