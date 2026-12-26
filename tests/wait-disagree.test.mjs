// A waiting run is compared with the pull request state the merge look just read: a run whose wait says checks while the read says
// failed is woken though no change came, also after a restart, and the look counts the disagreements. The card words follow the read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { explainer } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';

const lanes = [{ id: 'main', catchAll: true, slots: 1 }];
const turn = async c => { await c.tick(); await c.settle(); };
const make = (db, state, reads) => {
  const hub = { slug: 'o/r', pr: async n => { reads.push(n); return { state: 'open', conflicting: false, behind: false, checks: { failing: [], pending: ['test'], cancelled: [] }, branch: 'b', head: 'h' }; }, checks: async () => ({}), prStates: async ns => ns.map(number => ({ number, ...state })) };
  const { waits } = builtins({ github: hub });
  const code = { opened: ({ db, run }) => { db.setPr(run, 7); return true; } };
  const runbooks = { ship: { id: 'ship', steps: [{ id: 'open', kind: 'code', run: 'opened' }, { id: 'merged', kind: 'wait', until: 'github.pr.merged' }] } };
  return createController(db, { lanes, slots: 1, runbooks, code, waits, adapters: { github: hub } });
};
const setup = async () => {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t }), reads = [], state = { signature: 'one' };
  let c = make(db, state, reads);
  db.upsertTicket({ id: 'A-1', source: 'test', job: 'ship', outcome: 'A-1', intent: 'open', repo: 'rr' });
  for (let i = 0; i < 4; i++) await turn(c);
  return { db, state, reads, get c() { return c; }, restart: () => { c = make(db, state, reads); }, later: ms => { t += ms; }, look: async () => { await turn(c); await turn(c); },
    why: () => explainer(db, layoutOf(lanes, 1, []))(db.ticket('A-1')) };
};

test('a failed read against a wait that says checks wakes the run with no change, also after a restart, and the count returns to 0', async () => {
  const s = await setup();
  assert.equal(s.why(), 'waits for checks on pull request 7');
  s.later(60_000); s.state.signature = 'two'; s.state.failed = true;
  await s.look(); // the change itself
  s.reads.length = 0;
  s.restart(); // the engine stopped between the look and the reaction
  s.later(120_000);
  await s.look();
  assert.equal(s.db.kv('mlook:disagree:o/r'), '1');
  assert.ok(s.reads.length > 0, 'the run was woken and read its pull request again');
  assert.equal(s.why(), 'a check of pull request 7 failed: the engine reacts at its next look');
  // The same answer again wakes nothing more: the run read it and waits on (another check of the head still runs).
  const woken = s.reads.length;
  for (let i = 0; i < 6; i++) { s.later(90_000); await s.look(); }
  assert.equal(s.reads.length, woken, 'the run was not started about every minute');
  s.state.failed = false; s.state.signature = 'three';
  s.later(60_000);
  await s.look();
  assert.equal(s.db.kv('mlook:disagree:o/r'), '0');
  assert.equal(s.why(), 'waits for checks on pull request 7');
});
