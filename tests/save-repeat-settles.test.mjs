// A save refused the same way three times is recorded once as not whole, whatever the words of the refusal; a passing fault is never settled so.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';

const runbooks = { build: { id: 'build', steps: [{ id: 's', kind: 'code', run: 'ok' }] } };
async function tries(words, times) {
  let t = 1000, jump = 0;
  const db = open(':memory:', { now: () => ++t + jump });
  db.upsertTicket({ id: 'A-1', source: 'test', job: 'build', intent: 'open', repo: 'x' });
  db.startRun({ id: 'A-1#1', ticket: 'A-1', job: 'build' });
  const save = async () => { throw Object.assign(new Error(words), { saved: { head: 'abc', files: [{ path: 'branch b', where: 'failed' }], leftOut: [], kept: null, commits: ['abc'], whole: false } }); };
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: 0 }], slots: 1, runbooks, code: {}, log: () => {}, adapters: { agent: { finish: save, save } } });
  await ctl.tick(); await ctl.settle();
  db.moveRun('A-1#1', ['running'], 'cancelled', { reason: 'withdrawn', by: 'fix' });
  for (let i = 0; i < times; i++) { jump += 100_000_000; await ctl.tick(); await ctl.settle(); }
  return db;
}
test('a save refused alike 3 times is recorded once and raises no alarm after', async () => {
  const db = await tries('the worktree w was kept: branch b could not be saved (push refused: remote: a new rule says no)', 6);
  assert.ok(db.entries('A-1', 'saved').some(e => e.body.whole === false));
  assert.equal(db.alarms().filter(a => a.key.startsWith('saved:') && a.count > 0).length, 0);
});
test('a passing fault is never settled', async () => {
  const db = await tries('the worktree w was kept: branch b could not be saved (push refused: Connection timed out)', 6);
  assert.equal(db.entries('A-1', 'saved').length, 0);
});
