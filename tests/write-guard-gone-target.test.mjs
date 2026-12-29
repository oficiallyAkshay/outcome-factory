// A target that closes while the guard is being set on it is no fault: the keeper ends the whole browser on a fault.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startGuard } from '../src/write-guard.mjs';

function fakeLink(failWith) {
  const handlers = new Map();
  return {
    on: (n, f) => handlers.set(n, f),
    emit: (n, ...a) => handlers.get(n)(...a),
    send: async (method) => {
      if (method === 'Fetch.enable') throw new Error(failWith);
      if (method === 'Target.getTargets') return { targetInfos: [] };
      return {};
    },
  };
}
const attach = link => link.emit('Target.attachedToTarget', { sessionId: 's1', targetInfo: { targetId: 't1', type: 'page' }, waitingForDebugger: true });

test('a target that is gone while the guard is set on it is no fault', async () => {
  const link = fakeLink('Session with given id not found.'), faults = [];
  await startGuard(link, { policyFor: () => ({}), onFault: t => faults.push(t) });
  attach(link);
  await new Promise(r => setTimeout(r, 50));
  assert.deepEqual(faults, []);
});

test('any other failure to set the guard is still a fault', async () => {
  const link = fakeLink('something else broke'), faults = [];
  await startGuard(link, { policyFor: () => ({}), onFault: t => faults.push(t) });
  attach(link);
  await new Promise(r => setTimeout(r, 50));
  assert.equal(faults.length, 1);
});
