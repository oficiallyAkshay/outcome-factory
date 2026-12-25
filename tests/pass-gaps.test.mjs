// Between the parts of a pass the engine lets waiting requests run (src/controller.mjs `gap`). A save that lands in a gap is seen by
// the parts not yet run or by the next pass: a pause, a cancel and a move stop what they should, and no run starts twice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { twin } from './fixtures/pass-twin.mjs';

const GAPS = ['events', 'heat', 'cancels', 'repost', 'looks', 'proofs', 'resumes', 'waits', 'budget', 'walk', 'starts'];
const T = (id, more = {}) => ({ id, source: 'test', job: 'build', repo: 'x', outcome: 'o1', ...more });
const build = { id: 'build', steps: [{ id: 'make', kind: 'code', run: 'make' }] };
const clock = () => { let t = 1000; return () => ++t; };

function rig(between) {
  const db = open(':memory:', { now: clock() });
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: 3 }], slots: 3, runbooks: { build }, code: { make: () => ({ ok: true }) }, adapters: {}, between, log: () => {} });
  return { db, ctl };
}

test('the engine names every gap of a pass, and a save in each one is seen', async () => {
  const seen = [];
  for (const at of GAPS) {
    const db0 = { db: null };
    let did = false;
    const { db, ctl } = rig(async name => {
      if (!seen.includes(name)) seen.push(name);
      if (name !== at || did) return;
      did = true;
      // A save that lands in this gap: a cancel of one ticket, a move of another to a lane the build never reads, a note.
      db0.db.upsertTicket(T('c1', { intent: 'cancelled' }));
      db0.db.upsertTicket(T('m1', { repo: 'elsewhere' }));
      db0.db.addEntry({ ticket: 'k1', kind: 'note', key: `n:${at}`, body: { text: 'saved in a gap', read: null } });
    });
    db0.db = db;
    for (const id of ['c1', 'm1', 'k1']) db.upsertTicket(T(id));
    await ctl.tick();
    await ctl.settle();
    await ctl.tick();
    await ctl.settle();
    assert.ok(did, `gap ${at} was reached`);
    for (const id of ['c1', 'm1', 'k1']) {
      const runs = db.runsOf(id);
      assert.equal(new Set(runs.map(r => r.id)).size, runs.length, `${id}: no run starts twice (gap ${at})`);
      assert.ok(runs.length <= 1, `${id}: one run at most (gap ${at})`);
    }
    assert.ok(!db.runsOf('c1').some(r => ['running', 'waiting', 'interrupted'].includes(r.state)), `c1 goes on after its cancel (gap ${at})`);
    assert.equal(db.entries('k1', 'note').length, 1, `the note saved in gap ${at} is kept`);
    await ctl.shutdown({ grace: 10 });
    db.close();
  }
  assert.deepEqual(GAPS.filter(g => !seen.includes(g)), [], 'every named gap ran');
});

test('a pause saved in a gap holds the starts of the next pass', async () => {
  const { db, ctl } = rig(async name => { if (name === 'starts') ctl.configure({ paused: true }); });
  db.upsertTicket(T('k1'));
  await ctl.tick();
  await ctl.tick();
  await ctl.settle();
  assert.equal(db.runsOf('k1').filter(r => r.state === 'running').length, 0, 'nothing runs while paused');
  await ctl.shutdown({ grace: 10 });
  db.close();
});

test('the same starts, waits, holds and stages with and without the gaps', { timeout: 120_000 + Number(process.env.OF_TWIN_CHANGES ?? 150) * 1000 }, async () => {
  const changes = Number(process.env.OF_TWIN_CHANGES ?? 150);
  const { diff, counts } = await twin({ seed: 5, changes, left: {}, right: { cfg: { between: true } } });
  assert.equal(diff, null, diff && `change ${diff.change} (${diff.name}): ${diff.what}\n  left:  ${diff.left}\n  right: ${diff.right}`);
  assert.ok(counts.starts >= changes / 10, `only ${counts.starts} runs were started`);
});
