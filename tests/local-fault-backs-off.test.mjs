// A local fault (a full disk, a locked database) ends the job with exit 2: it backs off, holds no resume on a short disk, and does not use up the step's resume budget.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';

const enospc = () => Object.assign(new Error('No space left on device'), { code: 'ENOSPC' });
const setup = (disk, extra = {}) => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'test', title: 't', job: 'build', intent: 'open' });
  const runbooks = { build: { id: 'build', steps: [{ id: 'a', kind: 'code', run: 'ok' }, { id: 'b', kind: 'code', run: 'full' }] } };
  const calls = { full: 0 };
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, runbooks, disk, minFreeGb: 5,
    code: { ok: async () => 1, full: async () => { calls.full++; throw enospc(); } }, ...extra });
  return { db, ctl, calls };
};

test('a local fault after a written step backs off and counts, and the step is not cut off', async () => {
  const { db, ctl, calls } = setup(() => 50 * 2 ** 30);
  await ctl.tick(); await ctl.settle();
  const run = db.runs(`state='running'`)[0];
  assert.ok(run, 'the run stays running');
  assert.equal(db.meta(`startfails:${run.id}`), '1', 'the fault is counted though step a wrote');
  assert.ok(run.claim_until > db.now() + 5000, 'the claim holds a back-off wait');
  assert.notEqual(db.step(run.id, 'build/b')?.state, 'running', 'the cut-off step is not left running');
  await ctl.tick(); await ctl.settle();
  assert.equal(calls.full, 1, 'no resume inside the wait');
});

test('a lapsed claim does not resume while the disk is short', async () => {
  let free = 50 * 2 ** 30;
  const { db, ctl, calls } = setup(() => free);
  await ctl.tick(); await ctl.settle();
  free = 1 * 2 ** 30;
  db.raw.prepare(`UPDATE runs SET claim_until=0 WHERE state='running'`).run();
  await ctl.tick(); await ctl.settle();
  assert.equal(calls.full, 1, 'no resume on a short disk');
  free = 50 * 2 ** 30;
  await ctl.tick(); await ctl.settle();
  assert.equal(calls.full, 2, 'resumes when room returns');
});
