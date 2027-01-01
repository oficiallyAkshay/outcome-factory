// A command source may leave the detail behind its number (OF_CHECKIN_DETAIL): the check-in keeps it, and stdout stays the one number.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readByCode, defaultContext } from '../src/proof-code-read.mjs';
import { hereCounted } from '../src/route-order.mjs';
import { open } from '../src/db.mjs';

const proof = command => ({ target: { op: '==', value: 0 }, readOn: 'm', source: { type: 'command', command } });

test('a command check-in keeps the counted runs it wrote, and the number is the only stdout', async () => {
  const cmd = `printf '[{"run":"r1","job":"audit","machine":"home","step":"audit/go","cause":"stale-free-slot"}]' > "$OF_CHECKIN_DETAIL"; echo 1`;
  const c = await readByCode(proof(cmd), defaultContext({ machine: 'm' }));
  assert.equal(c.value, 1);
  assert.deepEqual(c.detail, [{ run: 'r1', job: 'audit', machine: 'home', step: 'audit/go', cause: 'stale-free-slot' }]);
});

test('a command that writes no detail leaves the check-in as before', async () => {
  const c = await readByCode(proof('echo 2'), defaultContext({ machine: 'm' }));
  assert.equal(c.value, 2);
  assert.equal('detail' in c, false);
});

test('hereCounted lists only counted runs, with job, machine, step and cause', () => {
  const runs = [{ run: 'a', job: 'audit', machine: 'home', step: 's', cause: 'pin' }, { run: 'b', job: 'review', step: 's', must: 'needs-board-data' }];
  assert.deepEqual(hereCounted(runs), [{ run: 'a', job: 'audit', machine: 'home', step: 's', cause: 'pin' }]);
});

test('addCheckIns stores the detail with the check-in', () => {
  const T0 = Date.UTC(2027, 0, 1, 12), db = open(':memory:', { now: () => T0 });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal', body: '## Done when\n- This Mac runs only what must [x]\n' });
  db.setTypedProof('G', 1, { target: { comparison: '<=', number: 0 }, window: null, trigger: { type: 'clock', every: 10, unit: 'minutes' }, source: { type: 'command', command: 'echo 1', select: 'number' }, readOn: 'engine Mac' });
  const detail = [{ run: 'r1', job: 'audit', machine: 'home', step: 'audit/go', cause: 'pin' }];
  db.addCheckIns('G', 1, [{ value: 1, made: T0, detail }]);
  assert.deepEqual(db.checkIns('G', 1).at(-1).detail, detail);
});
