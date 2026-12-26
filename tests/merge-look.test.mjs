// A run that waits for its merge starts no process of its own to look: the engine reads all the waiting pull requests of a
// repository in one call, and only the run whose own pull request changed starts (OSS-5408).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController, LOOKS_AT_ONCE } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';

const lanes = [{ id: 'main', catchAll: true, slots: 1 }];
const turn = async c => { await c.tick(); await c.settle(); };
const COUNT = 20;

const setup = async () => {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  const sigs = new Map(), looks = [], reads = [];
  const pr = { state: 'open', conflicting: false, behind: false, checks: { failing: [], pending: ['test'], cancelled: [] }, branch: 'b', head: 'h' };
  const hub = { slug: 'o/r', pr: async n => { reads.push(n); return pr; }, checks: async () => ({}), prStates: async () => { looks.push(t); return [...sigs].map(([number, signature]) => ({ number, signature })); } };
  const { waits } = builtins({ github: hub });
  const code = { opened: ({ db, run, ticket }) => { db.setPr(run, Number(ticket.id.split('-')[1]) + 100); return true; } };
  const runbooks = { ship: { id: 'ship', steps: [{ id: 'open', kind: 'code', run: 'opened' }, { id: 'merged', kind: 'wait', until: 'github.pr.merged' }] } };
  const c = createController(db, { lanes, slots: 1, runbooks, code, waits, adapters: { github: hub } });
  for (let i = 1; i <= COUNT; i++) { db.upsertTicket({ id: `A-${i}`, source: 'test', job: 'ship', outcome: 'A-1', intent: 'open', repo: 'rr' }); sigs.set(100 + i, 'same'); }
  for (let i = 0; i < COUNT + 2; i++) await turn(c);
  // Each run reads once after its first answer (its own read may be older), then nothing more. The looks go a few at a time, and the end
  // of each wakes the engine, which `turn` does not do: so each minute gets the passes that all of them need.
  for (let i = 0; i < 3; i++) { t += 60_000; for (let k = 0; k < Math.ceil(COUNT / LOOKS_AT_ONCE); k++) await turn(c); }
  // The look reads beside the tick: the run it marks starts at the next one.
  return { db, c, sigs, pr, reads, looks, later: ms => { t += ms; }, look: async () => { await turn(c); await turn(c); } };
};

test('20 runs that wait for a merge start no process while nothing changed, even when another pull request merges', async () => {
  const s = await setup();
  assert.equal(s.db.runsIn('waiting').length, COUNT);
  s.reads.length = 0;
  const stages = () => JSON.stringify(s.db.tickets().filter(t => t.id.startsWith('A-')).map(t => t.stage));
  const before = stages();
  s.later(11 * 60_000); // past the recheck
  s.db.upsertTicket({ id: 'B-500', source: 'test', job: 'ship', intent: 'open', repo: 'rr' });
  s.db.addEvent({ key: 'm1', source: 'github', type: 'pr.merged', ticket: 'B-500', payload: { number: 999 } });
  await s.look(); await s.look();
  assert.deepEqual(s.reads.filter(n => n <= 120), [], 'no wait step ran: no job process started');
  assert.equal(stages(), before);
  assert.equal(s.db.runsIn('waiting').length, COUNT + 1);
});

test('a change of one pull request starts that run only, in one look for the repository', async () => {
  const s = await setup();
  s.reads.length = 0; s.looks.length = 0;
  s.later(60_000);
  s.sigs.set(107, 'merged');
  await s.look();
  assert.equal(s.looks.length, 1, 'one call for the whole repository');
  assert.deepEqual([...new Set(s.reads)], [107]);
});

test('a conflict, a finished check and a merge each start their own run', async () => {
  for (const change of ['conflicting', 'checks done', 'merged']) {
    const s = await setup();
    s.reads.length = 0;
    s.later(60_000);
    s.sigs.set(103, change);
    await s.look();
    assert.deepEqual([...new Set(s.reads)], [103], change);
  }
});
