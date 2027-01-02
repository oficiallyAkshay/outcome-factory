// A step nobody waits on (a review, an audit, a judgment pass) goes to the job runner with --batchable, and its answer is collected.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { remoteCall, canWait } from '../adapters/agent/remote.mjs';

const fake = (code, text, err = '') => {
  const seen = [];
  const spawner = (cmd, args) => {
    if (cmd === '/bin/sh') { const g = new EventEmitter(); g.unref = () => {}; g.kill = () => {}; return g; }
    const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.stdin = { write() {}, end() {}, on() {} }; c.kill = () => {}; c.pid = 0;
    seen.push(args);
    setImmediate(() => { c.stdout.emit('data', text); if (err) c.stderr.emit('data', err); c.emit('close', code); });
    return c;
  };
  return { spawner, seen };
};

test('canWait: reviews, audits and judgment passes wait; a build does not', () => {
  assert.equal(canWait({ runbook: { id: 'review' }, step: {} }), true);
  assert.equal(canWait({ runbook: 'audit', step: {} }), true);
  assert.equal(canWait({ runbook: { id: 'build' }, step: { purpose: 'check' } }), true);
  assert.equal(canWait({ runbook: { id: 'design' }, step: {}, judges: true }), true);
  assert.equal(canWait({ runbook: { id: 'build' }, step: {} }), false);
});

test('a waiting job runs with --batchable and the answer comes back', async () => {
  const { spawner, seen } = fake(0, 'the verdict');
  const out = await remoteCall({ cmd: ['pool'], repo: 'app', branch: 'b', prompt: 'p', batchable: true, spawner, timeoutMin: 1 });
  assert.ok(seen[0].includes('--batchable'));
  assert.equal(String(out?.text ?? out).includes('the verdict'), true);
});

test('a job nobody waits on for is not marked when the caller does not ask', async () => {
  const { spawner, seen } = fake(0, 'x');
  await remoteCall({ cmd: ['pool'], repo: 'app', branch: 'b', prompt: 'p', spawner, timeoutMin: 1 });
  assert.equal(seen[0].includes('--batchable'), false);
});
