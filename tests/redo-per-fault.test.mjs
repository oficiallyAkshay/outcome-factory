// A code step's send-back budget (maxRedo) counts each kind of fault on its own: a review that fixed one shape fault is sent back once
// more for a different one, and the owner is asked only when the same fault comes back. OSS-2423 (2026-12-12) went to the owner with
// "7 new tickets name no repository" after one send-back for a line with no ticket.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob, faultKey } from '../src/runner.mjs';

const RB = { id: 'review', steps: [{ id: 'review', kind: 'agent', index: '/r.md' }, { id: 'apply', kind: 'code', run: 'apply', onFail: 'review', maxRedo: 1 }] };
const shape = (m, text) => Object.assign(new Error(m), { reask: text });

function world(faults) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open' });
  db.startRun({ id: 'G#1', ticket: 'G', job: 'review' });
  let n = 0, sessions = 0;
  const code = { apply: () => { const f = faults[n++]; if (f) throw f; return 'ok'; } };
  const adapters = { agent: { run: async () => { sessions++; return { status: 'done', result: 'r' }; } } };
  const go = () => runJob(db, { run: 'G#1', runbook: RB, ticket: db.ticket('G'), code, waits: {}, adapters, rules: {} });
  return { db, go, sessions: () => sessions };
}
const settle = async go => { let r; for (let i = 0; i < 6; i++) { r = await go(); if (r.state !== 'waiting' || !r.redo) return r; } return r; };

test('the kind of a fault drops its counts and line numbers', () => {
  assert.equal(faultKey('1 new ticket names no repository'), faultKey('7 new tickets name no repository'));
  assert.equal(faultKey('line 2 is not met with no ticket and no reason'), faultKey('lines 2, 6 are not met with no ticket and no reason'));
  assert.notEqual(faultKey('1 new ticket names no repository'), faultKey('line 2 is not met with no ticket and no reason'));
});

test('two different shape faults each get their send-back before the step fails', async () => {
  const { db, go, sessions } = world([shape('lines 2, 6 are not met with no ticket and no reason', 'Write a ticket'), shape('7 new tickets name no repository', 'Give each one "repo"')]);
  const r = await settle(go);
  assert.equal(r.state, 'done', r.error);
  assert.equal(sessions(), 3, 'the first answer and one redo for each fault');
  assert.equal(db.entries('G', 'instruction').filter(e => e.key.startsWith('redo:')).length, 2);
});

test('the same fault twice still stops at maxRedo', async () => {
  const { go, sessions } = world([shape('1 new ticket names no repository', 'Give "repo"'), shape('2 new tickets name no repository', 'Give "repo"')]);
  const r = await settle(go);
  assert.notEqual(r.state, 'done');
  assert.equal(sessions(), 2);
});
