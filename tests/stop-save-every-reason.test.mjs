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
