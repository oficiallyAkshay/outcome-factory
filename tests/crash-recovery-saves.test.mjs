// After a crash, the runs the engine finds cut off are saved side by side and the tick waits for the saves a few seconds in all:
// one save that never ends (a hung disk, a folder of gigabytes) held every other run back, and many such runs added up to minutes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';

const clock = () => { let t = 1000; return () => ++t; };
const make = { id: 'make', kind: 'code', run: 'make' };
const build = { id: 'build', steps: [make] };

test('a run whose save hangs does not hold back the other cut-off runs, and its save is asked for once', async () => {
  const db = open(':memory:', { now: clock() });
  const saved = [];
  let release;
  const hung = new Promise(r => { release = r; });
  let finish;
  const code = { make: () => new Promise(r => { finish = r; }) };
  const agent = { save: ({ run }) => { saved.push(run); return run === 'hang#1' ? hung : Promise.resolve(null); } };
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: 3 }], slots: 3, runbooks: { build }, code, adapters: { agent }, log: () => {} });
  const cut = id => {
    db.upsertTicket({ id, source: 'test', job: 'build', repo: 'x' });
    assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 60_000, runbook: build }));
    db.setStep(`${id}#1`, 'build/make', 'running');
    assert.ok(db.moveRun(`${id}#1`, ['running'], 'interrupted'));
    return `${id}#1`;
  };
  const hang = cut('hang'), fine = cut('fine');
  const t = Date.now();
  let guard;
  try { await Promise.race([ctl.tick(), new Promise((_, no) => { guard = setTimeout(() => no(new Error('the tick waited for a save that never ends')), 9000); })]); } finally { clearTimeout(guard); }
  assert.ok(Date.now() - t < 5000, "the tick waits for the saves a few seconds in all");
  assert.equal(db.run(fine).state, 'running', 'the run whose save ended goes on');
  assert.equal(db.run(hang).state, 'interrupted', 'the run whose save is not done waits');
  const t2 = Date.now(); await ctl.tick();
  assert.ok(Date.now() - t2 < 1500, "a save already asked for is not waited for again");
  assert.equal(saved.filter(r => r === hang).length, 1, 'the save in flight is not asked for twice');
  release(null); finish?.({}); await ctl.settle(); await new Promise(r => setTimeout(r, 200)); // the hung save ends, so its call limit timer is cleared and none is left open for the shared test process
});
