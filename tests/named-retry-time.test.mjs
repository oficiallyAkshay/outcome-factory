// A step that fails with a named next-try time waits until that time: no job process, no stage write and no tracker status
// before it (OSS-5533 reached try 102 in 40 minutes).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { PR_PACE_WORDS } from '../src/error-kind.mjs';

const MIN = 60_000;

async function run(message, extra = {}) {
  let t = 1_000_000_000_000;
  const db = open(':memory:', { now: () => t });
  let starts = 0;
  const agent = { name: 'x', finish: async () => {}, async run() { starts++; throw Object.assign(new Error(message), { retryAt: t + 40 * MIN }, extra); } };
  const runbooks = { build: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] } };
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 4 }], slots: 4, runbooks, adapters: { agent }, code: {}, waits: {}, rules: {}, minFreeGb: 0, disk: () => 1e12, log: () => {} });
  db.upsertTicket({ id: 'A-1', source: 'tracker', title: 'a1', job: 'build', intent: 'open', repo: 'alpha' });
  const step = async ms => { await ctl.tick(); await new Promise(r => setTimeout(r, 20)); t += ms; };
  await step(1000); await step(1000);
  const first = starts;
  for (let i = 0; i < 90; i++) await step(20_000); // 30 minutes in 20 second looks
  return { first, starts: () => starts, db, step, at: () => t };
}

for (const [name, message, extra] of [
  ['a pull request pace wait', `${PR_PACE_WORDS}: the next try is at 11:16 UTC.`],
  ['an unknown fault with a named time', 'something odd broke'],
  ['a refused fault with a named time', 'refused by the host', { kind: 'refused' }],
  ['a fatal fault with a named time', 'it broke', { kind: 'fatal' }],
]) {
  test(`${name} starts no job before its named time`, async () => {
    const h = await run(message, extra);
    assert.ok(h.first >= 1, 'the step ran once');
    assert.equal(h.starts(), h.first, 'no new job process in the 30 minutes before the named time');
    const held = h.db.runsIn('waiting').map(r => h.db.waitingStep(r.id))[0];
    assert.equal(held?.output?.until?.kind, 'time');
  });
}
