// A work stream that is off or has 0 slots starts nothing, a due look beside the slots included (owner, 2026-12-20). Live: a stream
// set to 0 slots and off kept starting one outcome's due look; the withdraw plan stopped it a second later and the next tick started
// it again, 3,700 times in three hours, each a new agent session.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';

const HOUR = 3_600_000;
const BODY = '## Done when\n- No crash is seen for 30 days\n';

function rig(db, lane) {
  const looked = [];
  const code = { look: async () => ({ ok: true }), apply: async ({ ticket, run }) => { looked.push(ticket.id); db.judgeLines(ticket.id, run, [{ line: 1, state: 'wait', next: db.now() + 4 * HOUR }]); return { verdict: 'wait', keepOpen: true }; } };
  const runbooks = { 'posthog-watch': { id: 'posthog-watch', steps: [{ id: 'look', kind: 'code', run: 'look' }, { id: 'apply', kind: 'code', run: 'apply' }] } };
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], ...lane }], slots: Math.max(1, lane.slots), runbooks, code, adapters: { agent: { finish: async () => {} } } });
  return { ctl, looked };
}

for (const [name, lane] of [['0 slots', { slots: 0 }], ['off', { slots: 1, mode: 'off' }]]) {
  test(`a due look in a stream with ${name} does not start`, async () => {
    let t = 1e12;
    const db = open(':memory:', { now: () => t });
    db.upsertTicket({ id: 'W', source: 'test', job: 'posthog-watch', repo: 'x', outcome: 'W', body: BODY });
    db.placeOutcome('W', { order: 0 });
    db.judgeLines('W', 'W#1', [{ line: 1, state: 'wait', next: t + HOUR }]); // it has looked once; its next look is due in an hour
    const { ctl } = rig(db, lane);
    t += 2 * HOUR;
    for (let i = 0; i < 5; i++) { await ctl.tick(); t += 1000; }
    await ctl.settle();
    assert.equal(db.runsOf('W').length, 0, 'no look run starts');
  });
}

test('a due look in a live stream with a slot still starts', async () => {
  let t = 1e12;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'W', source: 'test', job: 'posthog-watch', repo: 'x', outcome: 'W', body: BODY });
  db.placeOutcome('W', { order: 0 });
  db.judgeLines('W', 'W#1', [{ line: 1, state: 'wait', next: t + HOUR }]);
  const { ctl, looked } = rig(db, { slots: 1 });
  t += 2 * HOUR;
  await ctl.tick();
  const end = Date.now() + 4000; while (!looked.length && Date.now() < end) await new Promise(r => setTimeout(r, 10));
  await ctl.settle();
  assert.deepEqual(looked, ['W']);
});
