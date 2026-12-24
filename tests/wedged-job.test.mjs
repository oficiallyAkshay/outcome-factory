// A job that stops heartbeating or never finishes a step cannot hold its lane slot for ever.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { runJob } from '../src/runner.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('a job process that stops heartbeating is killed once its claim has lapsed for a ttl, and its run resumes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-wedged-'));
  const db = open(join(dir, 'engine.db'));
  db.upsertTicket({ id: 'T-1', source: 'test', title: 't', job: 'build', intent: 'open' });
  const logs = [];
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, ttl: 400, log: m => logs.push(m),
    process: { db: join(dir, 'engine.db'), engine: join(here, 'fixtures', 'spin-engine.mjs') } });
  await ctl.tick();
  assert.equal(ctl.live().length, 1);
  const first = ctl.live()[0];
  try {
    for (let i = 0; i < 60 && !logs.some(m => /wedged: killed/.test(m)); i++) { await sleep(100); await ctl.tick(); }
    assert.ok(logs.some(m => m.startsWith(first) && /wedged: killed/.test(m)), 'the wedged job was never killed');
    // The cut-off run resumes under its id; the bound on repeated cut-offs ends it, so the slot is not held for ever: a break with
    // no cause found, the run waits to run its step again after a longer wait, with no question (src/runner.mjs unknownFault).
    for (let i = 0; i < 200 && db.run(first).state === 'running'; i++) { await sleep(100); await ctl.tick(); }
    assert.equal(db.run(first).state, 'waiting');
    assert.equal(db.waitingStep(first).output.kind, 'retry');
    assert.equal(db.openQuestion('T-1'), null);
  } finally { await ctl.shutdown({ grace: 100 }); }
});

test('a code step that never settles fails after the policy step timeout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-hung-'));
  const db = open(join(dir, 'engine.db'));
  db.upsertTicket({ id: 'T-2', source: 'test', title: 't', job: 'build', intent: 'open' });
  db.startRun({ id: 'T-2#1', ticket: 'T-2', job: 'build', lane: 'm', ttl: 60_000, owner: 'x' });
  const runbook = { id: 'build', steps: [{ id: 'a', kind: 'code', run: 'hang' }] };
  let giveUp;
  const res = await Promise.race([
    runJob(db, { run: 'T-2#1', runbook, ticket: db.ticket('T-2'), code: { hang: () => new Promise(() => {}) }, policy: { stepTimeout: 200 } }),
    new Promise(r => { giveUp = setTimeout(r, 5000, 'never'); }) ]);
  clearTimeout(giveUp);
  assert.notEqual(res, 'never', 'the hung step held the run');
  assert.equal(res.state, 'failed');
});
