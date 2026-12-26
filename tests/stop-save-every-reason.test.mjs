// Every stop of a run that saved before gets a whole save record dated after the stop, whatever the reason (src/controller.mjs saveAfterStops).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { unsavedStops } from '../src/stops-unsaved.mjs';

const same = { head: 'abc', files: ['a.txt'], leftOut: ['b'], kept: null, commits: ['abc'], whole: true };
const runbooks = { build: { id: 'build', steps: [{ id: 's', kind: 'code', run: 'ok' }] } };

for (const reason of ['step-limit', 'engine-shutdown', 'engine-killed', 'interrupted', 'blocker', 'fix', 'cancel', 'pause', 'person', 'restart']) {
  test(`a run saved before and stopped for ${reason} gets a whole save after the stop`, async () => {
    let t = 1000;
    const db = open(':memory:', { now: () => ++t });
    db.upsertTicket({ id: 'A-1', source: 'test', job: 'build', intent: 'open', repo: 'x' });
    db.startRun({ id: 'A-1#1', ticket: 'A-1', job: 'build' });
    const run = 'A-1#1';
    db.addEntry({ ticket: 'A-1', kind: 'saved', key: `saved:${run}:1`, body: { run, cause: 'moot-wait', ...same } });
    db.kv(`savedSig:${run}`, JSON.stringify([same.head, same.files, same.leftOut, null, true]));
    db.cutRun(run, reason);
    // the run goes on and ends done: its own end has no save to write
    db.moveRun(run, ['running'], 'done');
    const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: 1 }], slots: 1, runbooks, code: {}, adapters: { agent: { finish: async () => null, save: async () => null } } });
    assert.equal(unsavedStops(db), 1);
    await ctl.tick();
    await ctl.settle();
    const cut = db.entries('A-1', 'stopped').find(e => e.body.run === run);
    assert.equal(cut.body.reason, reason);
    const after = db.entries('A-1', 'saved').filter(e => e.body.run === run && e.body.whole === true && e.at >= cut.at);
    assert.equal(after.length, 1, 'a whole save follows the stop');
    assert.deepEqual([after[0].body.head, after[0].body.files, after[0].body.leftOut], [same.head, same.files, same.leftOut]);
    assert.equal(unsavedStops(db), 0);
  });
}

const setup = (state, save) => {
  let t = 1000;
  const db = open(':memory:', { now: () => ++t });
  db.upsertTicket({ id: 'A-1', source: 'test', job: 'build', intent: 'open', repo: 'x' });
  db.startRun({ id: 'A-1#1', ticket: 'A-1', job: 'build' });
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: 1 }], slots: 1, runbooks, code: {}, adapters: { agent: { finish: async () => null, save } } });
  return { db, ctl, run: 'A-1#1', state };
};
const whole = (db, run) => db.entries('A-1', 'saved').filter(e => e.body.run === run && e.body.whole === true);

test('a run cut by a step limit that never saved keeps its changed files and gets a whole save after the stop', async () => {
  const fresh = { head: 'def', files: [{ path: 'src/x.mjs', where: 'commit' }], leftOut: [], kept: null, commits: ['def'], whole: true };
  const { db, ctl, run } = setup('waiting', async () => fresh);
  db.cutRun(run, 'step-limit');
  db.moveRun(run, ['running'], 'waiting');
  assert.equal(unsavedStops(db), 1);
  await ctl.tick();
  await ctl.settle();
  const after = whole(db, run);
  assert.equal(after.length, 1);
  assert.deepEqual(after[0].body.files, fresh.files);
  assert.equal(after[0].body.head, 'def');
  assert.equal(unsavedStops(db), 0);
});

test('a parked run killed by the engine gets a whole save after the stop with its files unchanged', async () => {
  const { db, ctl, run } = setup('waiting', async () => null);
  db.addEntry({ ticket: 'A-1', kind: 'saved', key: `saved:${run}:1`, body: { run, cause: 'moot-wait', ...same } });
  db.kv(`savedSig:${run}`, JSON.stringify([same.head, same.files, same.leftOut, null, true]));
  db.cutRun(run, 'engine-killed');
  db.moveRun(run, ['running'], 'waiting');
  await ctl.tick();
  await ctl.settle();
  const cut = db.entries('A-1', 'stopped').find(e => e.body.run === run);
  const after = whole(db, run).filter(e => e.at >= cut.at);
  assert.equal(after.length, 1);
  assert.deepEqual([after[0].body.head, after[0].body.files], [same.head, same.files]);
  assert.equal(unsavedStops(db), 0);
});

test('a run that ended with a stop and no earlier whole save gets a whole save from the after-stop save', async () => {
  const { db, ctl, run } = setup('cancelled', async () => null);
  db.cutRun(run, 'fix');
  db.moveRun(run, ['running'], 'cancelled');
  db.kv(`finished:${run}`, JSON.stringify({ head: 'fed', files: ['f.txt'], leftOut: [], kept: null, commits: ['fed'], whole: true }));
  db.meta('swept_at', db.now() + 1000); // the sweep has already passed the run
  assert.equal(unsavedStops(db), 1);
  await ctl.tick();
  await ctl.settle();
  const after = whole(db, run);
  assert.ok(after.length >= 1);
  assert.equal(after[0].body.head, 'fed');
  assert.equal(unsavedStops(db), 0);
});

test('a sweep tick while a withdrawn run is still live never moves swept_at past it', async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  let t = 1000;
  const db = open(':memory:', { now: () => ++t });
  db.upsertTicket({ id: 'A-1', source: 'test', job: 'build', outcome: 'a' });
  const rb = { build: { id: 'build', steps: [{ id: 's', kind: 'code', run: 'hold' }] } };
  const finished = [];
  const ctl = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 1 }], slots: 1, runbooks: rb, code: { hold: async () => { await gate; return { ok: true }; } },
    adapters: { agent: { save: async () => null, finish: async ({ run }) => { finished.push(run); return null; } } } });
  await ctl.tick();
  const run = ctl.live()[0];
  assert.ok(run, 'the run is live');
  db.cutRun(run, 'fix');
  db.moveRun(run, ['running'], 'cancelled'); // cancelled inside the job while still in the live map
  await ctl.tick(); // a sweep tick sees it live and skips it
  assert.equal(finished.includes(run), false);
  release();
  await ctl.settle();
  await ctl.tick();
  await ctl.settle();
  assert.ok(finished.includes(run), 'the sweep looks at the run once it is no longer live');
  assert.equal(whole(db, run).length >= 1, true, 'a whole save follows the stop');
});

test('a save that hangs holds no tick, and one that failed is not tried again at once', async () => {
  let t = 1000, tries = 0, fail;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'A-1', source: 'test', job: 'build', intent: 'open', repo: 'x' });
  db.startRun({ id: 'A-1#1', ticket: 'A-1', job: 'build' });
  const save = () => { tries++; return new Promise((_, no) => { fail = no; }); };
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: 0 }], slots: 1, runbooks, code: {}, log: () => {}, adapters: { agent: { finish: async () => null, save } } });
  db.cutRun('A-1#1', 'step-limit');
  db.moveRun('A-1#1', ['running'], 'waiting');
  const pass = async ms => { t += ms; db.wake(); await ctl.tick(); await ctl.settle(); };
  const began = Date.now();
  await pass(0);
  assert.ok(Date.now() - began < 20_000, 'the tick ended while the save still ran');
  assert.equal(tries, 1);
  await pass(120_000);
  assert.equal(tries, 1, 'one save at a time');
  fail(new Error('the folder is too big'));
  await new Promise(ok => setTimeout(ok, 20));
  await pass(120_000);
  assert.equal(tries, 1, 'not again within 10 minutes');
  await pass(9 * 60_000);
  assert.equal(tries, 2, 'again after 10 minutes');
  fail(new Error('the folder is too big'));
  await new Promise(ok => setTimeout(ok, 20));
  await pass(11 * 60_000);
  assert.equal(tries, 2, 'the second wait is twice as long');
});
