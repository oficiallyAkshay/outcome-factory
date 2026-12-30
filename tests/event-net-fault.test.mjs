// An event whose handling meets a stalled network (a gh call that timed out) waits and is tried again: it never counts toward its drop and never alarms.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';

function rig(message) {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  const h = { slug: 'o/r', requiredCheck: 'gate', mainRun: async () => { throw new Error(message); } };
  const adapters = { githubs: [h], githubFor: () => h };
  const c = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 1 }], slots: 1, runbooks: {}, adapters, rules: { repoInfo: { r: { github: 'o/r' } } } });
  db.addEvent({ key: 'e1', source: 'github', type: 'check.finished', payload: { repo: 'o/r', sha: 'c1', attempt: 1, branch: 'main', prs: [] } });
  return { db, c, step: async () => { t += 11 * 60_000; await c.tick(); await c.settle(); } };
}

test('a gh timeout never drops the event or raises the alarm, however many times it comes', async () => {
  const { db, step } = rig('gh timed out after 120000 ms');
  for (let i = 0; i < 9; i++) await step();
  assert.equal(db.alarms().filter(a => /was dropped/.test(a.text)).length, 0);
  assert.equal(db.pendingEvents(Infinity).some(e => e.key === 'e1'), true, 'still waiting to be read');
});

test('another fault of an event still drops it after its tries, with the alarm', async () => {
  const { db, step } = rig('boom');
  for (let i = 0; i < 6; i++) await step();
  assert.equal(db.alarms().filter(a => /was dropped: boom/.test(a.text)).length, 1);
});

test('a spent GitHub limit holds the event until its reset: no count, no drop, no alarm', async () => {
  const { RateLimited } = await import('../adapters/github.mjs');
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  const reset = t + 3 * 3600_000;
  const h = { slug: 'o/r', requiredCheck: 'gate', mainRun: async () => { throw new RateLimited(reset); } };
  const c = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 1 }], slots: 1, runbooks: {}, adapters: { githubs: [h], githubFor: () => h }, rules: { repoInfo: { r: { github: 'o/r' } } } });
  db.addEvent({ key: 'e1', source: 'github', type: 'check.finished', payload: { repo: 'o/r', sha: 'c1', attempt: 1, branch: 'main', prs: [] } });
  for (let i = 0; i < 9; i++) { t += 11 * 60_000; await c.tick(); await c.settle(); }
  assert.equal(db.alarms().filter(a => /was dropped/.test(a.text)).length, 0);
  assert.equal(db.pendingEvents(Infinity).some(e => e.key === 'e1'), true);
});
