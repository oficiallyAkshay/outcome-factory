// A save that fails once and then works raises no alarm, so it is no recovery either; two failures in a row raise it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';

const runbooks = { build: { id: 'build', steps: [{ id: 's', kind: 'code', run: 'ok' }] } };
async function tries(failures, times) {
  let t = 1000, jump = 0, calls = 0;
  const db = open(':memory:', { now: () => ++t + jump });
  db.upsertTicket({ id: 'A-1', source: 'test', job: 'build', intent: 'open', repo: 'x' });
  db.startRun({ id: 'A-1#1', ticket: 'A-1', job: 'build' });
  const whole = { head: 'abc', files: [], leftOut: [], kept: null, commits: ['abc'], whole: true };
  const save = async () => {
    if (++calls <= failures) throw Object.assign(new Error('the worktree w was kept: branch b could not be saved (push refused: a hook said no #' + calls + ')'), { saved: { ...whole, files: [{ path: 'b', where: 'failed' }], whole: false } });
    return whole;
  };
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: 0 }], slots: 1, runbooks, code: {}, log: () => {}, adapters: { agent: { finish: save, save } } });
  await ctl.tick(); await ctl.settle();
  db.moveRun('A-1#1', ['running'], 'cancelled', { reason: 'withdrawn', by: 'fix' });
  for (let i = 0; i < times; i++) { jump += 100_000_000; await ctl.tick(); await ctl.settle(); }
  return db;
}
const rows = db => db.alarmRows().filter(a => a.key.startsWith('saved:'));
test('two failed saves then a whole one leaves no alarm row and no recovery', async () => {
  const db = await tries(2, 4);
  assert.ok(db.entries('A-1', 'saved').some(e => e.body.whole === true));
  assert.equal(rows(db).length, 0);
});
test('failures with a new refusal each time raise the alarm at the third', async () => {
  const db = await tries(99, 3);
  assert.equal(rows(db).filter(a => a.count > 0).length, 1);
});
