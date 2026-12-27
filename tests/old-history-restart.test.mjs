// A push refused for old history (the branch starts at a commit the remote main does not hold) used to fail the landing step and file an
// engine fault. The run now drops its worktree, moves the old branches aside (agent.restartFromMain) and goes back to its first agent
// step, which starts again from the remote main. No fault, no question.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';

const RB = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/b.md' }, { id: 'land', kind: 'code', run: 'land' }] };
const refused = () => Object.assign(new Error('push of of/b-1 refused: its history starts at e38cb3a01196, where main of the remote does not start (old history), so nothing was pushed; start again from the remote main'), { kind: 'refused', oldHistory: true, faultCause: 'old-history' });

function world({ restart }) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 's', job: 'build', intent: 'open' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  let pushes = 0, sessions = 0;
  const calls = [];
  const code = { land: () => { if (pushes++ === 0) throw refused(); return 'ok'; } };
  const adapters = { agent: { run: async () => { sessions++; return { status: 'done', result: 'r' }; }, restartFromMain: async c => { calls.push(c.run); return restart; } } };
  const go = () => runJob(db, { run: 'T-1#1', runbook: RB, ticket: db.ticket('T-1'), code, waits: {}, adapters, rules: {} });
  return { db, go, calls, sessions: () => sessions };
}
const settle = async go => { let r; for (let i = 0; i < 6; i++) { r = await go(); if (r.state !== 'waiting' || !r.redo) return r; } return r; };

test('a push refused for old history restarts the run from the remote main and ends without a fault', async () => {
  const { go, calls, sessions } = world({ restart: ['of/old'] });
  const r = await settle(go);
  assert.equal(r.state, 'done', r.error);
  assert.deepEqual(calls, ['T-1#1']);
  assert.equal(sessions(), 2, 'the build runs again from the remote main');
});

test('a restart that cannot move the old branches still fails the step with its cause', async () => {
  const { go } = world({ restart: null });
  const r = await settle(go);
  assert.equal(r.state, 'failed');
  assert.equal(r.cause, 'old-history');
});
